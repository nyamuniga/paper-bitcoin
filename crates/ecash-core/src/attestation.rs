//! Optional offline-verifiable Nostr (BIP-340 Schnorr) issuer attestation for physical notes.
//!
//! Signs a domain-separated SHA-256 digest of the note's `validation_hash` so recipients
//! verifying offline can confirm *who* printed and sealed the note without network access.

use k256::schnorr::{Signature, SigningKey, VerifyingKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

const ATTESTATION_DOMAIN_PREFIX: &[u8] = b"bitnotes:issuer:v1:";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IssuerAttestation {
    /// 32-byte x-only secp256k1 public key (lowercase hex, 64 chars — Nostr pubkey).
    pub issuer_pubkey: String,
    /// 64-byte BIP-340 Schnorr signature (lowercase hex, 128 chars).
    pub signature: String,
}

/// Compute the 32-byte domain-separated digest signed by the issuer's Nostr key.
pub fn attestation_digest(validation_hash: &str) -> Result<[u8; 32], String> {
    let hash_bytes = hex::decode(validation_hash.trim())
        .map_err(|_| "validation_hash is not valid hex".to_string())?;
    if hash_bytes.len() != 32 {
        return Err("validation_hash must be 32 bytes".to_string());
    }
    let mut hasher = Sha256::new();
    hasher.update(ATTESTATION_DOMAIN_PREFIX);
    hasher.update(&hash_bytes);
    let out = hasher.finalize();
    let mut digest = [0u8; 32];
    digest.copy_from_slice(&out);
    Ok(digest)
}

/// Sign `validation_hash` with a 32-byte hex Nostr private key.
pub fn sign_note_attestation(
    validation_hash: &str,
    privkey_hex: &str,
) -> Result<IssuerAttestation, String> {
    let digest = attestation_digest(validation_hash)?;
    let priv_bytes = hex::decode(privkey_hex.trim())
        .map_err(|_| "Nostr private key is not valid hex".to_string())?;
    let signing_key = SigningKey::from_slice(&priv_bytes)
        .map_err(|_| "Invalid Nostr private key bytes".to_string())?;

    let sig = signing_key
        .sign_raw(&digest, &[0u8; 32])
        .map_err(|_| "Failed to compute BIP-340 issuer signature".to_string())?;

    Ok(IssuerAttestation {
        issuer_pubkey: hex::encode(signing_key.verifying_key().to_bytes()).to_lowercase(),
        signature: hex::encode(sig.to_bytes()).to_lowercase(),
    })
}

/// Verify an `IssuerAttestation` completely offline against `validation_hash`.
pub fn verify_note_attestation(validation_hash: &str, attestation: &IssuerAttestation) -> bool {
    let Ok(digest) = attestation_digest(validation_hash) else {
        return false;
    };
    let Ok(pk_bytes) = hex::decode(attestation.issuer_pubkey.trim()) else {
        return false;
    };
    let Ok(vk) = VerifyingKey::from_slice(&pk_bytes) else {
        return false;
    };
    let Ok(sig_bytes) = hex::decode(attestation.signature.trim()) else {
        return false;
    };
    let Ok(sig) = Signature::try_from(sig_bytes.as_slice()) else {
        return false;
    };
    vk.verify_raw(&digest, &sig).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    const TEST_PRIVKEY: &str = "1111111111111111111111111111111111111111111111111111111111111111";
    const TEST_HASH: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const OTHER_HASH: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    #[test]
    fn signs_and_verifies_valid_issuer_attestation_offline() {
        let att = sign_note_attestation(TEST_HASH, TEST_PRIVKEY).expect("sign");
        assert_eq!(att.issuer_pubkey.len(), 64);
        assert_eq!(att.signature.len(), 128);
        assert!(verify_note_attestation(TEST_HASH, &att));
    }

    #[test]
    fn rejects_tampered_hash_or_signature() {
        let att = sign_note_attestation(TEST_HASH, TEST_PRIVKEY).expect("sign");
        assert!(!verify_note_attestation(OTHER_HASH, &att));

        let mut bad_sig = att.clone();
        bad_sig.signature = "00".repeat(64);
        assert!(!verify_note_attestation(TEST_HASH, &bad_sig));
    }
}
