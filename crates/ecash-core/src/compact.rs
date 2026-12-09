//! Compact binary codec for `PublicNoteData`.
//!
//! ## Wire format
//!
//! ```text
//! [HEADER — 44 bytes]
//!   magic:            2 bytes   (0xEC, 0xA5)
//!   version:          1 byte    (0x01)
//!   face_value_sats:  4 bytes   (u32 LE)
//!   block_height:     4 bytes   (u32 LE)
//!   validation_hash:  32 bytes  (raw SHA-256)
//!   num_mints:        1 byte
//!
//! [FOR EACH MINT GROUP]
//!   mint_url_len:     1 byte
//!   mint_url:         N bytes   (UTF-8)
//!   num_proofs:       1 byte
//!
//!   [FOR EACH PROOF]
//!     amount:         varint
//!     id:             8 bytes   (keyset-id hex decoded — 16 hex chars → 8 bytes)
//!     derivation_idx: varint
//!     C:              33 bytes  (compressed secp256k1 point)
//!     C_:             33 bytes
//!     B_:             33 bytes
//!     y:              33 bytes
//!     dleq_e:         32 bytes  (scalar)
//!     dleq_s:         32 bytes
//! ```
//!
//! Per-proof size: 212 bytes (vs ~600 bytes of JSON → 65% smaller).

use crate::attestation::IssuerAttestation;
use crate::p2pk::P2pkLock;
use crate::types::{Dleq, PublicNoteData, PublicProof, PublicTokenEntry};

const MAGIC: [u8; 2] = [0xEC, 0xA5];
const VERSION_V3: u8 = 0x03;
const VERSION_V4: u8 = 0x04;
const VERSION_V5: u8 = 0x05;

const V5_FLAG_P2PK: u8 = 0x01;
const V5_FLAG_ISSUER_ATTESTATION: u8 = 0x02;
const V5_KNOWN_FLAGS: u8 = V5_FLAG_P2PK | V5_FLAG_ISSUER_ATTESTATION;
const ISSUER_ATTESTATION_WIRE_BYTES: usize = 96; // 32-byte x-only pubkey + 64-byte Schnorr sig

const P2PK_FLAG_LOCKTIME: u8 = 0x01;
const P2PK_FLAG_REFUND: u8 = 0x02;
const P2PK_FLAG_MULTISIG: u8 = 0x04;
const P2PK_KNOWN_FLAGS: u8 = P2PK_FLAG_LOCKTIME | P2PK_FLAG_REFUND | P2PK_FLAG_MULTISIG;

/// Conservative raw binary ceiling for QR v40 EcLevel::L (~4,296 alphanumeric Base45 chars).
const MAX_ESTIMATED_FULL_NOTE_BYTES: usize = 2_750;
const MAX_NOTE_PROOFS: usize = 12;

/// Exact binary byte length of the `P2pkLock` block in wire format `v0x04`.
pub fn p2pk_lock_wire_bytes(lock: &P2pkLock) -> usize {
    let mut bytes = 1 + 33; // flags + primary compressed pubkey
    if lock.is_multisig() {
        bytes += 2 + lock.extra_pubkeys.len() * 33;
    }
    if lock.locktime.is_some() {
        bytes += 8;
    }
    if !lock.refund_pubkeys.is_empty() {
        bytes += 1 + lock.refund_pubkeys.len() * 33;
    }
    bytes
}

/// Pre-flight QR capacity check before quoting or spending funds.
pub fn check_note_qr_capacity(
    mint_urls: &[&str],
    proof_count: usize,
    p2pk_lock: Option<&P2pkLock>,
) -> Result<(), EncodeError> {
    check_note_qr_capacity_with_attestation(mint_urls, proof_count, p2pk_lock, false)
}

pub fn check_note_qr_capacity_with_attestation(
    mint_urls: &[&str],
    proof_count: usize,
    p2pk_lock: Option<&P2pkLock>,
    has_issuer_attestation: bool,
) -> Result<(), EncodeError> {
    if proof_count > MAX_NOTE_PROOFS {
        return Err(EncodeError::PayloadTooLarge);
    }
    let mints_bytes: usize = mint_urls.iter().map(|u| 2 + u.len()).sum();
    let lock_bytes = p2pk_lock.map_or(0, p2pk_lock_wire_bytes);
    let attestation_bytes = if has_issuer_attestation {
        1 + ISSUER_ATTESTATION_WIRE_BYTES
    } else {
        0
    };
    let estimated_bytes =
        44 + 56 + mints_bytes + lock_bytes + attestation_bytes + proof_count * 212;
    if estimated_bytes > MAX_ESTIMATED_FULL_NOTE_BYTES {
        return Err(EncodeError::PayloadTooLarge);
    }
    Ok(())
}

// ─── Encode ──────────────────────────────────────────────────────────────────

#[derive(Debug)]
pub enum EncodeError {
    InvalidHex,
    InvalidLength,
    PayloadTooLarge,
}

impl std::fmt::Display for EncodeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            EncodeError::InvalidHex => write!(f, "invalid hex string"),
            EncodeError::InvalidLength => write!(f, "hex string has invalid length"),
            EncodeError::PayloadTooLarge => write!(
                f,
                "note payload exceeds maximum QR code capacity; use fewer mints or a rounder amount"
            ),
        }
    }
}

impl std::error::Error for EncodeError {}

/// Encode `PublicNoteData` to compact binary.
/// Uses `v0x03` for unlocked bearer notes (preserving backward compatibility)
/// and `v0x04` when `p2pk_lock` is present.
pub fn encode_public_data(data: &PublicNoteData, face_value_sats: u64, block_height: u64) -> Result<Vec<u8>, EncodeError> {
    let mut buf = Vec::with_capacity(256);

    let version = if data.issuer_attestation.is_some() {
        VERSION_V5
    } else if data.p2pk_lock.is_some() {
        VERSION_V4
    } else {
        VERSION_V3
    };

    // Header
    buf.extend_from_slice(&MAGIC);
    buf.push(version);
    buf.extend_from_slice(&(face_value_sats as u32).to_le_bytes());
    buf.extend_from_slice(&(block_height as u32).to_le_bytes());
    buf.extend_from_slice(&hex_to_bytes32(&data.validation_hash)?);
    buf.push(data.entries.len() as u8);

    // v0x05 feature flags byte
    if version == VERSION_V5 {
        let mut ext_flags = 0u8;
        if data.p2pk_lock.is_some() {
            ext_flags |= V5_FLAG_P2PK;
        }
        if data.issuer_attestation.is_some() {
            ext_flags |= V5_FLAG_ISSUER_ATTESTATION;
        }
        buf.push(ext_flags);
    }

    // Optional P2PK lock block (v0x04 or v0x05 with V5_FLAG_P2PK)
    if let Some(ref lock) = data.p2pk_lock {
        let mut flags = 0u8;
        if lock.locktime.is_some() {
            flags |= P2PK_FLAG_LOCKTIME;
        }
        if !lock.refund_pubkeys.is_empty() {
            flags |= P2PK_FLAG_REFUND;
        }
        if lock.is_multisig() {
            flags |= P2PK_FLAG_MULTISIG;
        }
        buf.push(flags);
        buf.extend_from_slice(&hex_to_bytes33(&lock.pubkey)?);

        if flags & P2PK_FLAG_MULTISIG != 0 {
            buf.push(lock.n_sigs);
            buf.push(lock.extra_pubkeys.len() as u8);
            for pk in &lock.extra_pubkeys {
                buf.extend_from_slice(&hex_to_bytes33(pk)?);
            }
        }
        if let Some(lt) = lock.locktime {
            buf.extend_from_slice(&lt.to_le_bytes());
        }
        if flags & P2PK_FLAG_REFUND != 0 {
            buf.push(lock.refund_pubkeys.len() as u8);
            for rpk in &lock.refund_pubkeys {
                buf.extend_from_slice(&hex_to_bytes33(rpk)?);
            }
        }
    }

    // Optional v0x05 issuer attestation block (32-byte x-only pubkey + 64-byte Schnorr sig)
    if let Some(ref att) = data.issuer_attestation {
        buf.extend_from_slice(&hex_to_bytes32(&att.issuer_pubkey)?);
        let sig_bytes = hex::decode(&att.signature).map_err(|_| EncodeError::InvalidHex)?;
        if sig_bytes.len() != 64 {
            return Err(EncodeError::InvalidLength);
        }
        buf.extend_from_slice(&sig_bytes);
    }

    for entry in &data.entries {
        let url_bytes = entry.mint.as_bytes();
        buf.push(url_bytes.len() as u8);
        buf.extend_from_slice(url_bytes);
        buf.push(entry.proofs.len() as u8);

        for proof in &entry.proofs {
            // amount (varint)
            write_varint(&mut buf, proof.amount);
            // keyset id (variable length: 1 byte length + bytes)
            let id_bytes = hex::decode(&proof.id).map_err(|_| EncodeError::InvalidHex)?;
            buf.push(id_bytes.len() as u8);
            buf.extend_from_slice(&id_bytes);
            // derivation index (varint)
            write_varint(&mut buf, proof.derivation_index);
            // secp256k1 points (33 bytes each)
            buf.extend_from_slice(&hex_to_bytes33(&proof.c)?);
            buf.extend_from_slice(&hex_to_bytes33(proof.c_prime.as_deref().unwrap_or(&"00".repeat(33)))?);
            buf.extend_from_slice(&hex_to_bytes33(proof.b_prime.as_deref().unwrap_or(&"00".repeat(33)))?);
            buf.extend_from_slice(&hex_to_bytes33(proof.y.as_deref().unwrap_or(&"00".repeat(33)))?);
            // DLEQ scalars (32 bytes each)
            if let Some(dleq) = &proof.dleq {
                buf.extend_from_slice(&hex_to_bytes32(&dleq.e)?);
                buf.extend_from_slice(&hex_to_bytes32(&dleq.s)?);
            } else {
                buf.extend_from_slice(&[0u8; 32]);
                buf.extend_from_slice(&[0u8; 32]);
            }
        }
    }

    Ok(buf)
}

// ─── Decode ──────────────────────────────────────────────────────────────────

#[derive(Debug)]
pub enum DecodeError {
    TooShort,
    BadMagic,
    UnsupportedVersion(u8),
    InvalidUtf8,
    TrailingData,
    VarintTooLarge,
    InvalidP2pkLock(String),
}

impl std::fmt::Display for DecodeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            DecodeError::TooShort => write!(f, "binary payload too short"),
            DecodeError::BadMagic => write!(f, "not a valid ecash binary (wrong magic bytes)"),
            DecodeError::UnsupportedVersion(v) => write!(f, "unsupported binary version 0x{:02x}", v),
            DecodeError::InvalidUtf8 => write!(f, "mint URL is not valid UTF-8"),
            DecodeError::TrailingData => write!(f, "unexpected trailing data in binary payload"),
            DecodeError::VarintTooLarge => write!(f, "varint is too large"),
            DecodeError::InvalidP2pkLock(msg) => write!(f, "invalid P2PK lock metadata: {}", msg),
        }
    }
}

impl std::error::Error for DecodeError {}

pub struct DecodedPublicData {
    pub data: PublicNoteData,
    pub face_value_sats: u64,
    pub block_height: u64,
}

fn decode_public_internal<'a>(r: &mut Reader<'a>) -> Result<DecodedPublicData, DecodeError> {
    // Header
    let magic = r.read(2)?;
    if magic != MAGIC {
        return Err(DecodeError::BadMagic);
    }
    let version = r.read(1)?[0];
    if version != 0x02 && version != VERSION_V3 && version != VERSION_V4 && version != VERSION_V5 {
        return Err(DecodeError::UnsupportedVersion(version));
    }
    let face_bytes: [u8; 4] = r.read(4)?.try_into().map_err(|_| DecodeError::TooShort)?;
    let face_value_sats = u32::from_le_bytes(face_bytes) as u64;
    let block_bytes: [u8; 4] = r.read(4)?.try_into().map_err(|_| DecodeError::TooShort)?;
    let block_height = u32::from_le_bytes(block_bytes) as u64;
    let validation_hash = hex::encode(r.read(32)?);
    let num_mints = r.read(1)?[0] as usize;

    let v5_flags = if version == VERSION_V5 {
        let f = r.read(1)?[0];
        if f & !V5_KNOWN_FLAGS != 0 {
            return Err(DecodeError::UnsupportedVersion(version));
        }
        f
    } else {
        0
    };

    let has_p2pk = version == VERSION_V4 || (version == VERSION_V5 && (v5_flags & V5_FLAG_P2PK) != 0);
    let p2pk_lock = if has_p2pk {
        let flags = r.read(1)?[0];
        if flags & !P2PK_KNOWN_FLAGS != 0 {
            return Err(DecodeError::InvalidP2pkLock(format!(
                "unknown lock flags 0x{:02x}",
                flags
            )));
        }
        let pubkey = hex::encode(r.read(33)?);

        let (n_sigs, extra_pubkeys) = if flags & P2PK_FLAG_MULTISIG != 0 {
            let n_sigs = r.read(1)?[0];
            let extra_count = r.read(1)?[0] as usize;
            let mut extra = Vec::with_capacity(extra_count);
            for _ in 0..extra_count {
                extra.push(hex::encode(r.read(33)?));
            }
            (n_sigs, extra)
        } else {
            (1, Vec::new())
        };

        let locktime = if flags & P2PK_FLAG_LOCKTIME != 0 {
            let lt_bytes: [u8; 8] = r.read(8)?.try_into().map_err(|_| DecodeError::TooShort)?;
            Some(u64::from_le_bytes(lt_bytes))
        } else {
            None
        };

        let refund_pubkeys = if flags & P2PK_FLAG_REFUND != 0 {
            let refund_count = r.read(1)?[0] as usize;
            let mut refunds = Vec::with_capacity(refund_count);
            for _ in 0..refund_count {
                refunds.push(hex::encode(r.read(33)?));
            }
            refunds
        } else {
            Vec::new()
        };

        let lock = P2pkLock {
            pubkey,
            extra_pubkeys,
            n_sigs,
            locktime,
            refund_pubkeys,
        }
        .validated()
        .map_err(|e| DecodeError::InvalidP2pkLock(e.to_string()))?;

        Some(lock)
    } else {
        None
    };

    let issuer_attestation =
        if version == VERSION_V5 && (v5_flags & V5_FLAG_ISSUER_ATTESTATION) != 0 {
            let issuer_pubkey = hex::encode(r.read(32)?);
            let signature = hex::encode(r.read(64)?);
            Some(IssuerAttestation {
                issuer_pubkey,
                signature,
            })
        } else {
            None
        };

    let mut entries = Vec::with_capacity(num_mints);

    for _ in 0..num_mints {
        let url_len = r.read(1)?[0] as usize;
        let url_bytes = r.read(url_len)?;
        let mint = std::str::from_utf8(url_bytes)
            .map_err(|_| DecodeError::InvalidUtf8)?
            .to_string();
        let num_proofs = r.read(1)?[0] as usize;

        let mut proofs = Vec::with_capacity(num_proofs);
        for _ in 0..num_proofs {
            let amount = r.read_varint()?;
            let id = if version >= 0x03 {
                let id_len = r.read(1)?[0] as usize;
                hex::encode(r.read(id_len)?)
            } else {
                hex::encode(r.read(8)?)
            };
            let derivation_index = r.read_varint()?;

            let c = hex::encode(r.read(33)?);
            let c_prime = hex::encode(r.read(33)?);
            let b_prime = hex::encode(r.read(33)?);
            let y = hex::encode(r.read(33)?);
            let dleq_e = hex::encode(r.read(32)?);
            let dleq_s = hex::encode(r.read(32)?);

            proofs.push(PublicProof {
                amount,
                id,
                c,
                c_prime: Some(c_prime),
                b_prime: Some(b_prime),
                y: Some(y),
                dleq: Some(Dleq { e: dleq_e, s: dleq_s }),
                witness: None,
                derivation_index,
            });
        }

        entries.push(PublicTokenEntry { mint, proofs });
    }

    Ok(DecodedPublicData {
        data: PublicNoteData {
            entries,
            validation_hash,
            face_value_sats,
            p2pk_lock,
            issuer_attestation,
        },
        face_value_sats,
        block_height,
    })
}

pub fn decode_public_data(bytes: &[u8]) -> Result<DecodedPublicData, DecodeError> {
    let mut r = Reader::new(bytes);
    let res = decode_public_internal(&mut r)?;
    if !r.is_empty() {
        return Err(DecodeError::TrailingData);
    }
    Ok(res)
}

// ─── Internal helpers ─────────────────────────────────────────────────────────

struct Reader<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> Reader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }

    fn read(&mut self, n: usize) -> Result<&'a [u8], DecodeError> {
        if self.pos + n > self.data.len() {
            return Err(DecodeError::TooShort);
        }
        let slice = &self.data[self.pos..self.pos + n];
        self.pos += n;
        Ok(slice)
    }

    fn read_varint(&mut self) -> Result<u64, DecodeError> {
        let mut result = 0u64;
        let mut shift = 0;
        loop {
            if self.is_empty() {
                return Err(DecodeError::TooShort);
            }
            let byte = self.data[self.pos];
            self.pos += 1;
            result |= ((byte & 0x7F) as u64) << shift;
            if byte & 0x80 == 0 {
                break;
            }
            shift += 7;
            if shift >= 64 {
                return Err(DecodeError::VarintTooLarge);
            }
        }
        Ok(result)
    }

    fn is_empty(&self) -> bool {
        self.pos >= self.data.len()
    }
}

fn write_varint(buf: &mut Vec<u8>, mut v: u64) {
    loop {
        let mut byte = (v & 0x7F) as u8;
        v >>= 7;
        if v != 0 {
            byte |= 0x80;
        }
        buf.push(byte);
        if v == 0 {
            break;
        }
    }
}

fn hex_to_bytes32(s: &str) -> Result<[u8; 32], EncodeError> {
    let v = hex::decode(s).map_err(|_| EncodeError::InvalidHex)?;
    v.try_into().map_err(|_| EncodeError::InvalidLength)
}

fn hex_to_bytes33(s: &str) -> Result<[u8; 33], EncodeError> {
    let v = hex::decode(s).map_err(|_| EncodeError::InvalidHex)?;
    v.try_into().map_err(|_| EncodeError::InvalidLength)
}



// ─── Full Note Codec ─────────────────────────────────────────────────────────

use crate::types::{PhysicalNote, PrivateNoteData};

pub fn encode_full_note(note: &PhysicalNote) -> Result<Vec<u8>, EncodeError> {
    let mut buf = encode_public_data(&note.public_data, note.amount_sats, note.block_height)?;
    buf.push(note.serial.len() as u8);
    buf.extend_from_slice(note.serial.as_bytes());
    buf.extend_from_slice(&hex_to_bytes32(&note.private_data.master_seed_hex)?);
    
    // Encode fee_strategy string
    buf.push(note.fee_strategy.len() as u8);
    buf.extend_from_slice(note.fee_strategy.as_bytes());
    Ok(buf)
}

pub fn decode_full_note(bytes: &[u8]) -> Result<PhysicalNote, DecodeError> {
    let mut r = Reader::new(bytes);
    let DecodedPublicData { data, face_value_sats, block_height } = decode_public_internal(&mut r)?;
    
    let serial_len = r.read(1)?[0] as usize;
    let serial = String::from_utf8(r.read(serial_len)?.to_vec()).map_err(|_| DecodeError::InvalidUtf8)?;
    let master_seed_hex = hex::encode(r.read(32)?);

    // Decode fee_strategy string
    let fee_strat_len = r.read(1)?[0] as usize;
    let fee_strategy = String::from_utf8(r.read(fee_strat_len)?.to_vec()).map_err(|_| DecodeError::InvalidUtf8)?;

    if !r.is_empty() {
        return Err(DecodeError::TrailingData);
    }

    Ok(PhysicalNote {
        amount_sats: face_value_sats,
        block_height,
        serial,
        mint_urls: data.entries.iter().map(|e| e.mint.clone()).collect(),
        validation_hash: data.validation_hash.clone(),
        fee_strategy,
        public_data: data,
        private_data: PrivateNoteData { master_seed_hex },
    })
}

#[cfg(test)]
mod v5_tests {
    use super::*;
    use crate::attestation::{sign_note_attestation, verify_note_attestation};

    #[test]
    fn v5_compact_roundtrips_attested_and_p2pk_attested_notes() {
        let entries = vec![PublicTokenEntry {
            mint: "https://mint.example".to_string(),
            proofs: vec![PublicProof {
                amount: 1000,
                id: "009a1f293253e41e".to_string(),
                c: "02".to_string() + &"11".repeat(32),
                c_prime: Some("02".to_string() + &"22".repeat(32)),
                b_prime: Some("02".to_string() + &"33".repeat(32)),
                y: Some("02".to_string() + &"44".repeat(32)),
                dleq: Some(Dleq {
                    e: "55".repeat(32),
                    s: "66".repeat(32),
                }),
                witness: None,
                derivation_index: 0,
            }],
        }];
        let lock = P2pkLock {
            pubkey: "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"
                .to_string(),
            extra_pubkeys: Vec::new(),
            n_sigs: 1,
            locktime: Some(1_800_000_000),
            refund_pubkeys: vec![
                "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5".to_string(),
            ],
        };
        let hash = crate::dhke::compute_note_validation_hash(&entries, Some(&lock));
        let att = sign_note_attestation(&hash, &"11".repeat(32)).expect("sign");

        let data = PublicNoteData {
            entries,
            validation_hash: hash.clone(),
            face_value_sats: 1000,
            p2pk_lock: Some(lock.clone()),
            issuer_attestation: Some(att.clone()),
        };

        let encoded = encode_public_data(&data, 1000, 900_000).expect("encode v5");
        assert_eq!(encoded[2], VERSION_V5);
        let decoded = decode_public_data(&encoded).expect("decode v5");
        assert_eq!(decoded.data.p2pk_lock, Some(lock));
        assert_eq!(decoded.data.issuer_attestation, Some(att.clone()));
        assert!(verify_note_attestation(&decoded.data.validation_hash, &att));
    }
}


