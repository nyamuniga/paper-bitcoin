//! Deterministic token-secret derivation.
//!
//! Each token's secret is derived from a 32-byte master seed + index via
//! HMAC-SHA256, allowing full wallet recovery from a single backup.
//!
//! # Production upgrade path
//! Replace the flat HMAC derivation with BIP-32/BIP-44 extended key
//! derivation for hardware-wallet compatibility.

use hmac::{Hmac, Mac};
use sha2::Sha256;

type HmacSha256 = Hmac<Sha256>;

pub struct TokenDerivation {
    seed: [u8; 32],
    pub index: u64,
}

impl TokenDerivation {
    // ─── Constructors ──────────────────────────────────────────────────────

    pub fn from_seed(seed: [u8; 32]) -> Self {
        Self { seed, index: 0 }
    }

    /// Parse a hex-encoded 32-byte seed (64 hex chars).
    pub fn from_hex(seed_hex: &str) -> std::result::Result<Self, hex::FromHexError> {
        let bytes = hex::decode(seed_hex)?;
        if bytes.len() != 32 {
            return Err(hex::FromHexError::InvalidStringLength);
        }
        let mut seed = [0u8; 32];
        seed.copy_from_slice(&bytes);
        Ok(Self { seed, index: 0 })
    }

    /// Generate a fresh random seed. Returns `(derivation, seed_hex)`.
    pub fn generate() -> (Self, String) {
        use rand::RngCore;
        let mut seed = [0u8; 32];
        rand::rngs::OsRng.fill_bytes(&mut seed);
        let hex = hex::encode(seed);
        (Self { seed, index: 0 }, hex)
    }

    // ─── Derivation ────────────────────────────────────────────────────────

    /// Derive and advance: returns the secret for the current index,
    /// then increments the index.
    pub fn next_secret(&mut self) -> String {
        let s = self.secret_at(self.index);
        self.index += 1;
        s
    }

    /// Derive a token secret at a fixed index without changing state.
    ///
    /// `secret = hex(HMAC-SHA256(seed, "physical-ecash-v1-" || index_le64))`
    pub fn secret_at(&self, index: u64) -> String {
        let mut mac =
            HmacSha256::new_from_slice(&self.seed).expect("HMAC accepts any key size");
        mac.update(b"physical-ecash-v1-");
        mac.update(&index.to_le_bytes());
        hex::encode(mac.finalize().into_bytes())
    }

    /// Derive a 32-byte blinding factor seed at a fixed index without changing state.
    ///
    /// `r_bytes = HMAC-SHA256(seed, "physical-ecash-r-v1-" || index_le64)`
    /// This keeps the blinding factor `r` independent of `secret` so the mint
    /// cannot recompute `r` or `B'` when `secret` is revealed upon spending.
    pub fn blinding_factor_at(&self, index: u64) -> [u8; 32] {
        let mut mac =
            HmacSha256::new_from_slice(&self.seed).expect("HMAC accepts any key size");
        mac.update(b"physical-ecash-r-v1-");
        mac.update(&index.to_le_bytes());
        mac.finalize().into_bytes().into()
    }

    /// Derive both secret and blinding factor at `self.index`, advance `self.index`,
    /// and return a `BlindingSession`.
    pub fn next_session(&mut self) -> crate::dhke::BlindingSession {
        let idx = self.index;
        self.index += 1;
        self.session_at(idx)
    }

    /// Derive a 16-byte deterministic nonce (32 hex chars) for NUT-11 P2PK secrets at `index`,
    /// replacing random nonces so P2PK outputs remain recoverable via NUT-09 `/v1/restore`.
    pub fn p2pk_nonce_at(&self, index: u64) -> String {
        let mut mac =
            HmacSha256::new_from_slice(&self.seed).expect("HMAC accepts any key size");
        mac.update(b"p2pk-nonce-v1-");
        mac.update(&index.to_le_bytes());
        let bytes = mac.finalize().into_bytes();
        hex::encode(&bytes[..16])
    }

    /// Derive a 32-byte deterministic seed for a physical printable note from the
    /// wallet seed and a monotonic `note_counter`, so 24-word mnemonic recovery
    /// can also reconstruct issued printable notes.
    pub fn derive_note_seed_hex(&self, note_counter: u64) -> String {
        let mut mac =
            HmacSha256::new_from_slice(&self.seed).expect("HMAC accepts any key size");
        mac.update(b"physical-note-seed-v1-");
        mac.update(&note_counter.to_le_bytes());
        hex::encode(mac.finalize().into_bytes())
    }

    /// Derive a dedicated secp256k1 private key (32 bytes, hex-encoded) for
    /// signing and NIP-44 self-encrypting wallet metadata backups on Nostr relays.
    ///
    /// Domain-separated from Cashu token secrets and from the user's NIP-06
    /// public identity so backup events are unlinkable to the wallet's public npub.
    pub fn derive_nostr_backup_privkey_hex(&self) -> String {
        for counter in 0u32.. {
            let mut mac =
                HmacSha256::new_from_slice(&self.seed).expect("HMAC accepts any key size");
            mac.update(b"bitnotes-nostr-backup-v1-");
            mac.update(&counter.to_le_bytes());
            let bytes: [u8; 32] = mac.finalize().into_bytes().into();
            if k256::SecretKey::from_slice(&bytes).is_ok() {
                return hex::encode(bytes);
            }
        }
        unreachable!("secp256k1 scalar rejection loop cannot exhaust u32")
    }

    /// Derive a `BlindingSession` at a fixed index using the seed-derived blinding factor.
    pub fn session_at(&self, index: u64) -> crate::dhke::BlindingSession {
        let secret = self.secret_at(index);
        let r_bytes = self.blinding_factor_at(index);
        crate::dhke::BlindingSession::with_blinding_factor(&secret, &r_bytes)
    }

    /// Derive a NUT-11 P2PK `BlindingSession` at a fixed index using the deterministic
    /// P2PK nonce and seed-derived blinding factor.
    pub fn p2pk_session_at(
        &self,
        index: u64,
        lock: &crate::p2pk::P2pkLock,
    ) -> crate::dhke::BlindingSession {
        let nonce_hex = self.p2pk_nonce_at(index);
        let secret = crate::p2pk::build_p2pk_secret(&nonce_hex, lock);
        let r_bytes = self.blinding_factor_at(index);
        crate::dhke::BlindingSession::with_blinding_factor(&secret, &r_bytes)
    }

    /// Derive a NUT-11 P2PK `BlindingSession` at `self.index` and advance `self.index`.
    pub fn next_p2pk_session(
        &mut self,
        lock: &crate::p2pk::P2pkLock,
    ) -> crate::dhke::BlindingSession {
        let idx = self.index;
        self.index += 1;
        self.p2pk_session_at(idx, lock)
    }

    /// Legacy `BlindingSession` derivation where `r` was derived directly from `secret`.
    /// Retained strictly as a fallback for recovering or verifying pre-v0.1.13 notes/proofs.
    pub fn session_at_legacy(&self, index: u64) -> crate::dhke::BlindingSession {
        let secret = self.secret_at(index);
        crate::dhke::BlindingSession::new_legacy(&secret)
    }
}

/// Validate that `hex_key` is a 32-byte hex-encoded secp256k1 private key.
pub fn validate_secp256k1_privkey_hex(hex_key: &str) -> bool {
    hex::decode(hex_key)
        .ok()
        .filter(|b| b.len() == 32)
        .and_then(|b| k256::SecretKey::from_slice(&b).ok())
        .is_some()
}

// ─── Tests ────────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn derivation_is_deterministic() {
        let d = TokenDerivation::from_seed([7u8; 32]);
        assert_eq!(d.secret_at(0), d.secret_at(0));
        assert_ne!(d.secret_at(0), d.secret_at(1));
    }

    #[test]
    fn next_secret_advances_index() {
        let mut d = TokenDerivation::from_seed([1u8; 32]);
        let s0 = d.next_secret();
        let s1 = d.next_secret();
        assert_ne!(s0, s1);
        assert_eq!(d.index, 2);
    }

    #[test]
    fn hex_roundtrip() {
        let (d, hex) = TokenDerivation::generate();
        let d2 = TokenDerivation::from_hex(&hex).unwrap();
        assert_eq!(d.secret_at(42), d2.secret_at(42));
        assert_eq!(d.p2pk_nonce_at(42), d2.p2pk_nonce_at(42));
        assert_ne!(d.p2pk_nonce_at(42), d2.p2pk_nonce_at(43));
        assert_eq!(d.p2pk_nonce_at(42).len(), 32);
    }

    #[test]
    fn nostr_backup_key_is_deterministic_valid_and_domain_separated() {
        let d1 = TokenDerivation::from_seed([9u8; 32]);
        let d2 = TokenDerivation::from_seed([9u8; 32]);
        let other = TokenDerivation::from_seed([10u8; 32]);

        let k1 = d1.derive_nostr_backup_privkey_hex();
        let k2 = d2.derive_nostr_backup_privkey_hex();
        let k_other = other.derive_nostr_backup_privkey_hex();

        assert_eq!(k1, k2);
        assert_ne!(k1, k_other);
        assert_eq!(k1.len(), 64);
        assert_ne!(k1, d1.secret_at(0));
        assert!(validate_secp256k1_privkey_hex(&k1));
        assert!(!validate_secp256k1_privkey_hex(&"00".repeat(32)));
        assert!(!validate_secp256k1_privkey_hex("not-hex"));
    }
}
