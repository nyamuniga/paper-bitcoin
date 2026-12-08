use std::{collections::HashMap, path::PathBuf};
use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};
use ecash_core::types::{Proof, Transaction};

// ─── Keyset type aliases ──────────────────────────────────────────────────────

/// One keyset: `amount -> compressed pubkey hex`.
pub type KeysetKeys = HashMap<u64, String>;

/// All keysets a mint serves: `keyset_id -> KeysetKeys`.
pub type MintKeysets = HashMap<String, KeysetKeys>;

/// Sentinel keyset ID under which keys migrated from the old flat wallet
/// format are stored. Never a valid hex keyset ID, so it can't collide
/// with a real one.
pub const LEGACY_KEYSET_ID: &str = "__legacy__";

// ─── Wallet State ─────────────────────────────────────────────────────────────

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct WalletState {
    #[serde(default)]
    pub ecash_invoices: Vec<crate::ecash_invoice::SavedEcashInvoice>,
    #[serde(default)]
    pub stable_operations: Vec<crate::stable::StableOperation>,
    #[serde(default)]
    pub momo_operations: Vec<serde_json::Value>,
    #[serde(default)]
    pub note_seed_counter: u64,
    pub seed_hex: String,
    /// BIP39 mnemonic phrase (24 words). Stored so `info` can display it.
    pub mnemonic: Option<String>,
    pub derivation_index: u64,
    pub proofs: HashMap<String, Vec<Proof>>,
    #[serde(default)]
    pub mints: Vec<String>,
    /// Mint public keys cached from previous sessions, used for offline DLEQ
    /// verification.
    ///
    /// Shape: `mint_url -> keyset_id -> (denomination -> compressed pubkey hex)`.
    ///
    /// The keyset-ID level is essential: `keysets[0]` from `/v1/keys` is *not*
    /// guaranteed to be the keyset a given proof was signed under, and a mint
    /// retains rotated-out keysets in that array. Without the ID, DLEQ
    /// verification fails whenever the note uses a non-active keyset.
    ///
    /// Legacy wallets (pre-keyset-ID) are migrated on load by wrapping the old
    /// flat map under `LEGACY_KEYSET_ID`.
    #[serde(default, deserialize_with = "deserialize_trusted_keys")]
    pub trusted_keys: HashMap<String, MintKeysets>,
    #[serde(default)]
    pub transactions: Vec<Transaction>,
    #[serde(default)]
    pub custom_nostr_key: Option<String>,
    #[serde(default)]
    pub default_nostr_key: Option<String>,
}

impl WalletState {
    pub fn get_nostr_privkey(&self) -> Option<&str> {
        self.custom_nostr_key.as_deref().or(self.default_nostr_key.as_deref())
    }

    /// Idempotently record the default Nostr private key if it differs from the current value.
    pub fn set_default_nostr_key(&mut self, key: &str) {
        if self.default_nostr_key.as_deref() != Some(key) {
            self.default_nostr_key = Some(key.to_string());
        }
    }

    /// Ensure a normalized mint URL is tracked in the wallet's known mints list.
    pub fn ensure_mint(&mut self, mint_url: &str) -> String {
        let clean_url = normalize_mint_url(mint_url);
        if !self.mints.contains(&clean_url) {
            self.mints.push(clean_url.clone());
        }
        clean_url
    }

    /// Credit newly received proofs to a normalized mint URL and ensure the mint is tracked.
    pub fn credit_proofs(&mut self, mint_url: &str, new_proofs: Vec<Proof>) {
        let clean_url = self.ensure_mint(mint_url);
        self.proofs.entry(clean_url).or_default().extend(new_proofs);
    }

    /// Prepend a transaction record to the wallet journal.
    pub fn record_transaction(&mut self, tx: Transaction) {
        self.transactions.insert(0, tx);
    }

    /// Locate a mutable transaction record by ID.
    pub fn find_transaction_mut(&mut self, id: &str) -> Option<&mut Transaction> {
        self.transactions.iter_mut().find(|tx| tx.id == id)
    }

    /// Advance `derivation_index` past the highest derivation index present in stored proofs.
    pub fn advance_derivation_index_past_proofs(&mut self) {
        let max_proof_idx = self
            .proofs
            .values()
            .flat_map(|ps| ps.iter().map(|p| p.derivation_index))
            .max()
            .unwrap_or(0);
        if max_proof_idx > 0 && self.derivation_index <= max_proof_idx {
            self.derivation_index = max_proof_idx + 1;
        }
    }

    /// Deterministically derive the next printable note master seed from the wallet seed
    /// and advance `note_seed_counter`.
    pub fn next_note_seed_hex(&mut self) -> Result<String> {
        let deriv = ecash_core::derivation::TokenDerivation::from_hex(&self.seed_hex)
            .map_err(|e| anyhow!("Invalid wallet seed: {}", e))?;
        let idx = self.note_seed_counter;
        self.note_seed_counter = self.note_seed_counter.saturating_add(1);
        Ok(deriv.derive_note_seed_hex(idx))
    }

    /// Replace the persisted Mobile Money transfer journal (bounded to the 100 most recent entries).
    pub fn set_momo_operations(&mut self, mut operations: Vec<serde_json::Value>) {
        operations.truncate(100);
        self.momo_operations = operations;
    }

    pub fn new(seed_hex: String, mnemonic: Option<String>) -> Self {
        Self { ecash_invoices: Vec::new(), stable_operations: Vec::new(), momo_operations: Vec::new(), note_seed_counter: 0, seed_hex, mnemonic, derivation_index: 0, proofs: HashMap::new(), mints: Vec::new(), trusted_keys: HashMap::new(), transactions: Vec::new(), custom_nostr_key: None, default_nostr_key: None }
    }

    pub fn default_path() -> PathBuf {
        crate::storage::default_wallet_path()
    }

    /// Overwrite sensitive secret strings in memory before dropping the in-memory wallet state.
    pub fn zeroize_secrets(&mut self) {
        unsafe {
            self.seed_hex.as_bytes_mut().fill(0);
        }
        self.seed_hex.clear();
        if let Some(ref mut m) = self.mnemonic {
            unsafe {
                m.as_bytes_mut().fill(0);
            }
            m.clear();
        }
        self.mnemonic = None;
        if let Some(ref mut k) = self.custom_nostr_key {
            unsafe {
                k.as_bytes_mut().fill(0);
            }
            k.clear();
        }
        self.custom_nostr_key = None;
        if let Some(ref mut k) = self.default_nostr_key {
            unsafe {
                k.as_bytes_mut().fill(0);
            }
            k.clear();
        }
        self.default_nostr_key = None;
        for proofs in self.proofs.values_mut() {
            for p in proofs.iter_mut() {
                unsafe {
                    p.secret.as_bytes_mut().fill(0);
                }
                p.secret.clear();
            }
        }
        for invoice in &mut self.ecash_invoices {
            unsafe { invoice.secret_hex.as_bytes_mut().fill(0); }
            invoice.secret_hex.clear();
            if let Some(token) = &mut invoice.pending_token {
                unsafe { token.as_bytes_mut().fill(0); }
            }
            invoice.pending_token = None;
        }
        self.proofs.clear();
    }

    /// Save wallet state as AES-256-GCM encrypted JSON (Argon2id key derivation).
    /// Uses an atomic write-to-temp-and-rename so crashes mid-write never corrupt the wallet file.
    /// Does not mutate domain state; callers normalize proofs explicitly beforehand.
    pub fn save_encrypted(&self, path: &PathBuf, passphrase: &str) -> Result<()> {
        crate::storage::save_encrypted_wallet(self, path, passphrase)
    }

    /// Load and decrypt wallet state.
    pub fn load_encrypted(path: &PathBuf, passphrase: &str) -> Result<Self> {
        let mut state = crate::storage::load_encrypted_wallet(path, passphrase)?;
        state.heal_corrupt_proofs();
        state.normalize_mints();
        Ok(state)
    }

    /// Load a legacy plaintext wallet (used only by `ecash migrate`).
    pub fn load_plaintext(path: &PathBuf) -> Result<Self> {
        let mut state = crate::storage::load_plaintext_wallet(path)?;
        state.heal_corrupt_proofs();
        state.normalize_mints();
        Ok(state)
    }

    /// Explicitly deduplicate stored proofs per mint by secret (preserving first occurrence
    /// and relative order) before persistence.
    pub fn normalize_proofs_for_persistence(&mut self) {
        for proofs in self.proofs.values_mut() {
            let mut seen = std::collections::HashSet::new();
            proofs.retain(|p| seen.insert(p.secret.clone()));
        }
    }

    pub fn balance_by_mint(&self) -> HashMap<String, u64> {
        self.proofs.iter().map(|(m, ps)| (m.clone(), ps.iter().map(|p| p.amount).sum())).collect()
    }

    pub fn total_balance(&self) -> u64 {
        self.proofs.values().flat_map(|v| v.iter()).map(|p| p.amount).sum()
    }

    /// Cache public keys for a mint (persisted in wallet.json for offline verification).
    ///
    /// `keysets` is the full `keyset_id -> (amount -> pk)` map, as returned by
    /// fetching `/v1/keys`. Do **not** flatten it: the verifier needs the
    /// per-keyset split to run DLEQ against each proof's own keyset.
    pub fn cache_mint_keys(&mut self, url: &str, keysets: MintKeysets) {
        let clean_url = normalize_mint_url(url);
        self.trusted_keys.insert(clean_url.clone(), keysets);
        // Also ensure the mint is in our known mints list
        if !self.mints.contains(&clean_url) {
            self.mints.push(clean_url);
        }
    }

    pub fn heal_corrupt_proofs(&mut self) -> u64 {
        use ecash_core::dhke::{point_from_hex, verify_dleq, BlindingSession};
        use ecash_core::derivation::TokenDerivation;

        let deriv = match TokenDerivation::from_hex(&self.seed_hex) {
            Ok(d) => d,
            Err(_) => return 0,
        };

        // Determine max derivation index from all proofs and the current counter
        let max_proof_idx = self
            .proofs
            .values()
            .flat_map(|ps| ps.iter().map(|p| p.derivation_index))
            .max()
            .unwrap_or(0);
        let max_index = std::cmp::max(
            std::cmp::max(self.derivation_index, max_proof_idx) + 150,
            300,
        );

        // Lazily pre-compute candidate sessions + their b_prime hex only if a corrupt proof is encountered.
        let mut all_sessions: Option<Vec<(u64, BlindingSession, String)>> = None;

        let mut healed_count = 0;

        for (mint, proofs) in self.proofs.iter_mut() {
            let keysets = match self.trusted_keys.get(mint) {
                Some(k) => k,
                None => continue,
            };

            for p in proofs.iter_mut() {
                // Pick the mint pubkey that matches this proof's keyset ID.
                let mint_pk_str = match lookup_pubkey(keysets, &p.id, p.amount) {
                    Some(k) => k,
                    None => continue,
                };
                let mint_pk = match point_from_hex(mint_pk_str) {
                    Ok(pk) => pk,
                    Err(_) => continue,
                };

                let mut needs_healing = false;
                if let (Some(c_p_str), Some(dleq)) = (&p.c_prime, &p.dleq) {
                    if let Ok(c_p) = point_from_hex(c_p_str) {
                        // Fast consistency check: if B' matches this session and unblinding C'
                        // reproduces stored C, the proof is already consistently unblinded
                        // (skipping the 4-scalar-mul DLEQ verification on every wallet unlock).
                        let check_sess = |sess: &BlindingSession| -> bool {
                            p.b_prime.as_ref() == Some(&sess.b_prime_hex())
                                && sess.unblind(&c_p, &mint_pk, p.amount, &p.id, None).c == p.c
                        };

                        let seeded_sess = BlindingSession::with_blinding_factor(
                            &p.secret,
                            &deriv.blinding_factor_at(p.derivation_index),
                        );
                        let is_valid = if check_sess(&seeded_sess) {
                            true
                        } else {
                            let legacy_sess = BlindingSession::new_legacy(&p.secret);
                            check_sess(&legacy_sess)
                        };

                        if !is_valid {
                            // Confirm DLEQ failure vs wrong blinding factor before healing.
                            let seeded_dleq_ok = p.b_prime.as_ref() == Some(&seeded_sess.b_prime_hex())
                                && verify_dleq(&mint_pk, &c_p, &seeded_sess.b_prime, dleq)
                                && seeded_sess.unblind(&c_p, &mint_pk, p.amount, &p.id, None).c == p.c;
                            if !seeded_dleq_ok {
                                needs_healing = true;
                            }
                        }
                    } else {
                        needs_healing = true;
                    }
                }

                if needs_healing {
                    if let (Some(c_p_str), Some(dleq)) = (&p.c_prime, &p.dleq) {
                        if let Ok(c_p) = point_from_hex(c_p_str) {
                            let sessions = all_sessions.get_or_insert_with(|| {
                                let mut list = Vec::with_capacity((max_index as usize) * 2);
                                for idx in 0..max_index {
                                    let s1 = deriv.session_at(idx);
                                    let b1 = s1.b_prime_hex();
                                    list.push((idx, s1, b1));
                                    let s2 = deriv.session_at_legacy(idx);
                                    let b2 = s2.b_prime_hex();
                                    list.push((idx, s2, b2));
                                }
                                list
                            });
                            // First pass: O(1) string match on b_prime before scanning via verify_dleq.
                            let matched_by_bprime = p.b_prime.as_deref().and_then(|bp| {
                                sessions.iter().find(|(_, sess, b_hex)| {
                                    b_hex == bp && verify_dleq(&mint_pk, &c_p, &sess.b_prime, dleq)
                                })
                            });
                            let matched = matched_by_bprime.or_else(|| {
                                sessions
                                    .iter()
                                    .find(|(_, sess, _)| verify_dleq(&mint_pk, &c_p, &sess.b_prime, dleq))
                            });
                            if let Some((idx, sess, _)) = matched {
                                tracing::info!(
                                    "Auto-healed proof for amount {}! Restored from secret idx {}",
                                    p.amount,
                                    idx
                                );
                                let mut new_proof =
                                    sess.unblind(&c_p, &mint_pk, p.amount, &p.id, Some(dleq.clone()));
                                new_proof.derivation_index = *idx;
                                *p = new_proof;
                                healed_count += 1;
                            }
                        }
                    }
                }
            }
        }

        if healed_count > 0 {
            tracing::info!("Successfully auto-healed {} corrupted proofs.", healed_count);
        }
        healed_count
    }

    pub fn remove_mint(&mut self, mint_url: &str) -> Result<()> {
        let mint_url = normalize_mint_url(mint_url);
        let balances = self.balance_by_mint();
        if balances.get(&mint_url).copied().unwrap_or(0) > 0 {
            return Err(anyhow::anyhow!("Cannot remove a mint with a non-zero balance"));
        }

        self.mints.retain(|m| m != &mint_url);
        self.trusted_keys.remove(&mint_url);
        self.proofs.remove(&mint_url);
        Ok(())
    }

    pub fn normalize_mints(&mut self) {
        // Safe lowercase mints list
        let mut new_mints = Vec::new();
        for m in &self.mints {
            let m_lower = normalize_mint_url(m);
            if !new_mints.contains(&m_lower) {
                new_mints.push(m_lower);
            }
        }
        self.mints = new_mints;

        // Lowercase trusted_keys (only the outer key changes; inner keysets are untouched)
        let mut new_keys = HashMap::new();
        for (k, v) in self.trusted_keys.drain() {
            new_keys.insert(normalize_mint_url(&k), v);
        }
        self.trusted_keys = new_keys;

        // Lowercase proofs keys
        let mut new_proofs = HashMap::new();
        for (k, v) in self.proofs.drain() {
            let key_lower = normalize_mint_url(&k);
            new_proofs.entry(key_lower).or_insert_with(Vec::new).extend(v);
        }
        self.proofs = new_proofs;

        // Lowercase transactions
        for tx in &mut self.transactions {
            tx.mint_url = normalize_mint_url(&tx.mint_url);
            match &mut tx.tx_type {
                ecash_core::types::TransactionType::Issue(data) => {
                    data.hub_mint = normalize_mint_url(&data.hub_mint);
                    for a in &mut data.allocations {
                        a.0 = normalize_mint_url(&a.0);
                    }
                    for c in &mut data.child_quotes {
                        c.0 = normalize_mint_url(&c.0);
                    }
                    if let Some(note) = &mut data.note {
                        note.mint_urls = note.mint_urls.iter().map(|m| normalize_mint_url(m)).collect();
                        for e in &mut note.public_data.entries {
                            e.mint = normalize_mint_url(&e.mint);
                        }
                    }
                }
                ecash_core::types::TransactionType::Redeem(data) => {
                    for e in &mut data.public_data.entries {
                        e.mint = normalize_mint_url(&e.mint);
                    }
                }
                _ => {}
            }
        }
    }
}

// ─── Keyset pubkey lookup ─────────────────────────────────────────────────────

/// Resolve the mint pubkey that signed a proof.
///
/// Prefers the exact keyset named by `keyset_id`. Falls back to the sentinel
/// `LEGACY_KEYSET_ID` bucket only — never guesses across real keysets, since
/// that's exactly what caused the `DLEQ proof failed for proof 0` bug.
fn lookup_pubkey<'a>(
    keysets: &'a MintKeysets,
    keyset_id: &str,
    amount: u64,
) -> Option<&'a String> {
    if !keyset_id.is_empty() {
        if let Some(pk) = keysets.get(keyset_id).and_then(|k| k.get(&amount)) {
            return Some(pk);
        }
        // Keyset rotated out, or wallet migrated from flat shape. Fall back
        // *only* to the migration sentinel — real keyset collisions stay
        // unambiguous.
        return keysets.get(LEGACY_KEYSET_ID).and_then(|k| k.get(&amount));
    }
    // Legacy proof with no keyset id: try sentinel first, then any keyset.
    keysets
        .get(LEGACY_KEYSET_ID)
        .and_then(|k| k.get(&amount))
        .or_else(|| keysets.values().find_map(|k| k.get(&amount)))
}

// ─── Trusted-keys migration ───────────────────────────────────────────────────

/// Custom deserializer that accepts both the new
/// `mint -> keyset_id -> (amt -> pk)` shape and the legacy
/// `mint -> (amt -> pk)` shape.
///
/// Legacy maps are wrapped under `LEGACY_KEYSET_ID` so DLEQ verification
/// can still look them up (via the fallback in `lookup_pubkey`) while keeping
/// the new shape uniform. Users re-fetching keys from the mint on next verify
/// replaces the sentinel bucket with real keyset IDs.
fn deserialize_trusted_keys<'de, D>(
    deserializer: D,
) -> Result<HashMap<String, MintKeysets>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    use serde_json::Value;

    // Parse the field as loose JSON first. We can't use `#[serde(untagged)]`
    // here because serde's untagged machinery buffers into `Content`, and
    // `Content`'s deserializer refuses to coerce JSON object keys ("1") into
    // u64 — which breaks both the new and legacy shapes (both contain
    // HashMap<u64, String>). Parsing to Value sidesteps that: serde_json's
    // own deserializer happily converts string keys to u64 when asked.
    let raw: HashMap<String, Value> = match HashMap::deserialize(deserializer) {
        Ok(m) => m,
        Err(e) => {
            tracing::warn!("trusted_keys: outer map failed to parse ({e}); resetting to empty");
            return Ok(HashMap::new());
        }
    };

    let mut out: HashMap<String, MintKeysets> = HashMap::new();
    for (mint, val) in raw {
        let Some(obj) = val.as_object() else {
            tracing::warn!("trusted_keys[{}]: not a JSON object, skipping", mint);
            continue;
        };
        if obj.is_empty() {
            out.insert(mint, MintKeysets::new());
            continue;
        }

        // New shape: { keyset_id: { "1": "pk", "2": "pk", ... } }
        //   → every value is a JSON object
        // Legacy shape: { "1": "pk", "2": "pk", ... }
        //   → every value is a JSON string
        let all_objects = obj.values().all(|v| v.is_object());
        let all_strings = obj.values().all(|v| v.is_string());

        if all_objects {
            match serde_json::from_value::<MintKeysets>(val.clone()) {
                Ok(ks) => {
                    out.insert(mint, ks);
                }
                Err(e) => {
                    tracing::warn!("trusted_keys[{}]: bad new-shape keysets ({e}), skipping", mint);
                }
            }
        } else if all_strings {
            match serde_json::from_value::<KeysetKeys>(val.clone()) {
                Ok(flat) => {
                    let mut wrapped = MintKeysets::new();
                    wrapped.insert(LEGACY_KEYSET_ID.to_string(), flat);
                    out.insert(mint, wrapped);
                }
                Err(e) => {
                    tracing::warn!("trusted_keys[{}]: bad legacy keys ({e}), skipping", mint);
                }
            }
        } else {
            tracing::warn!("trusted_keys[{}]: mixed value shapes, skipping", mint);
        }
    }
    Ok(out)
}

pub fn normalize_mint_url(url_str: &str) -> String {
    let clean = url_str.trim_end_matches('/');

    // Automatically prepend https:// if no scheme is provided
    let with_scheme = if !clean.starts_with("http://") && !clean.starts_with("https://") {
        format!("https://{}", clean)
    } else {
        clean.to_string()
    };

    if let Ok(parsed) = reqwest::Url::parse(&with_scheme) {
        parsed.to_string().trim_end_matches('/').to_string()
    } else {
        // Fallback: don't use to_lowercase as it destroys path casing like /Bitcoin
        with_scheme
    }
}

// ─── BIP39 Mnemonic ───────────────────────────────────────────────────────────

/// Generate a fresh 24-word BIP39 mnemonic. Returns `(mnemonic_phrase, seed_hex)`.
/// The seed_hex is the raw 32-byte entropy, which feeds directly into `TokenDerivation`.
pub fn generate_mnemonic() -> Result<(String, String)> {
    use bip39::Mnemonic;
    use rand::RngCore;
    // 32 bytes = 256 bits = 24 words
    let mut entropy = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut entropy);
    let mnemonic = Mnemonic::from_entropy(&entropy)
        .map_err(|e| anyhow!("Failed to generate mnemonic: {}", e))?;
    let phrase = mnemonic.to_string();
    let seed_hex = hex::encode(&entropy);
    Ok((phrase, seed_hex))
}

/// Recover a wallet seed from a BIP39 mnemonic phrase.
pub fn mnemonic_to_seed_hex(phrase: &str) -> Result<String> {
    use bip39::Mnemonic;
    let mnemonic = Mnemonic::parse(phrase)
        .map_err(|e| anyhow!("Invalid mnemonic: {}", e))?;
    let entropy = mnemonic.to_entropy();
    if entropy.len() != 32 {
        return Err(anyhow!("Mnemonic must be 24 words (256-bit entropy)"));
    }
    Ok(hex::encode(&entropy))
}

// ─── Wallet Encryption ────────────────────────────────────────────────────────

pub use crate::storage::{decrypt_wallet, encrypt_wallet, EncryptedWallet};

pub fn encrypt_local_secret(secret: &str, context_key: &str) -> Result<(String, String)> {
    use aes_gcm::{Aes256Gcm, KeyInit};
    use aes_gcm::aead::Aead;
    use k256::sha2::{Sha256, Digest};
    use rand::RngCore;

    let mut hasher = Sha256::new();
    hasher.update(b"physical-ecash-local-auth-v1:");
    hasher.update(context_key.as_bytes());
    let key_bytes: [u8; 32] = hasher.finalize().into();

    let mut nonce_bytes = [0u8; 12];
    rand::rngs::OsRng.fill_bytes(&mut nonce_bytes);

    let cipher = Aes256Gcm::new_from_slice(&key_bytes)
        .map_err(|e| anyhow!("Key init failed: {}", e))?;
    let nonce = aes_gcm::Nonce::from(nonce_bytes);
    let ciphertext = cipher.encrypt(&nonce, secret.as_bytes())
        .map_err(|e| anyhow!("Encryption failed: {}", e))?;

    Ok((hex::encode(nonce_bytes), hex::encode(ciphertext)))
}

pub fn decrypt_local_secret(nonce_hex: &str, ciphertext_hex: &str, context_key: &str) -> Result<String> {
    use aes_gcm::{Aes256Gcm, KeyInit};
    use aes_gcm::aead::Aead;
    use k256::sha2::{Sha256, Digest};

    let mut hasher = Sha256::new();
    hasher.update(b"physical-ecash-local-auth-v1:");
    hasher.update(context_key.as_bytes());
    let key_bytes: [u8; 32] = hasher.finalize().into();

    let nonce_bytes = hex::decode(nonce_hex).context("Invalid nonce")?;
    let ciphertext = hex::decode(ciphertext_hex).context("Invalid ciphertext")?;
    let nonce_arr: [u8; 12] = nonce_bytes.try_into().map_err(|_| anyhow!("Nonce must be 12 bytes"))?;
    let nonce = aes_gcm::Nonce::from(nonce_arr);
    let cipher = Aes256Gcm::new_from_slice(&key_bytes)
        .map_err(|e| anyhow!("Key init failed: {}", e))?;

    let plaintext = cipher.decrypt(&nonce, ciphertext.as_ref())
        .map_err(|_| anyhow!("Decryption failed"))?;
    String::from_utf8(plaintext).context("Invalid UTF-8 in secret")
}