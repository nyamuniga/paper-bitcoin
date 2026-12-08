//! Offline cryptographic verifier for physical ecash notes.
//!
//! Simulates what would run on an ESP32 hardware device:
//! pre-loaded mint public keys, no network required at verification time.
//!
//! ## What this verifies (offline)
//! 1. **Structure and value** — entries and proof sets are non-empty, and the
//!    claimed face value does not exceed the sum of proof amounts.
//! 2. **DLEQ (NUT-12)** — for trusted mints or mints with loaded keys, verify
//!    each proof's blinded signature against its mint key, keyset and denomination.
//!    Missing keys or invalid proof data cause verification to fail.
//! 3. **Integrity** — the SHA-256 validation hash matches the proof set.
//! 4. **Trust** — return `Valid` only when every mint is trusted. Otherwise return
//!    `ValidUntrusted`; DLEQ is skipped for untrusted mints without loaded keys.
//!
//! ## What requires a network connection
//! Offline verification does not establish that proofs remain unspent.
//! `check_spend_state` queries mints for their current spend state; redemption
//! requires the mint to validate and accept the proofs. Loading an untrusted
//! mint's keys enables DLEQ verification but does not make that mint trusted.

use std::collections::HashMap;

use ecash_core::{
    dhke::{compute_note_validation_hash, point_from_hex},
    p2pk::P2pkLock,
    types::PublicNoteData,
};

// ─── Verifier ─────────────────────────────────────────────────────────────────

/// Pre-loaded offline verifier.
///
/// In production (ESP32) the trusted mint keys are flashed at provisioning time.
/// On macOS (this simulator) they are fetched once and stored in memory.
#[derive(Default)]
pub struct OfflineVerifier {
    trusted: HashMap<String, String>, // mint_url → friendly name
    mint_keys: HashMap<String, HashMap<String, HashMap<u64, String>>>,// mint_url → (amount → pubkey)
}

impl OfflineVerifier {
    pub fn new() -> Self {
        Self::default()
    }

    /// Trust a mint URL and load its public keys (simulating ESP32 factory provisioning).
    pub fn trust_mint(&mut self, url: impl Into<String>, name: impl Into<String>,keys: HashMap<String, HashMap<u64, String>>) {
        let u = url.into();
        self.trusted.insert(u.clone(), name.into());
        self.mint_keys.insert(u, keys);
    }

    /// Load public keys for offline DLEQ verification without trusting the mint.
    /// The caller supplies the keys; this method does not fetch them.
    pub fn add_untrusted_mint_keys(&mut self, url: impl Into<String>,keys: HashMap<String, HashMap<u64, String>>) {
        let u = url.into();
        self.mint_keys.insert(u, keys);
    }

    /// Resolve the mint pubkey that signed this proof.
    ///
    /// Prefers the proof's own keyset ID (NUT-02); falls back to "any keyset
    /// that has this amount" for legacy proofs with no keyset ID.
    fn pubkey_for(&self, mint: &str, keyset_id: &str, amount: u64) -> Option<&String> {
        let keysets = self.mint_keys.get(mint)?;
    
        if !keyset_id.is_empty() {
            return keysets.get(keyset_id)?.get(&amount);
        }
    
        // Legacy: no keyset id on the proof.
        keysets.values().find_map(|k| k.get(&amount))
    }

    /// Verify from a `PublicNoteData` JSON string (the public QR payload).
    pub fn verify_json(&self, json_str: &str) -> VerificationResult {
        match serde_json::from_str::<PublicNoteData>(json_str) {
            Ok(data) => self.verify(&data),
            Err(e) => VerificationResult::InvalidFormat {
                reason: format!("JSON parse error: {}", e),
            },
        }
    }

    /// Verify a `PublicNoteData` struct directly.
    pub fn verify(&self, data: &PublicNoteData) -> VerificationResult {
        let mut total_sats = 0;
        let mut all_mints = Vec::new();
        let mut all_trusted = true;

        if data.entries.is_empty() {
            return VerificationResult::InvalidFormat {
                reason: "No entries in token".into(),
            };
        }

        for entry in &data.entries {
            // ── 1. Trusted mint check ─────────────────────────────────────
            if !self.trusted.contains_key(&entry.mint) {
                all_trusted = false;
            }
            if !all_mints.contains(&entry.mint) {
                all_mints.push(entry.mint.clone());
            }

            // ── 2. Non-empty proofs ───────────────────────────────────────────
            if entry.proofs.is_empty() {
                return VerificationResult::InvalidFormat {
                    reason: format!("Empty proofs for mint {}", entry.mint),
                };
            }

            // ── 3. DLEQ Verification (NUT-12) if keys are available ───────────
            if self.trusted.contains_key(&entry.mint) || self.mint_keys.contains_key(&entry.mint) {
                
                for (i, proof) in entry.proofs.iter().enumerate() {
                    let c_prime = match &proof.c_prime {
                        Some(cp_hex) => match point_from_hex(cp_hex) {
                            Ok(p) => p,
                            Err(_) => return VerificationResult::InvalidProofPoint { index: i },
                        },
                        None => return VerificationResult::InvalidFormat { reason: format!("Missing C_ point for proof {}", i) },
                    };
                    
                    // Get the mint public key for this denomination
                    let pubkey_hex = match self.pubkey_for(&entry.mint, &proof.id, proof.amount) {
                        Some(pk) => pk,
                        None => return VerificationResult::InvalidFormat {
                            reason: if proof.id.is_empty() {
                                format!(
                                    "No keyset for mint {} has a key for amount {} (proof {})",
                                    entry.mint, proof.amount, i
                                )
                            } else {
                                format!(
                                    "Mint {} no longer serves keyset {} (proof {}, amount {})",
                                    entry.mint, proof.id, i, proof.amount
                                )
                            },
                        },
                    };
                    let mint_pubkey = match point_from_hex(pubkey_hex) {
                        Ok(pk) => pk,
                        Err(_) => return VerificationResult::InvalidFormat { reason: format!("Invalid mint pubkey for denomination {}", proof.amount) },
                    };

                    // Get B_ and DLEQ
                    if let (Some(b_prime_hex), Some(dleq)) = (&proof.b_prime, &proof.dleq) {
                        if let Ok(b_prime) = point_from_hex(b_prime_hex) {
                            if !ecash_core::dhke::verify_dleq(&mint_pubkey, &c_prime, &b_prime, dleq) {
                                return VerificationResult::InvalidFormat { reason: format!("Cryptographic DLEQ Proof failed for proof {}", i) };
                            }
                        } else {
                            return VerificationResult::InvalidFormat { reason: format!("Invalid B_ point for proof {}", i) };
                        }
                    } else {
                        return VerificationResult::InvalidFormat { reason: format!("Missing DLEQ proof or B_ for proof {}", i) };
                    }

                    total_sats += proof.amount;
                }
            } else {
                // Untrusted mint and offline (no keys loaded), just sum up the sats from proofs
                for proof in &entry.proofs {
                    total_sats += proof.amount;
                }
            }
        }

        // ── 4. Face value sanity check ────────────────────────────────────
        if data.face_value_sats > total_sats {
            return VerificationResult::InvalidFormat {
                reason: format!(
                    "Claimed face value ({} sats) exceeds total backing proofs ({} sats)",
                    data.face_value_sats, total_sats
                ),
            };
        }

        // ── 4b. Validate optional P2PK lock metadata ──────────────────────
        let validated_lock = match &data.p2pk_lock {
            Some(lock) => match lock.clone().validated() {
                Ok(valid) => Some(valid),
                Err(e) => {
                    return VerificationResult::InvalidFormat {
                        reason: format!("Invalid P2PK lock metadata: {}", e),
                    };
                }
            },
            None => None,
        };

        // ── 5. Integrity hash ─────────────────────────────────────────────
        let expected = compute_note_validation_hash(&data.entries, validated_lock.as_ref());
        if expected != data.validation_hash {
            return VerificationResult::IntegrityMismatch;
        }

        // ── All checks passed ─────────────────────────────────────────────
        if all_trusted {
            VerificationResult::Valid {
                face_value_sats: if data.face_value_sats > 0 { data.face_value_sats } else { total_sats },
                proof_total_sats: total_sats,
                mint_urls: all_mints,
                p2pk_lock: validated_lock,
            }
        } else {
            VerificationResult::ValidUntrusted {
                face_value_sats: if data.face_value_sats > 0 { data.face_value_sats } else { total_sats },
                proof_total_sats: total_sats,
                mint_urls: all_mints,
                p2pk_lock: validated_lock,
            }
        }
    }
}

// ─── Result ───────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq)]
pub enum SpentStatus {
    Unspent,
    Spent,
    PartiallySpent,
}

#[derive(Debug, PartialEq, Eq)]
pub enum VerificationResult {
    /// Note is cryptographically valid and signed by trusted mint(s).
    Valid {
        /// What the note is worth to the holder (face value).
        face_value_sats: u64,
        /// Sum of all proof amounts, which includes fee reserves (always ≥ face value).
        proof_total_sats: u64,
        mint_urls: Vec<String>,
        /// Optional NUT-11 P2PK lock attached to this note.
        p2pk_lock: Option<P2pkLock>,
    },
    /// Structural, value and integrity checks passed, but at least one mint is untrusted.
    /// DLEQ is checked for mints with loaded keys and skipped for untrusted mints without keys.
    ValidUntrusted {
        face_value_sats: u64,
        proof_total_sats: u64,
        mint_urls: Vec<String>,
        p2pk_lock: Option<P2pkLock>,
    },
    /// Mint URL not in trusted list.
    UntrustedMint { url: String },
    /// Integrity hash does not match proof contents (tampered).
    IntegrityMismatch,
    /// Unparseable JSON or missing required fields.
    InvalidFormat { reason: String },
    /// A proof's blinded signature (`C_`) is not a valid secp256k1 point.
    InvalidProofPoint { index: usize },
}

#[cfg(not(test))]
static VERIFIER_HTTP_CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();

fn verifier_http_client() -> reqwest::Client {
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
        VERIFIER_HTTP_CLIENT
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

/// Minimal zero-dependency concurrent future joiner for multi-mint spend checks.
struct JoinAll<F: std::future::Future> {
    futures: Vec<std::pin::Pin<Box<F>>>,
    results: Vec<Option<F::Output>>,
}

impl<F: std::future::Future> JoinAll<F> {
    fn new(futures: Vec<F>) -> Self {
        let len = futures.len();
        Self {
            futures: futures.into_iter().map(Box::pin).collect(),
            results: (0..len).map(|_| None).collect(),
        }
    }
}

impl<F: std::future::Future> std::future::Future for JoinAll<F>
where
    F::Output: Unpin,
{
    type Output = Vec<F::Output>;

    fn poll(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Self::Output> {
        let this = &mut *self;
        let mut all_done = true;
        for (fut, slot) in this.futures.iter_mut().zip(this.results.iter_mut()) {
            if slot.is_none() {
                match fut.as_mut().poll(cx) {
                    std::task::Poll::Ready(val) => *slot = Some(val),
                    std::task::Poll::Pending => all_done = false,
                }
            }
        }
        if all_done {
            std::task::Poll::Ready(this.results.drain(..).map(|r| r.unwrap()).collect())
        } else {
            std::task::Poll::Pending
        }
    }
}

impl OfflineVerifier {
    pub async fn check_spend_state(data: &PublicNoteData) -> Result<SpentStatus, String> {
        let client = verifier_http_client();
        let mut checks = Vec::new();

        for entry in &data.entries {
            let y_values: Vec<String> = entry
                .proofs
                .iter()
                .filter_map(|p| p.y.clone())
                .collect();
            if y_values.is_empty() {
                continue;
            }

            let client = client.clone();
            let mint = entry.mint.clone();
            checks.push(async move {
                let clean = mint.trim_end_matches('/');
                let clean_mint_url = if let Ok(parsed) = reqwest::Url::parse(clean) {
                    parsed.to_string().trim_end_matches('/').to_string()
                } else {
                    clean.to_lowercase()
                };

                let resp = client
                    .post(format!("{}/v1/checkstate", clean_mint_url))
                    .json(&serde_json::json!({ "Ys": y_values }))
                    .send()
                    .await;

                let Ok(r) = resp else {
                    return Err(format!("Could not connect to mint {}", mint));
                };
                if r.status().is_success() {
                    if let Ok(json) = r.json::<serde_json::Value>().await {
                        if let Some(states) = json.get("states").and_then(|s| s.as_array()) {
                            let mut spent = false;
                            let mut unspent = false;
                            for state in states {
                                if state.get("state").and_then(|s| s.as_str()) == Some("SPENT") {
                                    spent = true;
                                } else {
                                    unspent = true;
                                }
                            }
                            return Ok((spent, unspent));
                        }
                    }
                }
                Err(format!("Mint {} returned an invalid or error response", mint))
            });
        }

        let mut any_spent = false;
        let mut any_unspent = false;
        for outcome in JoinAll::new(checks).await {
            let (spent, unspent) = outcome?;
            any_spent |= spent;
            any_unspent |= unspent;
        }

        if any_spent && !any_unspent {
            Ok(SpentStatus::Spent)
        } else if any_spent && any_unspent {
            Ok(SpentStatus::PartiallySpent)
        } else {
            Ok(SpentStatus::Unspent)
        }
    }
}

/// Human-readable one-line summary for terminal output.
pub fn fmt_result(r: &VerificationResult) -> String {
    match r {
        VerificationResult::Valid { face_value_sats, proof_total_sats, mint_urls, p2pk_lock } => {
            let mints = mint_urls.join(", ");
            let lock_suffix = p2pk_lock
                .as_ref()
                .map(|l| {
                    let short_pk = if l.pubkey.len() > 16 {
                        format!("{}…{}", &l.pubkey[..10], &l.pubkey[l.pubkey.len() - 6..])
                    } else {
                        l.pubkey.clone()
                    };
                    format!(" [P2PK: {}]", short_pk)
                })
                .unwrap_or_default();
            if *proof_total_sats > *face_value_sats {
                format!(
                    "✅  VALID — {} sats face value  ({} sats in proofs, {} sats fee reserves) @ {}{}",
                    face_value_sats,
                    proof_total_sats,
                    proof_total_sats - face_value_sats,
                    mints,
                    lock_suffix
                )
            } else {
                format!("✅  VALID — {} sats @ {}{}", face_value_sats, mints, lock_suffix)
            }
        }
        VerificationResult::ValidUntrusted { face_value_sats, mint_urls, p2pk_lock, .. } => {
            let mints = mint_urls.join(", ");
            let lock_suffix = if p2pk_lock.is_some() { " [P2PK LOCKED]" } else { "" };
            format!(
                "✅  VALID FORMAT — {} sats @ {}{}\n    ⚠️ MINT NOT TRUSTED/KEYS NOT LOADED",
                face_value_sats, mints, lock_suffix
            )
        }
        VerificationResult::UntrustedMint { url } => format!(
            "⚠️   UNTRUSTED MINT — {}\n    Add this mint to your trusted list before accepting.",
            url
        ),
        VerificationResult::IntegrityMismatch => {
            "❌  INTEGRITY FAILURE — hash mismatch, note may be tampered.".into()
        }
        VerificationResult::InvalidFormat { reason } => {
            format!("❌  INVALID FORMAT — {}", reason)
        }
        VerificationResult::InvalidProofPoint { index } => format!(
            "❌  INVALID PROOF #{} — not a valid curve point (possible counterfeit).",
            index
        ),
    }
}
