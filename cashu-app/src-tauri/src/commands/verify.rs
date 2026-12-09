use crate::commands::auth::AppState;
use crate::error::CommandResult;
use std::collections::{HashMap, HashSet};
use tauri::State;

// ─── Keyset helper ────────────────────────────────────────────────────────────

/// A mint's public keys indexed by keyset ID, then denomination.
/// `keyset_id -> (amount -> pubkey_hex)`
type KeysetMap = HashMap<String, HashMap<u64, String>>;

#[cfg(not(test))]
static VERIFY_HTTP_CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();

fn verify_http_client() -> reqwest::Client {
    #[cfg(test)]
    {
        reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(3))
            .timeout(std::time::Duration::from_secs(4))
            .build()
            .unwrap_or_default()
    }
    #[cfg(not(test))]
    {
        VERIFY_HTTP_CLIENT
            .get_or_init(|| {
                reqwest::Client::builder()
                    .connect_timeout(std::time::Duration::from_secs(3))
                    .timeout(std::time::Duration::from_secs(4))
                    .pool_idle_timeout(std::time::Duration::from_secs(60))
                    .build()
                    .unwrap_or_default()
            })
            .clone()
    }
}

/// Fetch **every** keyset the mint serves.
///
/// `keysets[0]` is NOT guaranteed to be the keyset a given proof was signed
/// under — a mint retains rotated-out keysets in this array. Returning them all
/// lets the verifier pick the correct pubkey per proof by `proof.id`.
///
/// Returns `None` only if the mint is unreachable or returned non-JSON.
/// Individual malformed keysets are skipped.
async fn fetch_mint_keysets(url: &str) -> Option<KeysetMap> {
    let client = verify_http_client();
    let res = client
        .get(format!("{}/v1/keys", url.trim_end_matches('/')))
        .send()
        .await
        .ok()?;
    let v: serde_json::Value = res.json().await.ok()?;

    let arr = v["keysets"].as_array()?;
    let mut out = KeysetMap::new();
    for ks in arr {
        let Some(id) = ks["id"].as_str() else { continue };
        let Some(keys_obj) = ks["keys"].as_object() else { continue };
        let mut keys = HashMap::new();
        for (amt_str, pk) in keys_obj {
            if let (Ok(amt), Some(pk_str)) = (amt_str.parse::<u64>(), pk.as_str()) {
                keys.insert(amt, pk_str.to_string());
            }
        }
        out.insert(id.to_string(), keys);
    }
    Some(out)
}

async fn fetch_missing_keysets_parallel(
    entries: &[ecash_core::types::PublicTokenEntry],
    trusted_keys: &mut HashMap<String, KeysetMap>,
) -> bool {
    let missing_mints: Vec<String> = entries
        .iter()
        .filter(|entry| missing_keysets_for_entry(entry, trusted_keys))
        .map(|entry| entry.mint.clone())
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    if missing_mints.is_empty() {
        return false;
    }

    let mut join_set = tokio::task::JoinSet::new();
    for mint in missing_mints {
        join_set.spawn(async move {
            let fetched = fetch_mint_keysets(&mint).await;
            (mint, fetched)
        });
    }
    let mut fetched_any = false;
    while let Some(joined) = join_set.join_next().await {
        if let Ok((mint, Some(fresh))) = joined {
            let merged = trusted_keys.entry(mint).or_default();
            for (id, keys) in fresh {
                merged.insert(id, keys);
            }
            fetched_any = true;
        }
    }
    fetched_any
}

struct DecodedVerifyPayload {
    pub_data: ecash_core::types::PublicNoteData,
    block_height: u64,
    serial: String,
    key_ids: Vec<String>,
}

fn decode_verify_payload(bin_b64: &str) -> Result<DecodedVerifyPayload, crate::error::CommandError> {
    let bin_data = crate::utils::decode_qr_payload(bin_b64)
        .map_err(|e| anyhow::anyhow!("Invalid QR payload: {}", e))?;

    let (pub_data, block_height) =
        if let Ok(note) = ecash_core::compact::decode_full_note(&bin_data) {
            (note.public_data, note.block_height)
        } else if let Ok(dec) = ecash_core::compact::decode_public_data(&bin_data) {
            (dec.data, dec.block_height)
        } else {
            return Err(crate::error::CommandError(
                "Could not decode verification payload.".to_string(),
            ));
        };

    let hash = &pub_data.validation_hash;
    let chars: Vec<char> = hash.to_uppercase().chars().take(12).collect();
    let serial = if chars.len() >= 12 {
        format!(
            "{}-{}-{}",
            chars[..4].iter().collect::<String>(),
            chars[4..8].iter().collect::<String>(),
            chars[8..12].iter().collect::<String>()
        )
    } else {
        hash.to_uppercase()
    };

    let mut key_ids = Vec::new();
    for entry in &pub_data.entries {
        for proof in &entry.proofs {
            if !key_ids.contains(&proof.id) {
                key_ids.push(proof.id.clone());
            }
        }
    }

    Ok(DecodedVerifyPayload {
        pub_data,
        block_height,
        serial,
        key_ids,
    })
}

fn missing_keysets_for_entry(
    entry: &ecash_core::types::PublicTokenEntry,
    trusted_keys: &HashMap<String, KeysetMap>,
) -> bool {
    let needed: HashSet<&str> = entry
        .proofs
        .iter()
        .map(|p| p.id.as_str())
        .filter(|id| !id.is_empty())
        .collect();
    match trusted_keys.get(&entry.mint) {
        Some(cached) => !needed.iter().all(|id| cached.contains_key(*id)),
        None => true,
    }
}

/// Pure offline verification using only locally cached keysets (zero network I/O).
fn run_local_verification(
    pub_data: &ecash_core::types::PublicNoteData,
    trusted_keys: &HashMap<String, KeysetMap>,
    known_mints: &[String],
) -> (ecash_verifier::VerificationResult, Vec<String>) {
    let mut verifier = ecash_verifier::OfflineVerifier::new();
    let mut missing_keyset_mints = Vec::new();

    for entry in &pub_data.entries {
        let url = &entry.mint;
        if missing_keysets_for_entry(entry, trusted_keys) {
            missing_keyset_mints.push(url.clone());
        }
        if let Some(keysets) = trusted_keys.get(url) {
            if !keysets.is_empty() {
                let name = if known_mints.contains(url) {
                    "Trusted Mint"
                } else {
                    "Mint"
                };
                verifier.trust_mint(url.clone(), name.to_string(), keysets.clone());
            }
        }
    }

    (verifier.verify(pub_data), missing_keyset_mints)
}

async fn read_wallet_verify_context(
    state: &State<'_, AppState>,
    entries: &[ecash_core::types::PublicTokenEntry],
) -> (HashMap<String, KeysetMap>, Vec<String>, Option<String>) {
    match state.lock_and_get_wallet().await {
        Ok((wallet_guard, _, _)) => {
            if let Some(ref w_state) = *wallet_guard {
                // Only clone keysets for the mints actually present on this note.
                let mut scoped_keys = HashMap::with_capacity(entries.len());
                for entry in entries {
                    if let Some(ks) = w_state.trusted_keys.get(&entry.mint) {
                        scoped_keys.insert(entry.mint.clone(), ks.clone());
                    }
                }
                (
                    scoped_keys,
                    w_state.mints.clone(),
                    w_state.get_nostr_privkey().map(str::to_string),
                )
            } else {
                (HashMap::new(), Vec::new(), None)
            }
        }
        Err(_) => (HashMap::new(), Vec::new(), None),
    }
}

fn build_verify_json(
    res: ecash_verifier::VerificationResult,
    decoded: &DecodedVerifyPayload,
    missing_keyset_mints: Vec<String>,
    spend_state_str: &str,
    nostr_privkey: Option<&str>,
) -> CommandResult<serde_json::Value> {
    let now_secs = ecash_wallet::p2pk::current_unix_secs();
    let (issuer_attestation_status, issuer_pubkey) =
        match decoded.pub_data.issuer_attestation.as_ref() {
            Some(att) => {
                let valid = ecash_core::verify_note_attestation(
                    &decoded.pub_data.validation_hash,
                    att,
                );
                (
                    if valid { "valid" } else { "invalid" },
                    Some(att.issuer_pubkey.clone()),
                )
            }
            None => ("none", None),
        };

    match res {
        ecash_verifier::VerificationResult::Valid {
            face_value_sats,
            proof_total_sats,
            mint_urls,
            p2pk_lock,
        } => {
            let lock_authorization = ecash_wallet::p2pk::evaluate_wallet_lock_authorization(
                p2pk_lock.as_ref(),
                nostr_privkey,
                now_secs,
            );
            Ok(serde_json::json!({
                "success": true,
                "untrusted": false,
                "mints": mint_urls,
                "missing_keyset_mints": missing_keyset_mints,
                "face_value_sats": face_value_sats,
                "proof_total_sats": proof_total_sats,
                "spend_state": spend_state_str,
                "validation_hash": decoded.pub_data.validation_hash,
                "serial_number": decoded.serial,
                "block_height": decoded.block_height,
                "key_ids": decoded.key_ids,
                "p2pk_lock": p2pk_lock,
                "lock_authorization": lock_authorization,
                "issuer_attestation_status": issuer_attestation_status,
                "issuer_pubkey": issuer_pubkey,
            }))
        }
        ecash_verifier::VerificationResult::ValidUntrusted {
            face_value_sats,
            proof_total_sats,
            mint_urls,
            p2pk_lock,
        } => {
            let lock_authorization = ecash_wallet::p2pk::evaluate_wallet_lock_authorization(
                p2pk_lock.as_ref(),
                nostr_privkey,
                now_secs,
            );
            Ok(serde_json::json!({
                "success": true,
                "untrusted": true,
                "mints": mint_urls,
                "missing_keyset_mints": missing_keyset_mints,
                "face_value_sats": face_value_sats,
                "proof_total_sats": proof_total_sats,
                "spend_state": spend_state_str,
                "validation_hash": decoded.pub_data.validation_hash,
                "serial_number": decoded.serial,
                "block_height": decoded.block_height,
                "key_ids": decoded.key_ids,
                "p2pk_lock": p2pk_lock,
                "lock_authorization": lock_authorization,
                "issuer_attestation_status": issuer_attestation_status,
                "issuer_pubkey": issuer_pubkey,
            }))
        }
        _ => Err(crate::error::CommandError(format!(
            "Verification failed: {:?}",
            res
        ))),
    }
}

// ─── Commands ─────────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn decode_bin(bin_b64: String) -> CommandResult<serde_json::Value> {
    let bin_data = crate::utils::decode_qr_payload(&bin_b64)
        .map_err(|e| anyhow::anyhow!("Invalid QR payload: {}", e))?;

    // Try decoding as Full PhysicalNote (Private/Redemption QR)
    if let Ok(note) = ecash_core::compact::decode_full_note(&bin_data) {
        return Ok(serde_json::json!({
            "type": "full",
            "amount_sats": note.amount_sats,
            "validation_hash": note.validation_hash,
            "p2pk_lock": note.public_data.p2pk_lock,
            "public_data": note.public_data,
            "note": note
        }));
    }

    // Try decoding as PublicNoteData (Public/Verification QR)
    if let Ok(dec) = ecash_core::compact::decode_public_data(&bin_data) {
        return Ok(serde_json::json!({
            "type": "public",
            "amount_sats": dec.face_value_sats,
            "validation_hash": dec.data.validation_hash,
            "p2pk_lock": dec.data.p2pk_lock,
            "public_data": dec.data
        }));
    }

    Err(crate::error::CommandError(
        "Could not decode QR code. Not a valid E-Cash note.".to_string(),
    ))
}

/// Instant offline-only note verification using cached mint keysets (zero network I/O).
#[tauri::command]
pub async fn verify_note_offline(
    bin_b64: String,
    state: State<'_, AppState>,
) -> CommandResult<serde_json::Value> {
    let decoded = decode_verify_payload(&bin_b64)?;
    let (trusted_keys, known_mints, nostr_privkey) =
        read_wallet_verify_context(&state, &decoded.pub_data.entries).await;
    let (res, missing_keyset_mints) =
        run_local_verification(&decoded.pub_data, &trusted_keys, &known_mints);

    build_verify_json(
        res,
        &decoded,
        missing_keyset_mints,
        "checking",
        nostr_privkey.as_deref(),
    )
}

/// Asynchronous online check: fetches any missing mint keysets for DLEQ upgrade
/// and queries each mint for spend status without blocking offline verification.
#[tauri::command]
pub async fn check_note_spend_state(
    bin_b64: String,
    state: State<'_, AppState>,
) -> CommandResult<serde_json::Value> {
    let decoded = decode_verify_payload(&bin_b64)?;
    let (mut trusted_keys, known_mints, _) =
        read_wallet_verify_context(&state, &decoded.pub_data.entries).await;

    let fetched_any =
        fetch_missing_keysets_parallel(&decoded.pub_data.entries, &mut trusted_keys).await;

    let mut persistence_warning: Option<String> = None;
    if fetched_any {
        if let Ok((mut wg, path, pass)) = state.lock_and_get_wallet().await {
            if let Some(ref mut ws) = *wg {
                for entry in &decoded.pub_data.entries {
                    if let Some(merged) = trusted_keys.get(&entry.mint) {
                        ws.trusted_keys.insert(entry.mint.clone(), merged.clone());
                    }
                }
                ws.normalize_proofs_for_persistence();
                if let Err(save_err) = ws.save_encrypted(&path, &pass) {
                    persistence_warning = Some(format!("Failed to cache mint keysets: {save_err}"));
                }
            }
        }
    }

    let (res, missing_keyset_mints) =
        run_local_verification(&decoded.pub_data, &trusted_keys, &known_mints);
    let untrusted = matches!(res, ecash_verifier::VerificationResult::ValidUntrusted { .. });
    let dleq_verified = matches!(res, ecash_verifier::VerificationResult::Valid { .. });

    let spend_state_str = match &res {
        ecash_verifier::VerificationResult::Valid { .. }
        | ecash_verifier::VerificationResult::ValidUntrusted { .. } => {
            match ecash_verifier::OfflineVerifier::check_spend_state(&decoded.pub_data).await {
                Ok(ecash_verifier::SpentStatus::Unspent) => "unspent",
                Ok(ecash_verifier::SpentStatus::Spent) => "spent",
                Ok(ecash_verifier::SpentStatus::PartiallySpent) => "partially_spent",
                Err(_) => "unknown",
            }
        }
        _ => "unknown",
    };

    Ok(serde_json::json!({
        "spend_state": spend_state_str,
        "untrusted": untrusted,
        "dleq_verified": dleq_verified,
        "missing_keyset_mints": missing_keyset_mints,
        "warning": persistence_warning,
    }))
}

#[tauri::command]
pub async fn verify_note(
    bin_b64: String,
    state: State<'_, AppState>,
) -> CommandResult<serde_json::Value> {
    let decoded = decode_verify_payload(&bin_b64)?;
    let (mut trusted_keys, known_mints, nostr_privkey) =
        read_wallet_verify_context(&state, &decoded.pub_data.entries).await;

    let fetched_any =
        fetch_missing_keysets_parallel(&decoded.pub_data.entries, &mut trusted_keys).await;

    if fetched_any {
        if let Ok((mut wg, path, pass)) = state.lock_and_get_wallet().await {
            if let Some(ref mut ws) = *wg {
                for entry in &decoded.pub_data.entries {
                    if let Some(merged) = trusted_keys.get(&entry.mint) {
                        ws.trusted_keys.insert(entry.mint.clone(), merged.clone());
                    }
                }
                ws.normalize_proofs_for_persistence();
                if let Err(save_err) = ws.save_encrypted(&path, &pass) {
                    return Err(crate::error::CommandError(format!(
                        "Verified note but failed to persist cached mint keysets: {save_err}"
                    )));
                }
            }
        }
    }

    let (res, missing_keyset_mints) =
        run_local_verification(&decoded.pub_data, &trusted_keys, &known_mints);

    // Check spend state if the note is valid or valid untrusted
    let spend_state_str = match &res {
        ecash_verifier::VerificationResult::Valid { .. }
        | ecash_verifier::VerificationResult::ValidUntrusted { .. } => {
            match ecash_verifier::OfflineVerifier::check_spend_state(&decoded.pub_data).await {
                Ok(ecash_verifier::SpentStatus::Unspent) => "unspent",
                Ok(ecash_verifier::SpentStatus::Spent) => "spent",
                Ok(ecash_verifier::SpentStatus::PartiallySpent) => "partially_spent",
                Err(_) => "unknown",
            }
        }
        _ => "unknown",
    };

    build_verify_json(
        res,
        &decoded,
        missing_keyset_mints,
        spend_state_str,
        nostr_privkey.as_deref(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use ecash_core::types::{PublicNoteData, PublicProof, PublicTokenEntry};

    fn sample_public_note(mint: &str, keyset_id: &str) -> PublicNoteData {
        let entries = vec![PublicTokenEntry {
            mint: mint.to_string(),
            proofs: vec![PublicProof {
                amount: 64,
                id: keyset_id.to_string(),
                c: "02".to_string() + &"11".repeat(32),
                c_prime: None,
                b_prime: None,
                witness: None,
                dleq: None,
                y: Some("02".to_string() + &"22".repeat(32)),
                derivation_index: 0,
            }],
        }];
        let validation_hash = ecash_core::dhke::compute_note_validation_hash(&entries, None);
        PublicNoteData {
            entries,
            validation_hash,
            face_value_sats: 64,
            p2pk_lock: None,
            issuer_attestation: None,
        }
    }

    #[test]
    fn offline_verification_reports_missing_keysets_without_network() {
        let pub_data = sample_public_note("https://mint.example", "009a1f293253e41e");
        let (res, missing) = run_local_verification(&pub_data, &HashMap::new(), &[]);
        assert!(matches!(
            res,
            ecash_verifier::VerificationResult::ValidUntrusted {
                face_value_sats: 64,
                proof_total_sats: 64,
                ..
            }
        ));
        assert_eq!(missing, vec!["https://mint.example".to_string()]);
    }

    #[test]
    fn missing_keysets_check_passes_when_required_keyset_is_cached() {
        let pub_data = sample_public_note("https://mint.example", "009a1f293253e41e");
        let mut keysets = HashMap::new();
        keysets.insert("009a1f293253e41e".to_string(), HashMap::new());
        let mut trusted = HashMap::new();
        trusted.insert("https://mint.example".to_string(), keysets);
        assert!(!missing_keysets_for_entry(&pub_data.entries[0], &trusted));
    }
}