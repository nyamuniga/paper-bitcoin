use std::collections::HashMap;
use anyhow::{anyhow, Result};
use ecash_core::types::Proof;

// ─── Mint Client ──────────────────────────────────────────────────────────────

pub fn check_api_error(v: &serde_json::Value, prefix: &str) -> Result<()> {
    if let Some(err) = v.get("error") {
        if err.as_str() != Some("") && !err.is_null() && err.as_bool() != Some(false) {
            return Err(anyhow!("{} error: {}", prefix, err));
        }
    }
    if let Some(err) = v.get("detail") {
        if err.as_str() != Some("") && !err.is_null() && err.as_bool() != Some(false) {
            return Err(anyhow!("{} error (detail): {}", prefix, err));
        }
    }
    Ok(())
}

#[derive(Clone)]
pub struct MintClient {
    pub http: reqwest::Client,
    pub url: String,
}

#[cfg(not(test))]
static SHARED_HTTP_CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();

type QuoteKeysets = std::sync::Arc<tokio::sync::Mutex<Option<(std::time::Instant, Vec<KeysetSummary>)>>>;
type CachedMintInfo = std::sync::Arc<tokio::sync::Mutex<Option<(std::time::Instant, serde_json::Value)>>>;
static QUOTE_KEYSETS: std::sync::OnceLock<std::sync::Mutex<HashMap<String, QuoteKeysets>>> = std::sync::OnceLock::new();
static QUOTE_COOLDOWNS: std::sync::OnceLock<std::sync::Mutex<HashMap<String, std::time::Instant>>> = std::sync::OnceLock::new();
/// Per NUT-02, a keyset ID is a cryptographic commitment to its public keys and is immutable.
/// Only non-empty keymaps are cached here so placeholder/error fixtures never pollute the cache.
static IMMUTABLE_KEYSET_KEYS: std::sync::OnceLock<std::sync::Mutex<HashMap<(String, String), HashMap<u64, String>>>> =
    std::sync::OnceLock::new();
static MINT_INFO_CACHE: std::sync::OnceLock<std::sync::Mutex<HashMap<String, CachedMintInfo>>> =
    std::sync::OnceLock::new();

const MAX_IMMUTABLE_KEYSET_ENTRIES: usize = 256;
const MINT_INFO_TTL_SECS: u64 = 300;

fn immutable_keyset_cache() -> &'static std::sync::Mutex<HashMap<(String, String), HashMap<u64, String>>> {
    IMMUTABLE_KEYSET_KEYS.get_or_init(Default::default)
}

fn quote_cooldowns() -> &'static std::sync::Mutex<HashMap<String, std::time::Instant>> {
    QUOTE_COOLDOWNS.get_or_init(Default::default)
}

fn retry_delay(value: Option<&str>) -> std::time::Duration {
    use std::time::{Duration, SystemTime};
    value.and_then(|v| v.parse::<u64>().ok().map(Duration::from_secs)
        .or_else(|| httpdate::parse_http_date(v).ok().map(|date| date.duration_since(SystemTime::now()).unwrap_or_default())))
        .unwrap_or(Duration::from_secs(30)).max(Duration::from_secs(1))
}

impl MintClient {
    fn ensure_quote_ready(&self) -> Result<()> {
        let mut entries = quote_cooldowns().lock().unwrap();
        let now = std::time::Instant::now();
        entries.retain(|_, until| *until > now);
        if let Some(until) = entries.get(&self.url) {
            let left = until.duration_since(now);
            return Err(anyhow!("Mint rate limit reached. Retry after {} seconds.", left.as_secs() + u64::from(left.subsec_nanos() > 0)));
        }
        Ok(())
    }

    fn record_quote_cooldown(&self, delay: std::time::Duration) -> anyhow::Error {
        let now = std::time::Instant::now();
        // Invalid/unrepresentable server durations must not panic the wallet.
        let until = now.checked_add(delay).unwrap_or(now + std::time::Duration::from_secs(86400));
        let mut entries = quote_cooldowns().lock().unwrap();
        entries.retain(|_, until| *until > now);
        let entry = entries.entry(self.url.clone()).or_insert(until);
        *entry = (*entry).max(until);
        let remaining = entry.duration_since(now);
        anyhow!("Mint rate limit reached. Retry after {} seconds.", remaining.as_secs() + u64::from(remaining.subsec_nanos() > 0))
    }

    async fn quote_json(&self, response: reqwest::Response) -> Result<serde_json::Value> {
        if response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
            let delay = retry_delay(response.headers().get(reqwest::header::RETRY_AFTER).and_then(|v| v.to_str().ok()));
            return Err(self.record_quote_cooldown(delay));
        }
        response.error_for_status_ref()?;
        let value: serde_json::Value = response.json().await?;
        // Some mints report throttling in an API error rather than an HTTP 429.
        if let Err(error) = check_api_error(&value, "Mint") {
            let message = error.to_string().to_lowercase();
            if message.contains("rate limit") || message.contains("too many requests") {
                return Err(self.record_quote_cooldown(std::time::Duration::from_secs(30)));
            }
            return Err(error);
        }
        Ok(value)
    }

    /// Short-lived fee metadata for conversion preparation only. Spending still
    /// fetches fresh fees. Concurrent readers share one request per mint.
    pub async fn fetch_quote_keysets(&self) -> Result<Vec<KeysetSummary>> {
        self.ensure_quote_ready()?;
        let entry = {
            let mut entries = QUOTE_KEYSETS.get_or_init(Default::default).lock().unwrap();
            if entries.len() >= 32 && !entries.contains_key(&self.url) {
                if let Some(key) = entries.keys().next().cloned() { entries.remove(&key); }
            }
            entries.entry(self.url.clone()).or_default().clone()
        };
        let mut cached = entry.lock().await;
        if let Some((until, keysets)) = &*cached {
            if *until > std::time::Instant::now() { return Ok(keysets.clone()); }
        }
        self.ensure_quote_ready()?;
        let keysets = self.fetch_keysets().await?;
        if keysets.is_empty() { return Err(anyhow!("Mint returned no fee information")); }
        *cached = Some((std::time::Instant::now() + std::time::Duration::from_secs(60), keysets.clone()));
        Ok(keysets)
    }

    /// Short-lived (60s) cached `/v1/keysets` lookup to avoid a redundant HTTP round-trip
    /// on back-to-back sends/receives. Always fetches fresh in tests so dynamic mock mints
    /// never observe stale metadata across test cases.
    pub async fn fetch_keysets_cached(&self) -> Result<Vec<KeysetSummary>> {
        #[cfg(test)]
        {
            return self.fetch_keysets().await;
        }
        #[cfg(not(test))]
        {
            let entry = {
                let mut entries = QUOTE_KEYSETS.get_or_init(Default::default).lock().unwrap();
                if entries.len() >= 32 && !entries.contains_key(&self.url) {
                    if let Some(key) = entries.keys().next().cloned() {
                        entries.remove(&key);
                    }
                }
                entries.entry(self.url.clone()).or_default().clone()
            };
            let mut cached = entry.lock().await;
            if let Some((until, keysets)) = &*cached {
                if *until > std::time::Instant::now() {
                    return Ok(keysets.clone());
                }
            }
            let keysets = self.fetch_keysets().await?;
            if !keysets.is_empty() {
                *cached = Some((
                    std::time::Instant::now() + std::time::Duration::from_secs(60),
                    keysets.clone(),
                ));
            }
            Ok(keysets)
        }
    }
    pub fn new(mint_url: &str) -> Self {
        // Unit tests create separate Tokio runtimes. A client pooled on a runtime
        // that has already shut down cannot service another test's local mint.
        #[cfg(test)]
        let http = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(60))
            .build()
            .unwrap();
        #[cfg(not(test))]
        let http = SHARED_HTTP_CLIENT
            .get_or_init(|| {
                reqwest::Client::builder()
                    .connect_timeout(std::time::Duration::from_secs(10))
                    .timeout(std::time::Duration::from_secs(60))
                    .pool_idle_timeout(std::time::Duration::from_secs(90))
                    .tcp_keepalive(Some(std::time::Duration::from_secs(30)))
                    .build()
                    .unwrap_or_default()
            })
            .clone();
        Self {
            http,
            url: crate::state::normalize_mint_url(mint_url),
        }
    }

    /// Look up immutable public keys for `(self.url, keyset_id)` from the in-memory cache.
    pub fn cached_keyset(&self, keyset_id: &str) -> Option<KeysetInfo> {
        let cache = immutable_keyset_cache().lock().unwrap_or_else(|e| e.into_inner());
        cache
            .get(&(self.url.clone(), keyset_id.to_string()))
            .filter(|keys| !keys.is_empty())
            .map(|keys| KeysetInfo {
                id: keyset_id.to_string(),
                keys: keys.clone(),
            })
    }

    /// Returns true if we already have at least one keyset's immutable keys cached for this mint.
    pub fn has_any_cached_keyset(&self) -> bool {
        let cache = immutable_keyset_cache().lock().unwrap_or_else(|e| e.into_inner());
        cache.iter().any(|((url, _), keys)| url == &self.url && !keys.is_empty())
    }

    /// Fetch both `/v1/keysets` summaries and active keyset public keys, parallelizing both
    /// HTTP calls on a cold cache and serving in 0ms when both caches are warm.
    pub async fn fetch_keysets_and_active_keyset(
        &self,
        fresh_keysets: bool,
    ) -> Result<(Vec<KeysetSummary>, KeysetInfo)> {
        if self.has_any_cached_keyset() {
            let all_keysets = if fresh_keysets {
                self.fetch_keysets().await?
            } else {
                self.fetch_keysets_cached().await.unwrap_or_default()
            };
            let active = self.resolve_active_keyset(&all_keysets).await?;
            return Ok((all_keysets, active));
        }

        let (all_res, active_res) = tokio::join!(
            async {
                if fresh_keysets {
                    self.fetch_keysets().await
                } else {
                    self.fetch_keysets_cached().await
                }
            },
            self.fetch_keyset(),
        );
        let all_keysets = if fresh_keysets {
            all_res?
        } else {
            all_res.unwrap_or_default()
        };
        let active = active_res?;
        Ok((all_keysets, active))
    }

    fn cache_keyset_keys(&self, keyset_id: &str, keys: &HashMap<u64, String>) {
        if keyset_id.is_empty() || keys.is_empty() {
            return;
        }
        let mut cache = immutable_keyset_cache().lock().unwrap_or_else(|e| e.into_inner());
        let cache_key = (self.url.clone(), keyset_id.to_string());
        if cache.len() >= MAX_IMMUTABLE_KEYSET_ENTRIES && !cache.contains_key(&cache_key) {
            if let Some(evict_key) = cache.keys().next().cloned() {
                cache.remove(&evict_key);
            }
        }
        cache.insert(cache_key, keys.clone());
    }

    /// Resolve the active sat keyset using freshly fetched `/v1/keysets` summaries when its
    /// immutable public keys are already cached, falling back to `GET /v1/keys` on a cold miss
    /// or after a keyset rotation.
    pub async fn resolve_active_keyset(&self, all_keysets: &[KeysetSummary]) -> Result<KeysetInfo> {
        let preferred = all_keysets
            .iter()
            .find(|ks| ks.active && ks.unit.eq_ignore_ascii_case("sat"))
            .or_else(|| all_keysets.iter().find(|ks| ks.unit.eq_ignore_ascii_case("sat")))
            .or_else(|| all_keysets.iter().find(|ks| ks.active))
            .or_else(|| all_keysets.first());

        if let Some(ks) = preferred {
            if let Some(cached) = self.cached_keyset(&ks.id) {
                return Ok(cached);
            }
        }
        self.fetch_keyset().await
    }

    pub async fn fetch_keyset(&self) -> Result<KeysetInfo> {
        let v: serde_json::Value = self.http.get(format!("{}/v1/keys", self.url)).send().await?.json().await?;
        check_api_error(&v, "Mint")?;
        
        let ks_array = v.get("keysets").and_then(|k| k.as_array()).ok_or_else(|| anyhow!("Missing keysets in response: {:?}", v))?;
        if ks_array.is_empty() { return Err(anyhow!("Mint returned empty keysets")); }

        // Opportunistically cache every non-empty keyset returned by `/v1/keys`.
        for entry in ks_array {
            if let (Some(id), Some(keys_obj)) = (
                entry.get("id").and_then(|i| i.as_str()),
                entry.get("keys").and_then(|k| k.as_object()),
            ) {
                let mut entry_keys = HashMap::with_capacity(keys_obj.len());
                for (amt_str, pk) in keys_obj {
                    if let (Ok(amt), Some(pk_str)) = (amt_str.parse::<u64>(), pk.as_str()) {
                        entry_keys.insert(amt, pk_str.to_string());
                    }
                }
                self.cache_keyset_keys(id, &entry_keys);
            }
        }
        
        // Prioritize active keyset with unit "sat", then active keyset, then first keyset
        let ks = ks_array.iter()
            .find(|k| {
                let is_sat = k.get("unit").and_then(|u| u.as_str()).map(|u| u.eq_ignore_ascii_case("sat")).unwrap_or(true);
                let is_active = k.get("active").and_then(|a| a.as_bool()).unwrap_or(true);
                is_sat && is_active
            })
            .or_else(|| {
                ks_array.iter().find(|k| k.get("unit").and_then(|u| u.as_str()).map(|u| u.eq_ignore_ascii_case("sat")).unwrap_or(false))
            })
            .or_else(|| {
                ks_array.iter().find(|k| k.get("active").and_then(|a| a.as_bool()).unwrap_or(false))
            })
            .unwrap_or(&ks_array[0]);
        
        let id = ks.get("id").and_then(|i| i.as_str()).ok_or_else(|| anyhow!("Missing keyset id"))?.to_string();
        let mut keys = HashMap::new();
        let keys_obj = ks.get("keys").and_then(|k| k.as_object()).ok_or_else(|| anyhow!("Missing keys in keyset"))?;
        for (amt_str, pk) in keys_obj {
            keys.insert(amt_str.parse()?, pk.as_str().ok_or_else(|| anyhow!("Invalid pubkey"))?.to_string());
        }
        self.cache_keyset_keys(&id, &keys);
        Ok(KeysetInfo { id, keys })
    }

    pub async fn fetch_keysets(&self) -> Result<Vec<KeysetSummary>> {
        let resp = self.http.get(format!("{}/v1/keysets", self.url)).send().await?;
        if resp.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
            let delay = retry_delay(resp.headers().get(reqwest::header::RETRY_AFTER).and_then(|v| v.to_str().ok()));
            return Err(self.record_quote_cooldown(delay));
        }
        if !resp.status().is_success() {
            return Ok(Vec::new());
        }
        let v: serde_json::Value = resp.json().await?;
        check_api_error(&v, "Mint")?;

        let ks_array = match v.get("keysets").and_then(|k| k.as_array()) {
            Some(arr) => arr,
            None => return Ok(Vec::new()),
        };

        let mut summaries = Vec::new();
        for ks in ks_array {
            if let Some(id) = ks.get("id").and_then(|i| i.as_str()) {
                let unit = ks.get("unit").and_then(|u| u.as_str()).unwrap_or("sat").to_string();
                let active = ks.get("active").and_then(|a| a.as_bool()).unwrap_or(true);
                let input_fee_ppk = ks.get("input_fee_ppk").and_then(|f| f.as_u64()).unwrap_or(0);
                summaries.push(KeysetSummary {
                    id: id.to_string(),
                    unit,
                    active,
                    input_fee_ppk,
                });
            }
        }
        Ok(summaries)
    }
    /// Fetch every keyset the mint serves, keyed by keyset ID.
    
    pub async fn fetch_all_keysets(&self)
        -> anyhow::Result<std::collections::HashMap<String, std::collections::HashMap<u64, String>>>
    {
        let resp = self.http
            .get(format!("{}/v1/keys", self.url.trim_end_matches('/')))
            .send()
            .await?
            .error_for_status()?;
        let v: serde_json::Value = resp.json().await?;
        let arr = v["keysets"].as_array()
            .ok_or_else(|| anyhow::anyhow!("mint returned no keysets array"))?;
    
        let mut out = std::collections::HashMap::new();
        for ks in arr {
            let Some(id) = ks["id"].as_str() else { continue };
            let Some(keys_obj) = ks["keys"].as_object() else { continue };
            let mut keys = std::collections::HashMap::new();
            for (amt_str, pk) in keys_obj {
                if let (Ok(amt), Some(pk_str)) = (amt_str.parse::<u64>(), pk.as_str()) {
                    keys.insert(amt, pk_str.to_string());
                }
            }
            self.cache_keyset_keys(id, &keys);
            out.insert(id.to_string(), keys);
        }
        Ok(out)
    }

    pub async fn fetch_keyset_by_id(&self, keyset_id: &str) -> Result<KeysetInfo> {
        if let Some(cached) = self.cached_keyset(keyset_id) {
            return Ok(cached);
        }

        let mut actual_id = keyset_id.to_string();
        // Only pre-expand truncated v2 ("01..." < 66 chars) or short (< 16 chars) keyset IDs;
        // standard 16-char v1 ("00...") IDs can query /v1/keys/{id} directly in 1 RTT.
        if (actual_id.starts_with("01") && actual_id.len() < 66) || actual_id.len() < 16 {
            if let Ok(keysets) = self.fetch_keysets().await {
                if let Some(matching) = keysets.iter().find(|ks| {
                    ks.id == actual_id || (actual_id.starts_with("01") && ks.id.starts_with(&actual_id))
                }) {
                    actual_id = matching.id.clone();
                    if let Some(cached) = self.cached_keyset(&actual_id) {
                        self.cache_keyset_keys(keyset_id, &cached.keys);
                        return Ok(cached);
                    }
                }
            }
        }

        let resp = self.http.get(format!("{}/v1/keys/{}", self.url, actual_id)).send().await?;
        
        let v: serde_json::Value = if !resp.status().is_success() {
            // As fallback, query /v1/keysets and look for a matching keyset
            let mut found_val = None;
            if let Ok(keysets) = self.fetch_keysets().await {
                if let Some(matching) = keysets.iter().find(|ks| {
                    ks.id == keyset_id || ks.id.starts_with(keyset_id) || keyset_id.starts_with(&ks.id)
                }) {
                    if let Ok(r2) = self.http.get(format!("{}/v1/keys/{}", self.url, matching.id)).send().await {
                        if r2.status().is_success() {
                            actual_id = matching.id.clone();
                            found_val = r2.json().await.ok();
                        }
                    }
                }
            }
            found_val.ok_or_else(|| anyhow!("Mint does not have keyset {}", keyset_id))?
        } else {
            resp.json().await?
        };

        check_api_error(&v, "Mint")?;

        let ks_obj = if let Some(ks_arr) = v.get("keysets").and_then(|k| k.as_array()) {
            ks_arr.iter()
                .find(|k| {
                    let id_str = k.get("id").and_then(|i| i.as_str());
                    id_str == Some(&actual_id) || id_str == Some(keyset_id)
                })
                .or_else(|| ks_arr.first())
                .ok_or_else(|| anyhow!("Keyset {} not found in response", keyset_id))?
                .as_object()
                .ok_or_else(|| anyhow!("Keyset entry is not a JSON object"))?
        } else {
            v.as_object().ok_or_else(|| anyhow!("Invalid keyset response"))?
        };

        let id = ks_obj.get("id")
            .and_then(|i| i.as_str())
            .unwrap_or(&actual_id)
            .to_string();

        let mut keys = HashMap::new();
        let keys_obj = ks_obj.get("keys")
            .and_then(|k| k.as_object())
            .ok_or_else(|| anyhow!("Missing keys in keyset"))?;

        for (amt_str, pk) in keys_obj {
            let amt: u64 = amt_str.parse()?;
            let pk_str = pk.as_str().ok_or_else(|| anyhow!("Invalid pubkey"))?.to_string();
            keys.insert(amt, pk_str);
        }

        self.cache_keyset_keys(&id, &keys);
        if keyset_id != id {
            self.cache_keyset_keys(keyset_id, &keys);
        }
        Ok(KeysetInfo { id, keys })
    }

    pub async fn request_mint_quote(&self, amount_sats: u64) -> Result<(String, String)> {
        self.ensure_quote_ready()?;
        // Quote creation is explicit: do not retry POSTs on HTTP/JSON/network errors.
        let response = self.http.post(format!("{}/v1/mint/quote/bolt11", self.url))
            .json(&serde_json::json!({ "amount": amount_sats, "unit": "sat" })).send().await?;
        let v = self.quote_json(response).await?;

        let quote = v.get("quote").and_then(|q| q.as_str()).ok_or_else(|| anyhow!("Missing quote in response: {:?}", v))?;
        let request = v.get("request").and_then(|r| r.as_str()).unwrap_or("");
        
        Ok((quote.to_string(), request.to_string()))
    }

    /// Bind a temporary receive quote to the exact invoice/amount before
    /// allocating wallet recovery outputs. Verification never creates a quote.
    pub async fn verify_unpaid_mint_quote(&self, quote_id: &str, amount: u64, invoice: &str) -> Result<()> {
        self.ensure_quote_ready()?;
        if quote_id.is_empty() || quote_id.len() > 512 || amount == 0 {
            return Err(anyhow!("Invalid receive quote"));
        }
        let mut url = reqwest::Url::parse(&format!("{}/v1/mint/quote/bolt11", self.url))?;
        url.path_segments_mut().map_err(|_| anyhow!("Invalid mint URL"))?.push(quote_id);
        let response = self.http.get(url).send().await?;
        let quote = self.quote_json(response).await?;
        let unpaid = match quote.get("state").and_then(|v| v.as_str()) {
            Some("UNPAID") => true,
            None => quote.get("amount_paid").and_then(|v| v.as_u64()) == Some(0)
                || quote.get("paid").and_then(|v| v.as_bool()) == Some(false),
            _ => false,
        };
        if quote.get("quote").and_then(|v| v.as_str()) != Some(quote_id)
            || quote.get("request").and_then(|v| v.as_str()) != Some(invoice)
            // Older NUT-04 responses omit amount/unit; the native caller also
            // verifies the signed BOLT11 amount/network before this lookup.
            || quote.get("amount").is_some_and(|v| v.as_u64() != Some(amount))
            || quote.get("unit").is_some_and(|v| v.as_str() != Some("sat"))
            || !unpaid
            || quote.get("paid").and_then(|v| v.as_bool()) == Some(true)
            || quote.get("amount_paid").and_then(|v| v.as_u64()).unwrap_or(0) != 0
            || quote.get("amount_issued").and_then(|v| v.as_u64()).unwrap_or(0) != 0
        {
            return Err(anyhow!("Receive quote changed, was paid, or does not match the selected invoice/amount"));
        }
        Ok(())
    }

    /// Fetch NUT-04 mint quote details for `GET /v1/mint/quote/bolt11/{quote_id}`.
    /// Returns `Ok(None)` when the mint responds with 404 or an explicit unknown-quote error.
    pub async fn fetch_mint_quote_details(&self, quote_id: &str) -> Result<Option<MintQuoteDetails>> {
        self.ensure_quote_ready()?;
        let mut url = reqwest::Url::parse(&format!("{}/v1/mint/quote/bolt11", self.url))?;
        url.path_segments_mut()
            .map_err(|_| anyhow!("Invalid mint URL"))?
            .push(quote_id);
        let response = self.http.get(url).send().await?;
        let status = response.status();
        if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
            let delay = retry_delay(
                response
                    .headers()
                    .get(reqwest::header::RETRY_AFTER)
                    .and_then(|v| v.to_str().ok()),
            );
            return Err(self.record_quote_cooldown(delay));
        }
        if status == reqwest::StatusCode::NOT_FOUND {
            return Ok(None);
        }
        let value: serde_json::Value = response.json().await?;
        if status.is_client_error() || check_api_error(&value, "Mint").is_err() {
            if is_quote_not_found_json(&value) {
                return Ok(None);
            }
            check_api_error(&value, "Mint")?;
            return Err(anyhow!("Mint returned HTTP {} for mint quote", status));
        }
        if !status.is_success() {
            return Err(anyhow!("Mint returned HTTP {} for mint quote", status));
        }

        let request = value
            .get("request")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .map(str::to_string);
        let amount = value
            .get("amount")
            .and_then(|v| v.as_u64())
            .or_else(|| {
                request
                    .as_deref()
                    .and_then(|inv| crate::invoice::parse_bolt11_sats(inv).ok().flatten())
            })
            .unwrap_or(0);
        let unit = value
            .get("unit")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("sat")
            .to_string();
        let state = value
            .get("state")
            .and_then(|v| v.as_str())
            .map(|s| s.to_uppercase())
            .unwrap_or_else(|| {
                if value.get("paid").and_then(|v| v.as_bool()) == Some(true) {
                    "PAID".to_string()
                } else {
                    "UNPAID".to_string()
                }
            });
        let expiry = parse_quote_expiry(&value);
        let pubkey = value
            .get("pubkey")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .map(str::to_string);

        Ok(Some(MintQuoteDetails {
            quote_id: value
                .get("quote")
                .and_then(|v| v.as_str())
                .unwrap_or(quote_id)
                .to_string(),
            state,
            amount,
            unit,
            request,
            expiry,
            pubkey,
        }))
    }

    /// Fetch NUT-05 melt quote details for `GET /v1/melt/quote/bolt11/{quote_id}`.
    /// Returns `Ok(None)` when the mint responds with 404 or an explicit unknown-quote error.
    pub async fn fetch_melt_quote_details(&self, quote_id: &str) -> Result<Option<MeltQuoteDetails>> {
        self.ensure_quote_ready()?;
        let mut url = reqwest::Url::parse(&format!("{}/v1/melt/quote/bolt11", self.url))?;
        url.path_segments_mut()
            .map_err(|_| anyhow!("Invalid mint URL"))?
            .push(quote_id);
        let response = self.http.get(url).send().await?;
        let status = response.status();
        if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
            let delay = retry_delay(
                response
                    .headers()
                    .get(reqwest::header::RETRY_AFTER)
                    .and_then(|v| v.to_str().ok()),
            );
            return Err(self.record_quote_cooldown(delay));
        }
        if status == reqwest::StatusCode::NOT_FOUND {
            return Ok(None);
        }
        let value: serde_json::Value = response.json().await?;
        if status.is_client_error() || check_api_error(&value, "Mint").is_err() {
            if is_quote_not_found_json(&value) {
                return Ok(None);
            }
            check_api_error(&value, "Mint")?;
            return Err(anyhow!("Mint returned HTTP {} for melt quote", status));
        }
        if !status.is_success() {
            return Err(anyhow!("Mint returned HTTP {} for melt quote", status));
        }

        let amount = value.get("amount").and_then(|v| v.as_u64()).unwrap_or(0);
        let fee_reserve = value.get("fee_reserve").and_then(|v| v.as_u64()).unwrap_or(0);
        let unit = value
            .get("unit")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("sat")
            .to_string();
        let payment_preimage = value
            .get("payment_preimage")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .map(str::to_string);
        let state = value
            .get("state")
            .and_then(|v| v.as_str())
            .map(|s| s.to_uppercase())
            .unwrap_or_else(|| {
                if value.get("paid").and_then(|v| v.as_bool()) == Some(true)
                    || payment_preimage.is_some()
                {
                    "PAID".to_string()
                } else {
                    "UNPAID".to_string()
                }
            });
        let expiry = parse_quote_expiry(&value);
        let has_change = value
            .get("change")
            .and_then(|v| v.as_array())
            .is_some_and(|arr| !arr.is_empty());

        Ok(Some(MeltQuoteDetails {
            quote_id: value
                .get("quote")
                .and_then(|v| v.as_str())
                .unwrap_or(quote_id)
                .to_string(),
            state,
            amount,
            fee_reserve,
            unit,
            payment_preimage,
            expiry,
            has_change,
        }))
    }

    pub async fn wait_for_quote_paid(&self, quote_id: &str) -> Result<()> {
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(300);
        const BACKOFF_MS: [u64; 4] = [250, 500, 750, 1000];
        let mut attempt: usize = 0;
        while tokio::time::Instant::now() < deadline {
            let wait_ms = BACKOFF_MS[attempt.min(BACKOFF_MS.len() - 1)];
            attempt += 1;
            tokio::time::sleep(std::time::Duration::from_millis(wait_ms)).await;
            
            let resp = match self.http.get(format!("{}/v1/mint/quote/bolt11/{}", self.url, quote_id)).send().await {
                Ok(r) => r,
                Err(_) => continue,
            };
            
            if let Ok(check) = resp.json::<serde_json::Value>().await {
                if check["state"].as_str() == Some("PAID") { 
                    return Ok(()); 
                }
            }
        }
        Err(anyhow!("Invoice payment timeout after 5 minutes"))
    }

    pub async fn mint_tokens(&self, quote_id: &str, outputs: Vec<serde_json::Value>) -> Result<Vec<serde_json::Value>> {
        let v: serde_json::Value = self.http.post(format!("{}/v1/mint/bolt11", self.url))
            .json(&serde_json::json!({ "quote": quote_id, "outputs": outputs })).send().await?.json().await?;
        check_api_error(&v, "Mint")?;
        
        let sigs = v.get("signatures").and_then(|s| s.as_array())
            .ok_or_else(|| anyhow!("Mint response missing signatures: {:?}", v))?;
        Ok(sigs.clone())
    }

    /// Send a melt request. If `quote_id` is provided, it uses that; otherwise it requests a new one.
    /// For NUT-15 MPP, all mints must use the SAME `quote_id`.
    pub async fn melt_tokens(
        &self,
        proofs: &[Proof],
        invoice: &str,
        quote_id: Option<&str>,
        outputs: Option<Vec<serde_json::Value>>,
    ) -> Result<(bool, Option<String>, Vec<serde_json::Value>)> {
        let qid = if let Some(q) = quote_id {
            q.to_string()
        } else {
            // Fallback: request a new quote (not recommended for MPP)
            let qv: serde_json::Value = self.http.post(format!("{}/v1/melt/quote/bolt11", self.url))
                .json(&serde_json::json!({ "request": invoice, "unit": "sat" })).send().await?.json().await?;
            check_api_error(&qv, "Melt quote")?;
            qv["quote"].as_str().ok_or_else(|| anyhow!("No quote returned"))?.to_string()
        };

        let id_mapping: HashMap<String, String> =
            if proofs.iter().any(|p| p.id.starts_with("01") && p.id.len() == 16) {
                let keysets = self.fetch_keysets().await.unwrap_or_default();
                keysets
                    .into_iter()
                    .filter(|ks| ks.id.starts_with("01") && ks.id.len() == 66)
                    .map(|ks| (ks.id[..16].to_string(), ks.id))
                    .collect()
            } else {
                HashMap::new()
            };

        let mut inputs = Vec::new();
        for p in proofs {
            let mut val = serde_json::to_value(p)?;
            if let Some(obj) = val.as_object_mut() {
                obj.remove("derivation_index");
                obj.remove("B_");
                obj.remove("C_");
                obj.remove("dleq");
                if let Some(id_val) = obj.get("id").and_then(|i| i.as_str()) {
                    if let Some(full_id) = id_mapping.get(id_val) {
                        obj.insert("id".to_string(), serde_json::Value::String(full_id.clone()));
                    }
                }
            }
            inputs.push(val);
        }
        let mut req = serde_json::json!({ "quote": qid, "inputs": inputs });
        if let Some(outs) = outputs {
            req["outputs"] = serde_json::Value::Array(outs);
        }

        let post_result = self.http.post(format!("{}/v1/melt/bolt11", self.url))
            .timeout(std::time::Duration::from_secs(45))
            .json(&req)
            .send()
            .await;

        let parsed_mv: Result<serde_json::Value, String> = match post_result {
            Ok(resp) => {
                let status = resp.status();
                if status.is_server_error() || status == reqwest::StatusCode::REQUEST_TIMEOUT {
                    Err(format!("HTTP {}", status))
                } else {
                    match resp.json::<serde_json::Value>().await {
                        Ok(v) => Ok(v),
                        Err(err) => Err(format!("Failed to parse JSON response (status {}): {}", status, err)),
                    }
                }
            }
            Err(e) => Err(format!("{:?}", e)),
        };

        let mv: serde_json::Value = match parsed_mv {
            Ok(v) => v,
            Err(err_desc) => {
                println!("[MintClient] POST /v1/melt/bolt11 uncertain ({}). Checking quote {} status directly...", err_desc, qid);
                let mut resolved_val = None;
                const RECOVERY_DELAYS_MS: [u64; 6] = [1000, 1500, 2000, 2000, 2000, 2000];
                for (idx, &delay_ms) in RECOVERY_DELAYS_MS.iter().enumerate() {
                    let attempt = idx + 1;
                    tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
                    if let Ok(resp) = self.http.get(format!("{}/v1/melt/quote/bolt11/{}", self.url, qid)).send().await {
                        if let Ok(qv) = resp.json::<serde_json::Value>().await {
                            let q_state = qv["state"].as_str().unwrap_or("").to_uppercase();
                            let q_paid = qv["paid"].as_bool().unwrap_or(false);
                            let q_has_preimage = qv.get("payment_preimage").and_then(|p| p.as_str()).is_some_and(|p| !p.is_empty());
                            println!("[MintClient] Quote poll attempt {}/{}: state='{}', paid={}", attempt, RECOVERY_DELAYS_MS.len(), q_state, q_paid);
                            if q_state == "PAID" || q_paid || q_has_preimage {
                                resolved_val = Some(qv);
                                break;
                            } else if q_state == "UNPAID" || q_state == "FAILED" {
                                return Err(anyhow!("Melt payment failed on {}: Quote is {}", self.url, q_state));
                            }
                        }
                    }
                }
                match resolved_val {
                    Some(v) => v,
                    None => return Err(anyhow!("Melt request to {} failed: {}. Quote {} may still be pending at the mint.", self.url, err_desc, qid)),
                }
            }
        };


        check_api_error(&mv, "Melt")?;

        let paid_bool = mv["paid"].as_bool().unwrap_or(false);
        let state_str = mv["state"].as_str().unwrap_or("");
        let is_paid_state = state_str.eq_ignore_ascii_case("paid");
        let is_pending_state = state_str.eq_ignore_ascii_case("pending");
        let mut preimage = mv.get("payment_preimage").and_then(|p| p.as_str()).map(|s| s.to_string());
        let has_preimage = preimage.as_ref().map(|p| !p.is_empty()).unwrap_or(false);

        let mut paid = paid_bool || is_paid_state || has_preimage;
        let mut change = mv.get("change")
            .and_then(|c| c.as_array())
            .cloned()
            .unwrap_or_default();

        // If the payment is not yet confirmed (e.g. mint returned PENDING or in-flight routing),
        // poll the quote endpoint with progressive backoff (~10s total) to detect settlement quickly.
        if !paid && (is_pending_state || (!paid_bool && !has_preimage)) {
            println!("[MintClient] Melt status is pending or unconfirmed. Polling quote {} on {}...", qid, self.url);
            const POLL_DELAYS_MS: [u64; 12] = [250, 500, 750, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000];
            for (idx, &delay_ms) in POLL_DELAYS_MS.iter().enumerate() {
                let i = idx + 1;
                tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
                if let Ok(resp) = self.http.get(format!("{}/v1/melt/quote/bolt11/{}", self.url, qid)).send().await {
                    if let Ok(qv) = resp.json::<serde_json::Value>().await {
                        let q_state = qv["state"].as_str().unwrap_or("");
                        let q_paid = qv["paid"].as_bool().unwrap_or(false);
                        let q_preimage = qv.get("payment_preimage").and_then(|p| p.as_str()).map(|s| s.to_string());
                        let q_has_preimage = q_preimage.as_ref().map(|p| !p.is_empty()).unwrap_or(false);

                        println!("[MintClient] Poll attempt {}/{} for quote {}: state='{}', paid={}", i, POLL_DELAYS_MS.len(), qid, q_state, q_paid);

                        if q_state.eq_ignore_ascii_case("paid") || q_paid || q_has_preimage {
                            println!("[MintClient] Quote {} confirmed PAID via polling!", qid);
                            paid = true;
                            if preimage.is_none() {
                                preimage = q_preimage;
                            }
                            if change.is_empty() {
                                if let Some(ch) = qv.get("change").and_then(|c| c.as_array()) {
                                    change = ch.clone();
                                }
                            }
                            break;
                        } else if q_state.eq_ignore_ascii_case("failed") || q_state.eq_ignore_ascii_case("unpaid") {
                            println!("[MintClient] Quote {} resolved to state: {}", qid, q_state);
                            break;
                        }
                    }
                }
            }
        }
            
        Ok((paid, preimage, change))
    }

    /// Send a swap request (NUT-03).
    /// Used to exchange existing proofs for new proofs of desired denominations.
    pub async fn swap_tokens(
        &self,
        inputs: Vec<serde_json::Value>,
        outputs: Vec<serde_json::Value>,
    ) -> Result<Vec<serde_json::Value>> {
        let req = serde_json::json!({
            "inputs": inputs,
            "outputs": outputs
        });

        let v: serde_json::Value = self.http.post(format!("{}/v1/swap", self.url))
            .json(&req).send().await?.json().await?;

        check_api_error(&v, "Swap")?;

        let sigs = v.get("signatures").and_then(|s| s.as_array())
            .ok_or_else(|| anyhow!("Mint response missing signatures for swap: {:?}", v))?;
        Ok(sigs.clone())
    }

    /// Send a restore request (NUT-13).
    /// Used to fetch previously issued tokens using deterministic secrets.
    pub async fn restore_tokens(
        &self,
        outputs: Vec<serde_json::Value>,
    ) -> Result<(Vec<serde_json::Value>, Vec<serde_json::Value>)> {
        let req = serde_json::json!({
            "outputs": outputs
        });

        const MAX_ATTEMPTS: usize = 5;
        const MAX_WAIT_SECS: u64 = 60;
        let mut backoff = std::time::Duration::from_secs(3);
        for attempt in 0..MAX_ATTEMPTS {
            let resp = self.http.post(format!("{}/v1/restore", self.url))
                .json(&req).send().await?;

            if resp.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
                if attempt + 1 >= MAX_ATTEMPTS {
                    break;
                }
                let retry_after_secs = resp.headers()
                    .get("retry-after")
                    .and_then(|h| h.to_str().ok())
                    .and_then(|s| s.parse::<u64>().ok())
                    .unwrap_or(0);

                let wait_time = if retry_after_secs > 0 {
                    std::time::Duration::from_secs(std::cmp::min(retry_after_secs + 1, MAX_WAIT_SECS))
                } else {
                    std::cmp::min(backoff, std::time::Duration::from_secs(MAX_WAIT_SECS))
                };

                println!(
                    "[MintClient] Rate limited (HTTP 429) on {} /v1/restore. Waiting {:?} (attempt {}/{})...",
                    self.url, wait_time, attempt + 1, MAX_ATTEMPTS
                );
                tokio::time::sleep(wait_time).await;
                backoff = std::cmp::min(backoff * 2, std::time::Duration::from_secs(MAX_WAIT_SECS));
                continue;
            }

            if !resp.status().is_success() {
                let status = resp.status();
                let text = resp.text().await.unwrap_or_default();
                return Err(anyhow!("Mint restore HTTP error {}: {}", status, text));
            }

            let v: serde_json::Value = resp.json().await?;
            check_api_error(&v, "Restore")?;

            let outputs_arr = v.get("outputs").and_then(|s| s.as_array()).cloned().unwrap_or_default();
            let sigs_arr = v.get("signatures").and_then(|s| s.as_array()).cloned().unwrap_or_default();
            
            if outputs_arr.is_empty() && sigs_arr.is_empty() {
                return Ok((vec![], vec![]));
            }

            return Ok((outputs_arr, sigs_arr));
        }

        Err(anyhow!("Rate limit exceeded on {} /v1/restore", self.url))
    }

    pub async fn check_state(&self, ys: &[String]) -> Result<HashMap<String, String>> {
        let req = serde_json::json!({ "Ys": ys });
        let mut backoff = std::time::Duration::from_millis(1500);
        for attempt in 0..4 {
            let resp = self.http.post(format!("{}/v1/checkstate", self.url))
                .json(&req).send().await?;

            if resp.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
                let retry_after_secs = resp.headers()
                    .get("retry-after")
                    .and_then(|h| h.to_str().ok())
                    .and_then(|s| s.parse::<u64>().ok())
                    .unwrap_or(0);

                let wait_time = if retry_after_secs > 0 {
                    std::time::Duration::from_secs(retry_after_secs + 1)
                } else {
                    backoff
                };

                println!(
                    "[MintClient] Rate limited (HTTP 429) on {} /v1/checkstate. Waiting {:?} (attempt {}/4)...",
                    self.url, wait_time, attempt + 1
                );
                tokio::time::sleep(wait_time).await;
                backoff *= 2;
                continue;
            }

            if !resp.status().is_success() {
                let status = resp.status();
                let text = resp.text().await.unwrap_or_default();
                return Err(anyhow!("Mint checkstate HTTP error {}: {}", status, text));
            }

            let v: serde_json::Value = resp.json().await?;
            check_api_error(&v, "Checkstate")?;
            
            let mut results = HashMap::new();
            if let Some(states) = v.get("states").and_then(|s| s.as_array()) {
                for state_obj in states {
                    if let (Some(y), Some(state_val)) = (state_obj.get("Y").and_then(|y| y.as_str()), state_obj.get("state").and_then(|s| s.as_str())) {
                        results.insert(y.to_string(), state_val.to_string());
                    }
                }
            }
            return Ok(results);
        }

        Err(anyhow!("Rate limit exceeded on {} /v1/checkstate after 4 attempts", self.url))
    }

    pub async fn fetch_info(&self) -> Result<serde_json::Value> {
        let entry = {
            let mut entries = MINT_INFO_CACHE.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner());
            if entries.len() >= 32 && !entries.contains_key(&self.url) {
                if let Some(key) = entries.keys().next().cloned() {
                    entries.remove(&key);
                }
            }
            entries.entry(self.url.clone()).or_default().clone()
        };
        let mut cached = entry.lock().await;
        if let Some((until, info)) = &*cached {
            if *until > std::time::Instant::now() {
                return Ok(info.clone());
            }
        }

        let mut attempts = 0;
        let info: serde_json::Value = loop {
            attempts += 1;
            match self.http.get(format!("{}/v1/info", self.url)).send().await {
                Ok(resp) => {
                    match resp.json().await {
                        Ok(json) => break json,
                        Err(e) if attempts >= 3 => return Err(anyhow!("Failed to parse info response: {}", e)),
                        Err(_) => {
                            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                            continue;
                        }
                    }
                }
                Err(e) => {
                    if attempts >= 3 {
                        return Err(anyhow::Error::new(e).context("Failed to fetch mint info after 3 attempts"));
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                }
            }
        };
        *cached = Some((
            std::time::Instant::now() + std::time::Duration::from_secs(MINT_INFO_TTL_SECS),
            info.clone(),
        ));
        Ok(info)
    }

    /// Check if the mint supports NUT-11 (Pay-to-Public-Key / P2PK).
    /// Cashu `/v1/info` advertises `"11": {"supported": true}` (or `"11": true`).
    pub async fn supports_nut11(&self) -> Result<bool> {
        let info = self.fetch_info().await?;
        if let Some(nuts) = info.get("nuts").and_then(|n| n.as_object()) {
            if let Some(nut11) = nuts.get("11") {
                if nut11.as_bool() == Some(true) {
                    return Ok(true);
                }
                if nut11.get("supported").and_then(|s| s.as_bool()) == Some(true) {
                    return Ok(true);
                }
                return Ok(false);
            }
        }
        Ok(false)
    }

    /// Check if the mint supports NUT-15 (Multi-Path Payments).
    /// According to the Cashu spec, NUT-15 support is indicated by the presence
    /// of the `"15"` key in the `nuts` object of the `/info` response.
    pub async fn supports_nut15(&self) -> Result<bool> {
        let info = self.fetch_info().await?;
        if let Some(nuts) = info.get("nuts").and_then(|n| n.as_object()) {
            if let Some(nut15) = nuts.get("15") {
                if nut15.get("disabled").and_then(|d| d.as_bool()) == Some(true) {
                    return Ok(false);
                }
                if let Some(methods) = nut15.get("methods").and_then(|m| m.as_array()) {
                    let has_bolt11 = methods.iter().any(|m| {
                        m.get("method").and_then(|v| v.as_str()) == Some("bolt11")
                            && m.get("unit").and_then(|v| v.as_str()) == Some("sat")
                    });
                    return Ok(has_bolt11);
                }
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// Request a melt quote. Returns (quote_id, fee_reserve, total_amount_sats).
    /// For NUT-15, this quote can be used by multiple mints.
    pub async fn request_melt_quote(&self, invoice: &str) -> Result<(String, u64, u64)> {
        self.ensure_quote_ready()?;
        let response = self.http.post(format!("{}/v1/melt/quote/bolt11", self.url))
            .json(&serde_json::json!({ "request": invoice, "unit": "sat" })).send().await?;
        let qv = self.quote_json(response).await?;

        let quote = qv["quote"].as_str().ok_or_else(|| anyhow!("No quote returned"))?.to_string();
        let fee_reserve = qv["fee_reserve"].as_u64().unwrap_or(0);
        let amount = qv["amount"].as_u64().unwrap_or(0);
        Ok((quote, fee_reserve, amount + fee_reserve)) // total required
    }
    /// Request a melt quote for a specific amount (for MPP).
    /// Per NUT-15, options.mpp.amount is in millisatoshis (msat).
    /// Returns (quote_id, fee_reserve, total_required_for_this_amount).
    pub async fn request_melt_quote_with_amount(&self, invoice: &str, amount_sats: u64) -> Result<(String, u64, u64)> {
        let amount_msat = amount_sats.saturating_mul(1000);
        let qv: serde_json::Value = self.http.post(format!("{}/v1/melt/quote/bolt11", self.url))
            .json(&serde_json::json!({ 
                "request": invoice, 
                "unit": "sat",
                "options": {
                    "mpp": {
                        "amount": amount_msat
                    }
                }
            })).send().await?.json().await?;
        check_api_error(&qv, "Melt quote")?;
        
        let quote = qv["quote"].as_str().ok_or_else(|| anyhow!("No quote returned"))?.to_string();
        let fee_reserve = qv["fee_reserve"].as_u64().unwrap_or(0);
        let amount = qv["amount"].as_u64().unwrap_or(amount_sats);
        Ok((quote, fee_reserve, amount + fee_reserve))
    }
}


/// Query NUT-11 (P2PK) support concurrently for every URL in `mint_urls`.
pub async fn check_mints_nut11(mint_urls: &[String]) -> HashMap<String, bool> {
    let mut checks = Vec::with_capacity(mint_urls.len());
    for url in mint_urls {
        let mint_url = url.clone();
        checks.push(async move {
            let client = MintClient::new(&mint_url);
            let supported = client.supports_nut11().await.unwrap_or(false);
            (mint_url, supported)
        });
    }
    futures::future::join_all(checks).await.into_iter().collect()
}

/// Verify concurrently that every selected mint advertises NUT-11 (P2PK) support.
pub async fn verify_mints_support_nut11(mint_urls: &[&str]) -> Result<()> {
    let mut checks = Vec::with_capacity(mint_urls.len());
    for &url in mint_urls {
        let mint_url = url.to_string();
        checks.push(async move {
            let client = MintClient::new(&mint_url);
            match client.supports_nut11().await {
                Ok(true) => Ok(()),
                Ok(false) => Err(format!("{} (NUT-11 not supported)", mint_url)),
                Err(e) => Err(format!("{} (failed to query /v1/info: {})", mint_url, e)),
            }
        });
    }

    let results = futures::future::join_all(checks).await;
    let unsupported: Vec<String> = results.into_iter().filter_map(Result::err).collect();
    if !unsupported.is_empty() {
        return Err(anyhow!(
            "Cannot issue P2PK-locked note because the following mint(s) do not support NUT-11: {}",
            unsupported.join(", ")
        ));
    }
    Ok(())
}

pub async fn estimate_melt_fee(mint_url: &str, invoice: &str) -> Result<(u64, String)> {
    let client = MintClient::new(mint_url);
    let qv: serde_json::Value = client.http.post(format!("{}/v1/melt/quote/bolt11", client.url))
        .json(&serde_json::json!({ "request": invoice, "unit": "sat" })).send().await?.json().await?;
    check_api_error(&qv, "Melt quote")?;
    let fee = qv["fee_reserve"].as_u64().unwrap_or(0);
    let quote = qv["quote"].as_str().unwrap_or("").to_string();
    Ok((fee, quote))
}

pub async fn estimate_routing_fee_from_info(mint_url: &str, amount_sats: u64) -> u64 {
    let client = MintClient::new(mint_url);
    let mut base_msat = 1000;
    let mut proportional_millionths = 1000;

    if let Ok(info) = client.fetch_info().await {
        if let Some(base) = extract_json_number(&info, "fee_base_msat") {
            base_msat = base;
        }
        if let Some(prop) = extract_json_number(&info, "fee_proportional_millionths") {
            proportional_millionths = prop;
        } else if let Some(prop) = extract_json_number(&info, "fee_proportional") {
            proportional_millionths = prop;
        }
    }

    let base_sats = base_msat / 1000;
    let proportional_sats = (amount_sats * proportional_millionths) / 1_000_000;
    base_sats + proportional_sats
}

fn extract_json_number(value: &serde_json::Value, key: &str) -> Option<u64> {
    match value {
        serde_json::Value::Object(map) => {
            if let Some(v) = map.get(key) {
                if let Some(n) = v.as_u64() {
                    return Some(n);
                }
            }
            for v in map.values() {
                if let Some(n) = extract_json_number(v, key) {
                    return Some(n);
                }
            }
            None
        }
        serde_json::Value::Array(arr) => {
            for v in arr {
                if let Some(n) = extract_json_number(v, key) {
                    return Some(n);
                }
            }
            None
        }
        _ => None,
    }
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct KeysetSummary {
    pub id: String,
    pub unit: String,
    #[serde(default)]
    pub active: bool,
    #[serde(default)]
    pub input_fee_ppk: u64,
}

#[derive(Clone)]
pub struct KeysetInfo { pub id: String, pub keys: HashMap<u64, String> }

#[derive(Debug, Clone)]
pub struct MintQuoteDetails {
    pub quote_id: String,
    pub state: String,
    pub amount: u64,
    pub unit: String,
    pub request: Option<String>,
    pub expiry: Option<u64>,
    pub pubkey: Option<String>,
}

#[derive(Debug, Clone)]
pub struct MeltQuoteDetails {
    pub quote_id: String,
    pub state: String,
    pub amount: u64,
    pub fee_reserve: u64,
    pub unit: String,
    pub payment_preimage: Option<String>,
    pub expiry: Option<u64>,
    pub has_change: bool,
}

fn is_quote_not_found_json(value: &serde_json::Value) -> bool {
    for key in ["detail", "error", "message"] {
        if let Some(text) = value.get(key).and_then(|v| v.as_str()) {
            let lower = text.to_lowercase();
            if lower.contains("not found")
                || lower.contains("unknown quote")
                || lower.contains("does not exist")
                || lower.contains("quote not found")
            {
                return true;
            }
        }
    }
    false
}

fn parse_quote_expiry(value: &serde_json::Value) -> Option<u64> {
    value
        .get("expiry")
        .and_then(|v| {
            v.as_u64()
                .or_else(|| v.as_str().and_then(|s| s.parse().ok()))
        })
        .filter(|&e| e > 0)
        .map(|raw| if raw > 10_000_000_000 { raw / 1000 } else { raw })
}

/// Look up the NUT-02 `input_fee_ppk` for a single proof keyset ID against `keysets`.
pub fn proof_input_fee_ppk(proof_id: &str, keysets: &[KeysetSummary]) -> u64 {
    keysets
        .iter()
        .find(|ks| {
            ks.id == proof_id
                || (proof_id.len() < ks.id.len() && ks.id.starts_with(proof_id))
                || (ks.id.len() < proof_id.len() && proof_id.starts_with(&ks.id))
        })
        .map(|ks| ks.input_fee_ppk)
        .unwrap_or(0)
}

/// Calculate total mint input fees in satoshis for a set of proofs according to NUT-02:
/// fee = ceil(sum(input_fee_ppk) / 1000) = (sum(input_fee_ppk) + 999) / 1000
pub fn calculate_input_fee(proofs: &[ecash_core::types::Proof], keysets: &[KeysetSummary]) -> u64 {
    let mut total_fee_ppk: u64 = 0;
    for p in proofs {
        total_fee_ppk += proof_input_fee_ppk(&p.id, keysets);
    }
    if total_fee_ppk > 0 {
        (total_fee_ppk + 999) / 1000
    } else {
        0
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ecash_core::types::Proof;

    /// Local HTTP boundary: retries must not turn an HTML 429 into three POSTs.
    fn mint_server(response: String) -> (String, std::sync::Arc<std::sync::atomic::AtomicUsize>) {
        use std::io::{Read, Write};
        let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        server.set_nonblocking(true).unwrap();
        let url = format!("http://{}", server.local_addr().unwrap());
        let requests = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = requests.clone();
        std::thread::spawn(move || {
            let until = std::time::Instant::now() + std::time::Duration::from_secs(3);
            while std::time::Instant::now() < until {
                if let Ok((mut stream, _)) = server.accept() {
                    stream.set_nonblocking(false).unwrap();
                    stream.set_read_timeout(Some(std::time::Duration::from_secs(1))).unwrap();
                    // Drain the complete request before closing the socket. A response
                    // followed by close with an unread POST body can become a TCP reset.
                    let mut request = Vec::new();
                    let mut buf = [0; 4096];
                    loop {
                        let Ok(size) = stream.read(&mut buf) else { break; };
                        if size == 0 { break; }
                        request.extend_from_slice(&buf[..size]);
                        if let Some(end) = request.windows(4).position(|w| w == b"\r\n\r\n") {
                            let headers = String::from_utf8_lossy(&request[..end]);
                            let length = headers.lines().find_map(|line| {
                                let (key, value) = line.split_once(':')?;
                                key.eq_ignore_ascii_case("content-length")
                                    .then(|| value.trim().parse::<usize>().ok()).flatten()
                            }).unwrap_or(0);
                            if request.len() >= end + 4 + length { break; }
                        }
                        assert!(request.len() <= 65536, "mock mint request too large");
                    }
                    counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    let _ = stream.write_all(response.as_bytes());
                } else { std::thread::sleep(std::time::Duration::from_millis(5)); }
            }
        });
        (url, requests)
    }

    #[tokio::test]
    async fn quote_rate_limit_stops_retries_and_blocks_both_directions() {
        let (url, requests) = mint_server("HTTP/1.1 429 Too Many Requests\r\nContent-Length: 4\r\nRetry-After: 120\r\nConnection: close\r\n\r\nbusy".into());
        let client = MintClient::new(&url);
        let error = client.request_mint_quote(1000).await.unwrap_err().to_string();
        assert!(error.contains("Retry after 120 seconds"), "{error}");
        assert!(client.request_melt_quote("invoice").await.unwrap_err().to_string().contains("rate limit"));
        assert_eq!(requests.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn successful_quote_is_not_retried() {
        let body = r#"{"quote":"quote-one","request":"invoice-one"}"#;
        let (url, requests) = mint_server(format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body));
        assert_eq!(MintClient::new(&url).request_mint_quote(1000).await.unwrap(), ("quote-one".into(), "invoice-one".into()));
        assert_eq!(requests.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn selected_receive_quote_is_verified_without_creating_another_invoice() {
        let body = r#"{"quote":"quote-one","request":"invoice-one","amount":900,"unit":"sat","state":"UNPAID"}"#;
        let (url, requests) = mint_server(format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body));
        MintClient::new(&url).verify_unpaid_mint_quote("quote-one", 900, "invoice-one").await.unwrap();
        assert_eq!(requests.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn changed_or_paid_receive_quotes_cannot_be_promoted() {
        let valid = serde_json::json!({"quote":"quote-one","request":"invoice-one","amount":900,"unit":"sat","state":"UNPAID"});
        for (field, value) in [
            ("quote", serde_json::json!("different")),
            ("request", serde_json::json!("different")),
            ("amount", serde_json::json!(901)),
            ("unit", serde_json::json!("usd")),
            ("state", serde_json::json!("PAID")),
            ("state", serde_json::json!("ISSUED")),
            ("amount_paid", serde_json::json!(900)),
            ("paid", serde_json::json!(true)),
        ] {
            let mut response = valid.clone(); response[field] = value;
            let body = response.to_string();
            let (url, _) = mint_server(format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body));
            assert!(MintClient::new(&url).verify_unpaid_mint_quote("quote-one", 900, "invoice-one").await.is_err(), "accepted changed {field}");
        }
    }

    #[tokio::test]
    async fn quote_fee_metadata_is_shared_and_reused_but_spending_fetches_fresh() {
        let body = r#"{"keysets":[{"id":"keyset-one","unit":"sat","active":true,"input_fee_ppk":100}]}"#;
        let (url, requests) = mint_server(format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body));
        let client = MintClient::new(&url);
        let (first, second) = tokio::join!(client.fetch_quote_keysets(), client.fetch_quote_keysets());
        assert_eq!(first.unwrap()[0].input_fee_ppk, 100);
        assert_eq!(second.unwrap()[0].input_fee_ppk, 100);
        assert_eq!(client.fetch_quote_keysets().await.unwrap()[0].id, "keyset-one");
        assert_eq!(requests.load(std::sync::atomic::Ordering::SeqCst), 1);
        client.fetch_keysets().await.unwrap();
        assert_eq!(requests.load(std::sync::atomic::Ordering::SeqCst), 2);
    }

    #[test]
    fn quote_retry_delay_accepts_seconds_and_http_dates() {
        assert_eq!(retry_delay(Some("120")).as_secs(), 120);
        let future = httpdate::fmt_http_date(std::time::SystemTime::now() + std::time::Duration::from_secs(120));
        assert!((118..=120).contains(&retry_delay(Some(&future)).as_secs()));
        assert_eq!(retry_delay(Some("invalid")).as_secs(), 30);
        assert_eq!(retry_delay(Some("0")).as_secs(), 1);
    }

    #[test]
    fn test_calculate_input_fee() {
        let keysets = vec![
            KeysetSummary {
                id: "009a1f293252f338".to_string(),
                unit: "sat".to_string(),
                active: true,
                input_fee_ppk: 100, // 100 ppk = 0.1 sat per proof
            },
            KeysetSummary {
                id: "01abcdef".to_string(),
                unit: "sat".to_string(),
                active: true,
                input_fee_ppk: 0,
            },
        ];

        let create_proof = |id: &str, amt: u64| Proof {
            id: id.to_string(),
            amount: amt,
            secret: "sec".to_string(),
            c: "c".to_string(),
            witness: None,
            dleq: None,
            b_prime: None,
            c_prime: None,
            derivation_index: 0,
        };

        // 0 proofs -> 0 fee
        assert_eq!(calculate_input_fee(&[], &keysets), 0);

        // 1 proof @ 100 ppk -> ceil(100/1000) = 1 sat
        let proofs_1 = vec![create_proof("009a1f293252f338", 500)];
        assert_eq!(calculate_input_fee(&proofs_1, &keysets), 1);

        // 10 proofs @ 100 ppk -> ceil(1000/1000) = 1 sat
        let proofs_10 = vec![create_proof("009a1f293252f338", 100); 10];
        assert_eq!(calculate_input_fee(&proofs_10, &keysets), 1);

        // 11 proofs @ 100 ppk -> ceil(1100/1000) = 2 sats
        let proofs_11 = vec![create_proof("009a1f293252f338", 100); 11];
        assert_eq!(calculate_input_fee(&proofs_11, &keysets), 2);

        // Proof from 0 fee keyset -> 0 fee
        let proofs_zero = vec![create_proof("01abcdef", 1000); 5];
        assert_eq!(calculate_input_fee(&proofs_zero, &keysets), 0);
    }

    #[tokio::test]
    async fn v1_keyset_by_id_uses_single_rtt_and_immutable_cache_handles_rotation() {
        let ks_a = "009a1f293252f338";
        let ks_b = "00bbbbbbbbbbbbbb";
        let body = format!(
            r#"{{"keysets":[{{"id":"{ks_a}","unit":"sat","keys":{{"1":"0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"}}}}]}}"#
        );
        let (url, requests) = mint_server(format!(
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        ));
        let client = MintClient::new(&url);

        // First fetch for standard 16-char v1 ID must hit only /v1/keys/{id} (1 RTT, no /v1/keysets).
        let fetched = client.fetch_keyset_by_id(ks_a).await.unwrap();
        assert_eq!(fetched.id, ks_a);
        assert_eq!(requests.load(std::sync::atomic::Ordering::SeqCst), 1);

        // Repeat fetch_keyset_by_id and resolve_active_keyset hit immutable cache (0 extra RTTs).
        let cached = client.fetch_keyset_by_id(ks_a).await.unwrap();
        assert_eq!(cached.keys, fetched.keys);
        let resolved = client
            .resolve_active_keyset(&[KeysetSummary {
                id: ks_a.to_string(),
                unit: "sat".to_string(),
                active: true,
                input_fee_ppk: 0,
            }])
            .await
            .unwrap();
        assert_eq!(resolved.id, ks_a);
        assert_eq!(requests.load(std::sync::atomic::Ordering::SeqCst), 1);

        // If fresh /v1/keysets advertises a rotated active keyset ID, resolve_active_keyset misses
        // cache and fetches /v1/keys from the mint.
        let _ = client
            .resolve_active_keyset(&[KeysetSummary {
                id: ks_b.to_string(),
                unit: "sat".to_string(),
                active: true,
                input_fee_ppk: 0,
            }])
            .await
            .unwrap();
        assert_eq!(requests.load(std::sync::atomic::Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn mint_info_is_cached_and_single_flighted() {
        let body = r#"{"name":"MockMint","nuts":{"11":{"supported":true},"15":{"methods":[{"method":"bolt11","unit":"sat"}]}}}"#;
        let (url, requests) = mint_server(format!(
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        ));
        let client = MintClient::new(&url);

        let (nut11, nut15) = tokio::join!(client.supports_nut11(), client.supports_nut15());
        assert!(nut11.unwrap());
        assert!(nut15.unwrap());
        assert!(client.fetch_info().await.is_ok());
        assert_eq!(requests.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn melt_tokens_skips_keysets_fetch_without_short_v2_keyset_ids() {
        let body = r#"{"paid":true,"payment_preimage":"preimg","change":[]}"#;
        let (url, requests) = mint_server(format!(
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        ));
        let client = MintClient::new(&url);
        let proofs = vec![Proof {
            id: "009a1f293252f338".to_string(),
            amount: 64,
            secret: "sec".to_string(),
            c: "02".to_string() + &"11".repeat(32),
            witness: None,
            dleq: None,
            b_prime: None,
            c_prime: None,
            derivation_index: 0,
        }];
        let (paid, preimage, _) = client
            .melt_tokens(&proofs, "lnbc1...", Some("quote-1"), None)
            .await
            .unwrap();
        assert!(paid);
        assert_eq!(preimage.as_deref(), Some("preimg"));
        // Only POST /v1/melt/bolt11 ran; no redundant GET /v1/keysets.
        assert_eq!(requests.load(std::sync::atomic::Ordering::SeqCst), 1);
    }
}
