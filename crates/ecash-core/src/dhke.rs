//! Cashu NUT-00 Blind Diffie-Hellman Key Exchange (DHKE).
//!
//! Reference: <https://github.com/cashubtc/nuts/blob/main/00.md>
//!
//! Protocol summary
//! ────────────────
//!   Y  = hash_to_curve(secret)          // deterministic point from secret
//!   r  = random scalar (blinding factor)
//!   B' = Y + r·G                        // blinded message (wallet → mint)
//!   C' = k·B'                           // blind signature (mint → wallet)
//!   C  = C' − r·K   where K = k·G      // unblind (wallet-side)
//!   Verify: C == k·Y                    // mint checks this on redemption

use k256::{
    AffinePoint, Sec1Point, ProjectivePoint, SecretKey,
    elliptic_curve::{group::GroupEncoding, sec1::FromSec1Point, Generate},
};
use sha2::{Digest, Sha256};

use crate::error::{Error, Result};
use crate::types::{Proof, Dleq};

// ─── Domain separator (NUT-00) ────────────────────────────────────────────────

const H2C_DOMAIN: &[u8] = b"Secp256k1_HashToCurve_Cashu_";

// ─── hash_to_curve ───────────────────────────────────────────────────────────

/// Hash an arbitrary byte string to a secp256k1 point (NUT-00 spec).
///
/// ```text
/// pre_hash = SHA256(H2C_DOMAIN || message)
/// loop counter = 0, 1, 2, …:
///     x_bytes = SHA256(pre_hash || counter_le32)
///     try to parse (0x02 || x_bytes) as a compressed secp256k1 point
///     if valid → return the point
/// ```
pub fn hash_to_curve(message: &[u8]) -> ProjectivePoint {
    let pre: [u8; 32] = {
        let mut h = Sha256::new();
        h.update(H2C_DOMAIN);
        h.update(message);
        h.finalize().into()
    };

    for counter in 0u32.. {
        let x: [u8; 32] = {
            let mut h = Sha256::new();
            h.update(&pre);
            h.update(&counter.to_le_bytes());
            h.finalize().into()
        };

        let mut buf = [0u8; 33];
        buf[0] = 0x02; // even-y compressed prefix
        buf[1..].copy_from_slice(&x);

        if let Ok(ep) = Sec1Point::from_bytes(&buf) {
            let aff = AffinePoint::from_sec1_point(&ep);
            if bool::from(aff.is_some()) {
                return ProjectivePoint::from(aff.unwrap());
            }
        }
    }
    unreachable!("hash_to_curve: ran out of counter space")
}

// ─── Point encoding helpers ───────────────────────────────────────────────────

/// Encode a `ProjectivePoint` as a 66-char compressed hex string.
pub fn point_to_hex(p: &ProjectivePoint) -> String {
    hex::encode(&p.to_bytes()[..])
}

/// Decode a `ProjectivePoint` from a compressed hex string.
pub fn point_from_hex(s: &str) -> Result<ProjectivePoint> {
    let bytes = hex::decode(s)?;
    let ep = Sec1Point::from_bytes(&bytes).map_err(|_| Error::InvalidPoint)?;
    let aff = AffinePoint::from_sec1_point(&ep);
    if bool::from(aff.is_some()) {
        Ok(ProjectivePoint::from(aff.unwrap()))
    } else {
        Err(Error::InvalidPoint)
    }
}

// ─── Mint keypair ────────────────────────────────────────────────────────────

/// The mint's keypair: private scalar `k`, public point `K = k·G`.
pub struct MintKeypair {
    inner: SecretKey,
}

impl MintKeypair {
    /// Generate a fresh random keypair.
    pub fn generate() -> Self {
        Self {
            inner: SecretKey::generate(),
        }
    }

    /// Reconstruct from 32 raw secret bytes.
    pub fn from_secret_bytes(bytes: [u8; 32]) -> Result<Self> {
        SecretKey::from_bytes(&bytes.into())
            .map(|inner| Self { inner })
            .map_err(|e| Error::Key(e.to_string()))
    }

    /// Export 32 secret bytes (for deterministic re-derivation).
    pub fn secret_bytes(&self) -> [u8; 32] {
        self.inner.to_bytes().into()
    }

    /// Public key `K = k·G` as a `ProjectivePoint`.
    pub fn public_point(&self) -> ProjectivePoint {
        ProjectivePoint::from(self.inner.public_key().as_affine())
    }

    /// Public key as a 66-char compressed hex string.
    pub fn public_key_hex(&self) -> String {
        point_to_hex(&self.public_point())
    }

    /// Cashu NUT-02 keyset ID: `"00"` + first 14 hex chars of SHA-256(pubkey).
    pub fn keyset_id(&self) -> String {
        let bytes = self.public_point().to_bytes();
        let hash = Sha256::digest(&bytes[..]);
        format!("00{}", hex::encode(&hash[..7]))
    }

    /// Blind-sign a blinded point: `C' = k · B'`.
    pub fn blind_sign(&self, b_prime: &ProjectivePoint) -> ProjectivePoint {
        let k = *self.inner.to_nonzero_scalar();
        *b_prime * k
    }

    /// Server-side proof verification: `C == k · hash_to_curve(secret)`.
    pub fn verify_proof(&self, proof: &Proof) -> bool {
        let y = hash_to_curve(proof.secret.as_bytes());
        let k = *self.inner.to_nonzero_scalar();
        let expected = y * k;
        if let Ok(c) = point_from_hex(&proof.c) {
            if c != expected {
                tracing::warn!("verify_proof failed: signature mismatch");
                false
            } else {
                true
            }
        } else {
            false
        }
    }

    /// Blind-sign and attach a NUT-12 DLEQ proof.
    pub fn blind_sign_with_dleq(&self, b_prime: &ProjectivePoint) -> (ProjectivePoint, Dleq) {
        let c_prime = self.blind_sign(b_prime);
        
        let r = k256::Scalar::generate();
        let r1 = ProjectivePoint::GENERATOR * r;
        let r2 = *b_prime * r;
        
        let a = self.public_point();
        let e = hash_e(&r1, &r2, &a, &c_prime);
        let k = *self.inner.to_nonzero_scalar();
        let s = r + e * k;
        
        (c_prime, Dleq {
            e: hex::encode(e.to_bytes()),
            s: hex::encode(s.to_bytes()),
        })
    }
}

// ─── NUT-12 DLEQ Helpers ─────────────────────────────────────────────────────

/// Hash elements to a scalar for the DLEQ challenge `e`.
/// `hash_e = SHA256(R1 || R2 || A || C_)`
pub fn hash_e(
    r1: &ProjectivePoint,
    r2: &ProjectivePoint,
    a: &ProjectivePoint,
    c_prime: &ProjectivePoint,
) -> k256::Scalar {
    use k256::elliptic_curve::ops::Reduce;
    use k256::elliptic_curve::point::BatchNormalize;
    use k256::elliptic_curve::sec1::ToSec1Point;

    // Normalize all 4 projective points with a single field inversion instead of 4.
    let affines = ProjectivePoint::batch_normalize(&[*r1, *r2, *a, *c_prime]);
    let mut hasher = Sha256::new();
    let mut hex_buf = [0u8; 130]; // 65 uncompressed SEC1 bytes -> 130 lowercase hex chars
    for pt in &affines {
        let ep = pt.to_sec1_point(false);
        let raw = ep.as_bytes();
        let hex_len = raw.len() * 2;
        if hex_len <= hex_buf.len() {
            let _ = hex::encode_to_slice(raw, &mut hex_buf[..hex_len]);
            hasher.update(&hex_buf[..hex_len]);
        } else {
            hasher.update(hex::encode(raw).as_bytes());
        }
    }

    let hash = hasher.finalize();
    <k256::Scalar as Reduce<k256::FieldBytes>>::reduce(&<[u8; 32]>::from(hash).into())
}

/// Offline DLEQ verification.
pub fn verify_dleq(
    mint_pubkey: &ProjectivePoint,
    c_prime: &ProjectivePoint,
    b_prime: &ProjectivePoint,
    dleq: &Dleq,
) -> bool {
    let e_bytes = hex::decode(&dleq.e).unwrap_or_default();
    let s_bytes = hex::decode(&dleq.s).unwrap_or_default();

    if e_bytes.len() != 32 || s_bytes.len() != 32 {
        return false;
    }

    use k256::elliptic_curve::ops::{LinearCombination, Reduce};
    let e_arr: [u8; 32] = e_bytes.try_into().unwrap_or([0u8; 32]);
    let s_arr: [u8; 32] = s_bytes.try_into().unwrap_or([0u8; 32]);
    let e = <k256::Scalar as Reduce<k256::FieldBytes>>::reduce(&e_arr.into());
    let s = <k256::Scalar as Reduce<k256::FieldBytes>>::reduce(&s_arr.into());
    let neg_e = -e;

    let r1 = ProjectivePoint::lincomb(&[(ProjectivePoint::GENERATOR, s), (*mint_pubkey, neg_e)]);
    let r2 = ProjectivePoint::lincomb(&[(*b_prime, s), (*c_prime, neg_e)]);

    let e_check = hash_e(&r1, &r2, mint_pubkey, c_prime);
    e == e_check
}

// ─── Wallet blinding session ─────────────────────────────────────────────────

/// Wallet-side blinding for one token secret.
///
/// Create with `BlindingSession::new(secret)`, send `b_prime_hex()` to
/// the mint, then call `unblind()` on the returned signature.
pub struct BlindingSession {
    r: k256::Scalar,
    pub b_prime: ProjectivePoint,
    pub secret: String,
}

impl BlindingSession {
    /// Create a blinding session from a serialized session string (`"{secret}:{r_hex}"`)
    /// or fall back to legacy secret-derived blinding if no explicit `:r_hex` is attached.
    pub fn new(secret_or_session: &str) -> Self {
        if let Some((secret, r_hex)) = secret_or_session.rsplit_once(':') {
            if r_hex.len() == 64 {
                if let Ok(r_vec) = hex::decode(r_hex) {
                    if let Ok(r_arr) = <[u8; 32]>::try_from(r_vec.as_slice()) {
                        return Self::with_blinding_factor(secret, &r_arr);
                    }
                }
            }
        }
        Self::new_legacy(secret_or_session)
    }

    /// Create a blinding session with an explicit 32-byte blinding factor seed `r_bytes`
    /// derived independently from the wallet's master seed (preserving Chaumian blindness).
    pub fn with_blinding_factor(secret: &str, r_bytes: &[u8; 32]) -> Self {
        use k256::elliptic_curve::ops::Reduce;
        let r = <k256::Scalar as Reduce<k256::FieldBytes>>::reduce(&(*r_bytes).into());
        let y = hash_to_curve(secret.as_bytes());
        let b_prime = y + ProjectivePoint::GENERATOR * r;
        Self {
            r,
            b_prime,
            secret: secret.to_string(),
        }
    }

    /// Legacy blinding session where `r` was derived directly from `secret`.
    /// Kept for backwards compatibility with pre-existing notes and proofs.
    pub fn new_legacy(secret: &str) -> Self {
        let mut h = Sha256::new();
        h.update(b"physical-ecash-blinding-factor-");
        h.update(secret.as_bytes());
        let r_bytes = h.finalize();

        let r_arr: [u8; 32] = r_bytes.into();
        Self::with_blinding_factor(secret, &r_arr)
    }

    /// Export the blinding scalar `r` as a 64-character hex string.
    pub fn r_hex(&self) -> String {
        hex::encode(self.r.to_bytes())
    }

    /// Serialize both `secret` and `r` (`"{secret}:{r_hex}"`) for persisting pending sessions.
    pub fn to_session_hex(&self) -> String {
        format!("{}:{}", self.secret, self.r_hex())
    }

    /// The blinded message as hex (send this to the mint).
    pub fn b_prime_hex(&self) -> String {
        point_to_hex(&self.b_prime)
    }

    /// `C = C' − r·K` → final `Proof`.
    pub fn unblind(
        &self,
        c_prime: &ProjectivePoint,
        mint_pubkey: &ProjectivePoint,
        amount: u64,
        keyset_id: &str,
        dleq: Option<Dleq>,
    ) -> Proof {
        let c = *c_prime - *mint_pubkey * self.r;
        Proof {
            amount,
            id: keyset_id.to_string(),
            secret: self.secret.clone(),
            c: point_to_hex(&c),
            c_prime: Some(point_to_hex(c_prime)),
            b_prime: Some(self.b_prime_hex()),
            witness: None,
            dleq,
            derivation_index: Default::default(),
        }
    }
}

// ─── Validation hash ─────────────────────────────────────────────────────────

/// Compute a SHA-256 integrity hash over a set of token entries.
/// Used to detect physical tampering of the note (front-side hash display).
pub fn compute_validation_hash(entries: &[crate::types::PublicTokenEntry]) -> String {
    compute_note_validation_hash(entries, None)
}

/// Compute a SHA-256 integrity hash over a set of token entries and optional P2PK lock metadata.
/// When `p2pk_lock` is `None`, the hash is byte-for-byte identical to `compute_validation_hash`.
pub fn compute_note_validation_hash(
    entries: &[crate::types::PublicTokenEntry],
    p2pk_lock: Option<&crate::p2pk::P2pkLock>,
) -> String {
    let mut h = Sha256::new();
    for entry in entries {
        h.update(entry.mint.as_bytes());
        for p in &entry.proofs {
            h.update(p.c.as_bytes());
            h.update(p.amount.to_le_bytes());
            h.update(p.id.as_bytes());
        }
    }
    if let Some(lock) = p2pk_lock {
        h.update(b"p2pk-lock-v1:");
        h.update(lock.pubkey.as_bytes());
        h.update([lock.n_sigs]);
        for pk in &lock.extra_pubkeys {
            h.update(b",");
            h.update(pk.as_bytes());
        }
        if let Some(lt) = lock.locktime {
            h.update(b"|lt:");
            h.update(lt.to_le_bytes());
        }
        for rpk in &lock.refund_pubkeys {
            h.update(b"|rf:");
            h.update(rpk.as_bytes());
        }
    }
    hex::encode(h.finalize())
}

// ─── Tests ────────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hash_to_curve_is_deterministic() {
        assert_eq!(hash_to_curve(b"hello"), hash_to_curve(b"hello"));
        assert_ne!(hash_to_curve(b"hello"), hash_to_curve(b"world"));
    }

    #[test]
    fn point_roundtrip() {
        let p = ProjectivePoint::GENERATOR;
        assert_eq!(p, point_from_hex(&point_to_hex(&p)).unwrap());
    }

    #[test]
    fn blind_sign_unblind_verify() {
        let mint = MintKeypair::generate();
        let session = BlindingSession::new("my-secret-token");

        // Mint blind-signs
        let c_prime = mint.blind_sign(&session.b_prime);

        // Wallet unblinds
        let proof = session.unblind(&c_prime, &mint.public_point(), 1024, "00aabbcc", None);

        // Mint verifies on redemption
        assert!(mint.verify_proof(&proof));
    }

    #[test]
    fn tampered_proof_rejected() {
        let mint = MintKeypair::generate();
        let session = BlindingSession::new("real-secret");
        let c_prime = mint.blind_sign(&session.b_prime);
        let mut proof = session.unblind(&c_prime, &mint.public_point(), 64, "00aabbcc", None);
        proof.secret = "fake-secret".to_string();
        assert!(!mint.verify_proof(&proof));
    }
}

#[cfg(test)]
mod interoperability_vectors {
    use super::*;

    // Published protocol fixtures, never funded wallet secrets:
    // https://github.com/cashubtc/nuts/blob/main/tests/00-tests.md
    #[test]
    fn nut00_hash_to_curve_vectors() {
        for (last, expected) in [
            (0, "024cce997d3b518f739663b757deaec95bcd9473c30a14ac2fd04023a739d1a725"),
            (1, "022e7158e11c9506f1aa4248bf531298daa7febd6194f003edcd9b93ade6253acf"),
            (2, "026cdbe15362df59cd1dd3c9c11de8aedac2106eca69236ecd9fbe117af897be4f"),
        ] {
            let mut message = [0u8; 32]; message[31] = last;
            assert_eq!(point_to_hex(&hash_to_curve(&message)), expected);
        }
    }

    // https://github.com/cashubtc/nuts/blob/main/tests/12-tests.md
    #[test]
    fn nut12_challenge_and_external_dleq_verification() {
        let r = point_from_hex("020000000000000000000000000000000000000000000000000000000000000001").unwrap();
        let b = point_from_hex("02a9acc1e48c25eeeb9289b5031cc57da9fe72f3fe2861d264bdc074209b107ba2").unwrap();
        assert_eq!(hex::encode(hash_e(&r, &r, &r, &b).to_bytes()), "a4dc034b74338c28c6bc3ea49731f2a24440fc7c4affc08b31a93fc9fbe6401e");
        let key = point_from_hex("0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798").unwrap();
        let dleq = Dleq {
            e: "9818e061ee51d5c8edc3342369a554998ff7b4381c8652d724cdf46429be73d9".into(),
            s: "9818e061ee51d5c8edc3342369a554998ff7b4381c8652d724cdf46429be73da".into(),
        };
        assert!(verify_dleq(&key, &b, &b, &dleq));
        let mut tampered = dleq; tampered.s = "00".repeat(32);
        assert!(!verify_dleq(&key, &b, &b, &tampered));
    }
}
