//! Cashu NUT-10 / NUT-11 Pay-to-Public-Key (P2PK) primitives for physical notes.

use serde::{Deserialize, Serialize};

use crate::dhke::point_from_hex;
use crate::error::{Error, Result};

fn default_n_sigs() -> u8 {
    1
}

/// Note-level NUT-11 P2PK spending condition stored once in `PublicNoteData`
/// and combined with each proof's deterministic nonce during reconstruction.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct P2pkLock {
    /// Primary 33-byte compressed secp256k1 public key (66 lowercase hex chars, `02`/`03` prefix).
    pub pubkey: String,
    /// Optional additional authorized compressed public keys (for M-of-N multisig).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub extra_pubkeys: Vec<String>,
    /// Required signature count (defaults to 1).
    #[serde(default = "default_n_sigs")]
    pub n_sigs: u8,
    /// Optional Unix timestamp (seconds) after which `refund_pubkeys` may spend.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub locktime: Option<u64>,
    /// Optional 33-byte compressed refund public keys (valid after `locktime`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub refund_pubkeys: Vec<String>,
}

/// Authorization status of a local wallet's Nostr public key against a note's P2PK lock.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum P2pkAuthorizationStatus {
    Unlocked,
    AuthorizedRecipient,
    AuthorizedRefund,
    LockedUntilRefund,
    Unauthorized,
    MissingKey,
    NeedsCosigners,
}

impl P2pkLock {
    /// Construct a validated single-recipient P2PK lock without locktime/refund.
    pub fn single(pubkey: &str) -> Result<Self> {
        Self {
            pubkey: pubkey.to_string(),
            extra_pubkeys: Vec::new(),
            n_sigs: 1,
            locktime: None,
            refund_pubkeys: Vec::new(),
        }
        .validated()
    }

    /// Normalize all public keys to 33-byte compressed lowercase hex and validate invariants.
    pub fn validated(self) -> Result<Self> {
        let pubkey = normalize_compressed_pubkey(&self.pubkey)?;

        let mut extra_pubkeys = Vec::with_capacity(self.extra_pubkeys.len());
        for raw in &self.extra_pubkeys {
            let pk = normalize_compressed_pubkey(raw)?;
            if pk != pubkey && !extra_pubkeys.contains(&pk) {
                extra_pubkeys.push(pk);
            }
        }
        if extra_pubkeys.len() > 15 {
            return Err(Error::Key("At most 15 additional P2PK pubkeys are supported".into()));
        }

        let total_signers = 1 + extra_pubkeys.len();
        let n_sigs = if self.n_sigs == 0 { 1 } else { self.n_sigs };
        if usize::from(n_sigs) > total_signers {
            return Err(Error::Key(format!(
                "P2PK n_sigs ({}) exceeds total authorized pubkeys ({})",
                n_sigs, total_signers
            )));
        }

        let mut refund_pubkeys = Vec::with_capacity(self.refund_pubkeys.len());
        for raw in &self.refund_pubkeys {
            let pk = normalize_compressed_pubkey(raw)?;
            if !refund_pubkeys.contains(&pk) {
                refund_pubkeys.push(pk);
            }
        }
        if refund_pubkeys.len() > 15 {
            return Err(Error::Key("At most 15 P2PK refund pubkeys are supported".into()));
        }

        match (self.locktime, refund_pubkeys.is_empty()) {
            (Some(0), _) => {
                return Err(Error::Key("P2PK locktime must be a positive Unix timestamp".into()));
            }
            (Some(_), true) => {
                return Err(Error::Key(
                    "P2PK locktime requires at least one refund pubkey to prevent unlocked expiry".into(),
                ));
            }
            (None, false) => {
                return Err(Error::Key(
                    "P2PK refund pubkey requires a locktime timestamp".into(),
                ));
            }
            _ => {}
        }

        Ok(Self {
            pubkey,
            extra_pubkeys,
            n_sigs,
            locktime: self.locktime,
            refund_pubkeys,
        })
    }

    /// All authorized recipient public keys in 32-byte x-only lowercase hex.
    pub fn authorized_xonly_pubkeys(&self) -> Vec<String> {
        let mut pks = Vec::with_capacity(1 + self.extra_pubkeys.len());
        pks.push(to_xonly_hex(&self.pubkey));
        for pk in &self.extra_pubkeys {
            pks.push(to_xonly_hex(pk));
        }
        pks
    }

    /// All refund public keys in 32-byte x-only lowercase hex.
    pub fn refund_xonly_pubkeys(&self) -> Vec<String> {
        self.refund_pubkeys.iter().map(|pk| to_xonly_hex(pk)).collect()
    }

    /// Whether this lock uses multisig (`n_sigs > 1` or multiple recipient pubkeys).
    pub fn is_multisig(&self) -> bool {
        self.n_sigs > 1 || !self.extra_pubkeys.is_empty()
    }
}

/// Strip compressed `02`/`03` prefix (if 66 hex chars) and lowercase to 32-byte x-only hex.
pub fn to_xonly_hex(pubkey: &str) -> String {
    let s = pubkey.trim().to_lowercase();
    if s.len() == 66 && (s.starts_with("02") || s.starts_with("03")) {
        s[2..].to_string()
    } else {
        s
    }
}

/// Normalize an `npub1...`, 64-char x-only hex, or 66-char compressed hex string into
/// a verified 33-byte compressed secp256k1 public key (66 lowercase hex chars).
pub fn normalize_compressed_pubkey(input: &str) -> Result<String> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err(Error::Key("P2PK public key cannot be empty".into()));
    }

    let raw_hex = if trimmed.to_ascii_lowercase().starts_with("npub1") {
        decode_npub_hex(trimmed)?
    } else {
        trimmed.to_lowercase()
    };

    let compressed = match raw_hex.len() {
        64 => format!("02{}", raw_hex),
        66 if raw_hex.starts_with("02") || raw_hex.starts_with("03") => raw_hex,
        _ => {
            return Err(Error::Key(
                "Invalid P2PK public key: expected npub1..., 64-char hex, or 66-char compressed hex".into(),
            ));
        }
    };

    point_from_hex(&compressed).map_err(|_| {
        Error::Key("Invalid P2PK public key: not a valid secp256k1 point".into())
    })?;

    Ok(compressed)
}

/// Build the canonical Cashu NUT-10 / NUT-11 P2PK JSON secret string.
///
/// Key ordering in the inner object (`data`, `nonce`, `tags`) is fixed and deterministic
/// so reconstructing a physical note from `(master_seed_hex, derivation_index, P2pkLock)`
/// reproduces the exact byte string hashed via `hash_to_curve`.
pub fn build_p2pk_secret(nonce_hex: &str, lock: &P2pkLock) -> String {
    let mut tags: Vec<serde_json::Value> = Vec::new();

    if !lock.extra_pubkeys.is_empty() {
        let mut tag = Vec::with_capacity(1 + lock.extra_pubkeys.len());
        tag.push(serde_json::Value::String("pubkeys".to_string()));
        for pk in &lock.extra_pubkeys {
            tag.push(serde_json::Value::String(pk.clone()));
        }
        tags.push(serde_json::Value::Array(tag));
    }

    if lock.n_sigs > 1 {
        tags.push(serde_json::json!(["n_sigs", lock.n_sigs.to_string()]));
    }

    if let Some(lt) = lock.locktime {
        tags.push(serde_json::json!(["locktime", lt.to_string()]));
    }

    if !lock.refund_pubkeys.is_empty() {
        let mut tag = Vec::with_capacity(1 + lock.refund_pubkeys.len());
        tag.push(serde_json::Value::String("refund".to_string()));
        for pk in &lock.refund_pubkeys {
            tag.push(serde_json::Value::String(pk.clone()));
        }
        tags.push(serde_json::Value::Array(tag));
    }

    serde_json::json!([
        "P2PK",
        {
            "data": lock.pubkey,
            "nonce": nonce_hex,
            "tags": tags
        }
    ])
    .to_string()
}

/// Evaluate whether `wallet_xonly_pubkey` can currently unlock `lock` at `now_secs`.
pub fn evaluate_lock_authorization(
    lock: Option<&P2pkLock>,
    wallet_xonly_pubkey: Option<&str>,
    now_secs: u64,
) -> P2pkAuthorizationStatus {
    let Some(lock) = lock else {
        return P2pkAuthorizationStatus::Unlocked;
    };

    let Some(wallet_pk) = wallet_xonly_pubkey.map(to_xonly_hex).filter(|s| !s.is_empty()) else {
        return P2pkAuthorizationStatus::MissingKey;
    };

    let is_recipient = lock.authorized_xonly_pubkeys().iter().any(|pk| pk == &wallet_pk);
    let is_refund = lock.refund_xonly_pubkeys().iter().any(|pk| pk == &wallet_pk);
    let locktime_passed = lock.locktime.is_some_and(|lt| now_secs > lt);

    if is_recipient {
        if lock.n_sigs > 1 {
            if is_refund && locktime_passed {
                return P2pkAuthorizationStatus::AuthorizedRefund;
            }
            return P2pkAuthorizationStatus::NeedsCosigners;
        }
        return P2pkAuthorizationStatus::AuthorizedRecipient;
    }

    if is_refund {
        if locktime_passed {
            return P2pkAuthorizationStatus::AuthorizedRefund;
        }
        return P2pkAuthorizationStatus::LockedUntilRefund;
    }

    P2pkAuthorizationStatus::Unauthorized
}

// ─── Minimal BIP-173 Bech32 decoder for `npub1...` ───────────────────────────

const BECH32_CHARSET: &[u8; 32] = b"qpzry9x8gf2tvdw0s3jn54khce6mua7l";

fn bech32_polymod(values: &[u8]) -> u32 {
    const GEN: [u32; 5] = [0x3b6a_57b2, 0x2650_8e6d, 0x1ea1_19fa, 0x3d42_33dd, 0x2a14_62b3];
    let mut chk: u32 = 1;
    for &v in values {
        let top = chk >> 25;
        chk = ((chk & 0x01ff_ffff) << 5) ^ u32::from(v);
        for (i, &g) in GEN.iter().enumerate() {
            if (top >> i) & 1 != 0 {
                chk ^= g;
            }
        }
    }
    chk
}

fn bech32_hrp_expand(hrp: &str) -> Vec<u8> {
    let mut ret = Vec::with_capacity(hrp.len() * 2 + 1);
    for b in hrp.bytes() {
        ret.push(b >> 5);
    }
    ret.push(0);
    for b in hrp.bytes() {
        ret.push(b & 31);
    }
    ret
}

/// Decode a Nostr `npub1...` bech32 string into a 64-character lowercase hex x-only pubkey.
pub fn decode_npub_hex(npub: &str) -> Result<String> {
    let trimmed = npub.trim();
    let has_lower = trimmed.chars().any(|c| c.is_ascii_lowercase());
    let has_upper = trimmed.chars().any(|c| c.is_ascii_uppercase());
    if has_lower && has_upper {
        return Err(Error::Key("Invalid npub: mixed case".into()));
    }
    let lower = trimmed.to_ascii_lowercase();
    let sep = lower
        .rfind('1')
        .ok_or_else(|| Error::Key("Invalid npub: missing separator".into()))?;
    let hrp = &lower[..sep];
    if hrp != "npub" {
        return Err(Error::Key(format!("Invalid npub HRP '{}': expected 'npub'", hrp)));
    }
    let data_part = &lower[sep + 1..];
    if data_part.len() < 6 {
        return Err(Error::Key("Invalid npub: payload too short".into()));
    }

    let mut data = Vec::with_capacity(data_part.len());
    for ch in data_part.bytes() {
        let idx = BECH32_CHARSET
            .iter()
            .position(|&c| c == ch)
            .ok_or_else(|| Error::Key("Invalid npub: non-bech32 character".into()))?;
        data.push(idx as u8);
    }

    let mut checksum_input = bech32_hrp_expand(hrp);
    checksum_input.extend_from_slice(&data);
    if bech32_polymod(&checksum_input) != 1 {
        return Err(Error::Key("Invalid npub: checksum mismatch".into()));
    }

    let payload_5bit = &data[..data.len() - 6];
    let mut acc: u32 = 0;
    let mut bits: u32 = 0;
    let mut bytes = Vec::with_capacity(32);
    for &val in payload_5bit {
        acc = (acc << 5) | u32::from(val);
        bits += 5;
        while bits >= 8 {
            bits -= 8;
            bytes.push(((acc >> bits) & 0xff) as u8);
        }
    }
    if bits >= 5 || ((acc << (8 - bits)) & 0xff) != 0 {
        return Err(Error::Key("Invalid npub: invalid bit padding".into()));
    }
    if bytes.len() != 32 {
        return Err(Error::Key(format!(
            "Invalid npub: expected 32-byte key, got {}",
            bytes.len()
        )));
    }

    Ok(hex::encode(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    // NIP-19 official test vector:
    // npub10elfcs4fr0l0r8af98jlmgdh9c8tcxjvz9qkw038js35mp4dma8qzvjptg
    // -> 7e7e9c42a91bfef19fa929e5fda1b72e0ebc1a4c1141673e2794234d86addf4e
    const TEST_NPUB: &str = "npub10elfcs4fr0l0r8af98jlmgdh9c8tcxjvz9qkw038js35mp4dma8qzvjptg";
    const TEST_XONLY: &str = "7e7e9c42a91bfef19fa929e5fda1b72e0ebc1a4c1141673e2794234d86addf4e";
    const TEST_COMPRESSED: &str = "027e7e9c42a91bfef19fa929e5fda1b72e0ebc1a4c1141673e2794234d86addf4e";
    const GENERATOR_COMPRESSED: &str = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";

    #[test]
    fn decodes_nip19_npub_vector() {
        assert_eq!(decode_npub_hex(TEST_NPUB).unwrap(), TEST_XONLY);
        assert_eq!(normalize_compressed_pubkey(TEST_NPUB).unwrap(), TEST_COMPRESSED);
        assert_eq!(normalize_compressed_pubkey(TEST_XONLY).unwrap(), TEST_COMPRESSED);
        assert_eq!(normalize_compressed_pubkey(TEST_COMPRESSED).unwrap(), TEST_COMPRESSED);
    }

    #[test]
    fn rejects_corrupt_npub_or_invalid_point() {
        let bad_checksum = "npub10elfcs4fr0l0r8af98jlmgdh9c8tcxjvz9qkw038js35mp4dma8qzvjptq";
        assert!(decode_npub_hex(bad_checksum).is_err());
        assert!(normalize_compressed_pubkey("04".repeat(33).as_str()).is_err());
        assert!(normalize_compressed_pubkey("not-a-key").is_err());
    }

    #[test]
    fn builds_canonical_nut11_secrets() {
        let single = P2pkLock::single(TEST_NPUB).unwrap();
        let secret = build_p2pk_secret("00112233445566778899aabbccddeeff", &single);
        assert_eq!(
            secret,
            format!(
                r#"["P2PK",{{"data":"{}","nonce":"00112233445566778899aabbccddeeff","tags":[]}}]"#,
                TEST_COMPRESSED
            )
        );

        let with_refund = P2pkLock {
            pubkey: TEST_COMPRESSED.into(),
            extra_pubkeys: vec![],
            n_sigs: 1,
            locktime: Some(1_800_000_000),
            refund_pubkeys: vec![GENERATOR_COMPRESSED.into()],
        }
        .validated()
        .unwrap();
        let secret_refund = build_p2pk_secret("abcd", &with_refund);
        assert_eq!(
            secret_refund,
            format!(
                r#"["P2PK",{{"data":"{}","nonce":"abcd","tags":[["locktime","1800000000"],["refund","{}"]]}}]"#,
                TEST_COMPRESSED, GENERATOR_COMPRESSED
            )
        );
    }

    #[test]
    fn validates_locktime_and_refund_pairing() {
        assert!(P2pkLock {
            pubkey: TEST_COMPRESSED.into(),
            extra_pubkeys: vec![],
            n_sigs: 1,
            locktime: Some(1_800_000_000),
            refund_pubkeys: vec![],
        }
        .validated()
        .is_err());

        assert!(P2pkLock {
            pubkey: TEST_COMPRESSED.into(),
            extra_pubkeys: vec![],
            n_sigs: 1,
            locktime: None,
            refund_pubkeys: vec![GENERATOR_COMPRESSED.into()],
        }
        .validated()
        .is_err());
    }

    #[test]
    fn evaluates_authorization_states() {
        let lock = P2pkLock {
            pubkey: TEST_COMPRESSED.into(),
            extra_pubkeys: vec![],
            n_sigs: 1,
            locktime: Some(1000),
            refund_pubkeys: vec![GENERATOR_COMPRESSED.into()],
        }
        .validated()
        .unwrap();
        let refund_xonly = to_xonly_hex(GENERATOR_COMPRESSED);

        assert_eq!(
            evaluate_lock_authorization(None, None, 500),
            P2pkAuthorizationStatus::Unlocked
        );
        assert_eq!(
            evaluate_lock_authorization(Some(&lock), None, 500),
            P2pkAuthorizationStatus::MissingKey
        );
        assert_eq!(
            evaluate_lock_authorization(Some(&lock), Some(TEST_XONLY), 500),
            P2pkAuthorizationStatus::AuthorizedRecipient
        );
        assert_eq!(
            evaluate_lock_authorization(Some(&lock), Some(&refund_xonly), 999),
            P2pkAuthorizationStatus::LockedUntilRefund
        );
        assert_eq!(
            evaluate_lock_authorization(Some(&lock), Some(&refund_xonly), 1001),
            P2pkAuthorizationStatus::AuthorizedRefund
        );
        assert_eq!(
            evaluate_lock_authorization(Some(&lock), Some(&"11".repeat(32)), 1001),
            P2pkAuthorizationStatus::Unauthorized
        );
    }
}
