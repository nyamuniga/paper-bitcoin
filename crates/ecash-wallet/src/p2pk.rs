//! Shared Cashu NUT-11 P2PK authorization and BIP-340 Schnorr witness signing.

use anyhow::{anyhow, Result};
use ecash_core::{
    p2pk::{evaluate_lock_authorization, to_xonly_hex, P2pkAuthorizationStatus, P2pkLock},
    types::Proof,
};
use k256::schnorr::signature::hazmat::PrehashSigner;
use k256::sha2::{Digest, Sha256};

/// Current Unix timestamp in seconds.
pub fn current_unix_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

/// Derive the 32-byte x-only lowercase hex public key from a 32-byte hex private key.
pub fn derive_xonly_pubkey(privkey_hex: &str) -> Result<String> {
    let privkey_bytes =
        hex::decode(privkey_hex).map_err(|e| anyhow!("Invalid hex in nostr private key: {}", e))?;
    let signing_key = k256::schnorr::SigningKey::from_slice(privkey_bytes.as_slice())
        .map_err(|_| anyhow!("Invalid nostr private key bytes"))?;
    Ok(hex::encode(signing_key.verifying_key().to_bytes()).to_lowercase())
}

/// Evaluate the local wallet's authorization status against a note's optional P2PK lock.
pub fn evaluate_wallet_lock_authorization(
    lock: Option<&P2pkLock>,
    privkey_hex: Option<&str>,
    now_secs: u64,
) -> P2pkAuthorizationStatus {
    let wallet_xonly = privkey_hex.and_then(|k| derive_xonly_pubkey(k).ok());
    evaluate_lock_authorization(lock, wallet_xonly.as_deref(), now_secs)
}

/// Fail fast with an actionable error if the current wallet cannot currently unlock `lock`.
pub fn ensure_lock_spendable(
    lock: Option<&P2pkLock>,
    privkey_hex: Option<&str>,
    now_secs: u64,
) -> Result<P2pkAuthorizationStatus> {
    let Some(lock) = lock else {
        return Ok(P2pkAuthorizationStatus::Unlocked);
    };

    let status = evaluate_wallet_lock_authorization(Some(lock), privkey_hex, now_secs);
    match status {
        P2pkAuthorizationStatus::Unlocked
        | P2pkAuthorizationStatus::AuthorizedRecipient
        | P2pkAuthorizationStatus::AuthorizedRefund => Ok(status),
        P2pkAuthorizationStatus::MissingKey => Err(anyhow!(
            "Cannot unlock P2PK note: No Nostr private key configured. Go to Settings > Nostr to configure it."
        )),
        P2pkAuthorizationStatus::LockedUntilRefund => Err(anyhow!(
            "Cannot reclaim P2PK note yet: Refund key is only valid after Unix timestamp {}.",
            lock.locktime.unwrap_or(0)
        )),
        P2pkAuthorizationStatus::NeedsCosigners => Err(anyhow!(
            "Cannot unlock P2PK note: Note requires {} signatures (multisig threshold), which cannot be satisfied by a single wallet.",
            lock.n_sigs
        )),
        P2pkAuthorizationStatus::Unauthorized => {
            let my_pk = privkey_hex
                .and_then(|k| derive_xonly_pubkey(k).ok())
                .unwrap_or_else(|| "unknown".to_string());
            Err(anyhow!(
                "Cannot unlock P2PK note: Note is locked to public key(s) {:?}, but your wallet Nostr public key is {}.",
                lock.authorized_xonly_pubkeys(),
                my_pk
            ))
        }
    }
}

/// Return `true` if `secret` is a Cashu NUT-10/NUT-11 P2PK secret.
pub fn is_p2pk_secret(secret: &str) -> bool {
    let trimmed = secret.trim_start();
    if !trimmed.starts_with('[') {
        return secret.contains("\"P2PK\"");
    }
    if let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) {
        val.as_array()
            .and_then(|a| a.first())
            .and_then(|k| k.as_str())
            == Some("P2PK")
    } else {
        secret.contains("\"P2PK\"")
    }
}

struct PreparedSigningKey {
    signing_key: k256::schnorr::SigningKey,
    my_xonly: String,
}

impl PreparedSigningKey {
    fn from_hex(privkey_hex: &str) -> Result<Self> {
        let privkey_bytes = hex::decode(privkey_hex)
            .map_err(|e| anyhow!("Invalid hex in nostr private key: {}", e))?;
        let signing_key = k256::schnorr::SigningKey::from_slice(privkey_bytes.as_slice())
            .map_err(|_| anyhow!("Invalid nostr private key bytes"))?;
        let my_xonly = hex::encode(signing_key.verifying_key().to_bytes()).to_lowercase();
        Ok(Self {
            signing_key,
            my_xonly,
        })
    }
}

fn sign_p2pk_proof_with_prepared_key(
    proof: &mut Proof,
    prepared: &PreparedSigningKey,
    sec_val: Option<serde_json::Value>,
    now_secs: u64,
) -> Result<()> {
    let mut authorized_pks = Vec::new();
    let mut refund_pks = Vec::new();
    let mut n_sigs: usize = 1;
    let mut locktime: Option<u64> = None;

    if let Some(sec_val) = sec_val {
        if let Some(payload) = sec_val.as_array().and_then(|a| a.get(1)) {
            if let Some(data_pk) = payload.get("data").and_then(|d| d.as_str()) {
                authorized_pks.push(to_xonly_hex(data_pk));
            }
            if let Some(tags) = payload.get("tags").and_then(|t| t.as_array()) {
                for tag in tags {
                    if let Some(tag_arr) = tag.as_array() {
                        if let Some(tag_name) = tag_arr.first().and_then(|n| n.as_str()) {
                            if tag_name == "pubkeys" {
                                for pk_val in &tag_arr[1..] {
                                    if let Some(pk_str) = pk_val.as_str() {
                                        authorized_pks.push(to_xonly_hex(pk_str));
                                    }
                                }
                            } else if tag_name == "refund" {
                                for pk_val in &tag_arr[1..] {
                                    if let Some(pk_str) = pk_val.as_str() {
                                        refund_pks.push(to_xonly_hex(pk_str));
                                    }
                                }
                            } else if tag_name == "n_sigs" {
                                if let Some(n_val) = tag_arr.get(1) {
                                    if let Some(n_int) = n_val.as_u64() {
                                        n_sigs = n_int as usize;
                                    } else if let Some(n_str) = n_val.as_str() {
                                        n_sigs = n_str.parse::<usize>().unwrap_or(1);
                                    }
                                }
                            } else if tag_name == "locktime" {
                                if let Some(lt_val) = tag_arr.get(1) {
                                    if let Some(lt_int) = lt_val.as_u64() {
                                        locktime = Some(lt_int);
                                    } else if let Some(lt_str) = lt_val.as_str() {
                                        locktime = lt_str.parse::<u64>().ok();
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    let locktime_passed = locktime.is_some_and(|lt| now_secs > lt);
    let is_authorized = authorized_pks.contains(&prepared.my_xonly)
        || (locktime_passed && refund_pks.contains(&prepared.my_xonly));

    if !authorized_pks.is_empty() && !is_authorized {
        if refund_pks.contains(&prepared.my_xonly) && !locktime_passed {
            return Err(anyhow!(
                "Cannot unlock P2PK ecash yet: Refund key is only valid after Unix timestamp {}.",
                locktime.unwrap_or(0)
            ));
        }
        return Err(anyhow!(
            "Cannot unlock P2PK ecash: Token is locked to public key(s) {:?}, but your wallet Nostr public key is {}",
            authorized_pks,
            prepared.my_xonly
        ));
    }

    // Compute BIP-340 Schnorr signature on SHA-256(secret) per Cashu NUT-11.
    let msg_hash = Sha256::digest(proof.secret.as_bytes());
    let sig: k256::schnorr::Signature = prepared
        .signing_key
        .sign_prehash(&msg_hash)
        .map_err(|e| anyhow!("Failed to sign P2PK proof: {}", e))?;
    let sig_hex = hex::encode(sig.to_bytes());

    let mut signatures = Vec::new();
    if let Some(ref existing_witness) = proof.witness {
        if let Some(s) = existing_witness.as_str() {
            if let Ok(w_val) = serde_json::from_str::<serde_json::Value>(s) {
                if let Some(arr) = w_val.get("signatures").and_then(|a| a.as_array()) {
                    for item in arr {
                        if let Some(sig_str) = item.as_str() {
                            signatures.push(sig_str.to_string());
                        }
                    }
                }
            }
        } else if let Some(arr) = existing_witness
            .get("signatures")
            .and_then(|a| a.as_array())
        {
            for item in arr {
                if let Some(sig_str) = item.as_str() {
                    signatures.push(sig_str.to_string());
                }
            }
        }
    }

    if !signatures.contains(&sig_hex) {
        signatures.push(sig_hex);
    }

    let required_sigs = if locktime_passed && refund_pks.contains(&prepared.my_xonly) {
        1
    } else {
        n_sigs
    };
    if signatures.len() < required_sigs {
        return Err(anyhow!(
            "Cannot unlock ecash: Token requires {} signatures (multisig threshold), but only {} signature(s) are available. Co-signers must sign before redeeming.",
            required_sigs,
            signatures.len()
        ));
    }

    let witness_obj = serde_json::json!({ "signatures": signatures });
    proof.witness = Some(serde_json::Value::String(witness_obj.to_string()));
    Ok(())
}

/// Parse a proof's secret once, returning `Some(parsed_json)` if it is a P2PK secret
/// (or `Some(None)` if it matched the `"P2PK"` fallback marker without valid JSON).
fn parse_p2pk_secret_if_locked(secret: &str) -> Option<Option<serde_json::Value>> {
    let trimmed = secret.trim_start();
    if !trimmed.starts_with('[') {
        return secret.contains("\"P2PK\"").then_some(None);
    }
    match serde_json::from_str::<serde_json::Value>(trimmed) {
        Ok(val) => {
            let is_p2pk = val
                .as_array()
                .and_then(|a| a.first())
                .and_then(|k| k.as_str())
                == Some("P2PK");
            is_p2pk.then_some(Some(val))
        }
        Err(_) => secret.contains("\"P2PK\"").then_some(None),
    }
}

/// Attach a valid NUT-11 BIP-340 Schnorr witness to `proof` if its secret is P2PK-locked.
///
/// The resulting `proof.witness` is stored as a JSON-encoded string (`"{\"signatures\":[...]}"`),
/// matching Cashu NUT-11 wire requirements for both `/v1/swap` and `/v1/melt/bolt11`.
pub fn sign_p2pk_proof(proof: &mut Proof, privkey_hex: Option<&str>, now_secs: u64) -> Result<()> {
    let Some(parsed) = parse_p2pk_secret_if_locked(&proof.secret) else {
        return Ok(());
    };
    let privkey_hex = privkey_hex.ok_or_else(|| {
        anyhow!(
            "Cannot spend P2PK locked ecash: No Nostr private key configured. Go to Settings > Nostr to configure it."
        )
    })?;
    let prepared = PreparedSigningKey::from_hex(privkey_hex)?;
    sign_p2pk_proof_with_prepared_key(proof, &prepared, parsed, now_secs)
}

/// Sign every P2PK-locked proof in `proofs` in place, deriving the Schnorr keypair at most once.
pub fn sign_p2pk_proofs(
    proofs: &mut [Proof],
    privkey_hex: Option<&str>,
    now_secs: u64,
) -> Result<()> {
    let mut prepared: Option<PreparedSigningKey> = None;
    for proof in proofs.iter_mut() {
        let Some(parsed) = parse_p2pk_secret_if_locked(&proof.secret) else {
            continue;
        };
        let key = match prepared.as_ref() {
            Some(existing) => existing,
            None => {
                let hex = privkey_hex.ok_or_else(|| {
                    anyhow!(
                        "Cannot spend P2PK locked ecash: No Nostr private key configured. Go to Settings > Nostr to configure it."
                    )
                })?;
                prepared.insert(PreparedSigningKey::from_hex(hex)?)
            }
        };
        sign_p2pk_proof_with_prepared_key(proof, key, parsed, now_secs)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use ecash_core::p2pk::build_p2pk_secret;
    use k256::schnorr::signature::hazmat::PrehashVerifier;

    const PRIVKEY_A: &str = "1111111111111111111111111111111111111111111111111111111111111111";
    const PRIVKEY_B: &str = "2222222222222222222222222222222222222222222222222222222222222222";

    fn dummy_proof(secret: String) -> Proof {
        Proof {
            amount: 64,
            id: "0011223344556677".into(),
            secret,
            c: "02".to_string() + &"00".repeat(32),
            c_prime: None,
            b_prime: None,
            witness: None,
            dleq: None,
            derivation_index: 0,
        }
    }

    #[test]
    fn signs_and_verifies_bip340_witness_for_recipient_and_refund() {
        let pk_a = format!("02{}", derive_xonly_pubkey(PRIVKEY_A).unwrap());
        let pk_b = format!("02{}", derive_xonly_pubkey(PRIVKEY_B).unwrap());
        let lock = P2pkLock {
            pubkey: pk_a,
            extra_pubkeys: vec![],
            n_sigs: 1,
            locktime: Some(1_000),
            refund_pubkeys: vec![pk_b],
        }
        .validated()
        .unwrap();

        let secret = build_p2pk_secret("00112233445566778899aabbccddeeff", &lock);

        // Recipient can sign before locktime
        let mut p_recipient = dummy_proof(secret.clone());
        sign_p2pk_proof(&mut p_recipient, Some(PRIVKEY_A), 500).unwrap();
        let witness_str = p_recipient.witness.as_ref().unwrap().as_str().unwrap();
        let witness_json: serde_json::Value = serde_json::from_str(witness_str).unwrap();
        let sig_hex = witness_json["signatures"][0].as_str().unwrap();
        let sig_bytes = hex::decode(sig_hex).unwrap();
        let sig = k256::schnorr::Signature::try_from(sig_bytes.as_slice()).unwrap();
        let vk = k256::schnorr::SigningKey::from_slice(&hex::decode(PRIVKEY_A).unwrap())
            .unwrap()
            .verifying_key()
            .clone();
        let msg_hash = Sha256::digest(secret.as_bytes());
        assert!(vk.verify_prehash(&msg_hash, &sig).is_ok());

        // Refund key rejected before locktime, allowed after locktime
        let mut p_refund = dummy_proof(secret.clone());
        assert!(sign_p2pk_proof(&mut p_refund, Some(PRIVKEY_B), 999).is_err());
        assert!(sign_p2pk_proof(&mut p_refund, Some(PRIVKEY_B), 1_001).is_ok());
    }

    #[test]
    fn batch_signing_skips_plain_secrets_and_signs_multiple_p2pk_proofs() {
        let pk_a = format!("02{}", derive_xonly_pubkey(PRIVKEY_A).unwrap());
        let lock = P2pkLock {
            pubkey: pk_a,
            extra_pubkeys: vec![],
            n_sigs: 1,
            locktime: None,
            refund_pubkeys: vec![],
        }
        .validated()
        .unwrap();

        let s1 = build_p2pk_secret("aa".repeat(16).as_str(), &lock);
        let s2 = build_p2pk_secret("bb".repeat(16).as_str(), &lock);
        let mut proofs = vec![
            dummy_proof("ordinary-hex-secret-1".into()),
            dummy_proof(s1),
            dummy_proof("ordinary-hex-secret-2".into()),
            dummy_proof(s2),
        ];
        assert!(!is_p2pk_secret(&proofs[0].secret));
        assert!(is_p2pk_secret(&proofs[1].secret));

        sign_p2pk_proofs(&mut proofs, Some(PRIVKEY_A), 500).unwrap();
        assert!(proofs[0].witness.is_none());
        assert!(proofs[1].witness.is_some());
        assert!(proofs[2].witness.is_none());
        assert!(proofs[3].witness.is_some());
    }
}
