use anyhow::{anyhow, Result};
use ecash_core::{
    dhke::point_from_hex,
    types::{PhysicalNote, TokenEntry, PublicNoteData, PrivateNoteData, Transaction, TransactionType, IssueTransactionData, TransactionStatus},
    derivation::TokenDerivation,
};
use serde::{Deserialize, Serialize};
use crate::{
    state::WalletState,
    client::MintClient,
};
use std::path::PathBuf;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct MintRedeemFailure {
    pub mint_url: String,
    pub amount_sats: u64,
    pub reason: String,
    pub retryable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DirectRedeemOutcome {
    pub tx_id: String,
    /// `"complete"` when all mints settled, `"partial"` when some mints settled and
    /// retryable mints remain, `"pending"` when all remaining mints are temporarily offline.
    pub status: String,
    pub credited_sats: u64,
    pub remaining_sats: u64,
    pub claimed_mints: Vec<String>,
    pub failed_mints: Vec<MintRedeemFailure>,
}

pub async fn issue_direct_note(
    state: &mut WalletState,
    wallet_path: &PathBuf,
    passphrase: &str,
    allocations: &[(&str, u64)],
) -> Result<PhysicalNote> {
    issue_direct_note_with_lock(state, wallet_path, passphrase, allocations, None).await
}

pub async fn issue_direct_note_with_lock(
    state: &mut WalletState,
    wallet_path: &PathBuf,
    passphrase: &str,
    allocations: &[(&str, u64)],
    p2pk_lock: Option<ecash_core::p2pk::P2pkLock>,
) -> Result<PhysicalNote> {
    issue_direct_note_with_options(state, wallet_path, passphrase, allocations, p2pk_lock, false)
        .await
}

pub async fn issue_direct_note_with_options(
    state: &mut WalletState,
    wallet_path: &PathBuf,
    passphrase: &str,
    allocations: &[(&str, u64)],
    p2pk_lock: Option<ecash_core::p2pk::P2pkLock>,
    sign_as_issuer: bool,
) -> Result<PhysicalNote> {
    issue_direct_note_with_options_and_batch(
        state,
        wallet_path,
        passphrase,
        allocations,
        p2pk_lock,
        sign_as_issuer,
        None,
    )
    .await
}

pub(crate) async fn issue_direct_note_with_options_and_batch(
    state: &mut WalletState,
    wallet_path: &PathBuf,
    passphrase: &str,
    allocations: &[(&str, u64)],
    p2pk_lock: Option<ecash_core::p2pk::P2pkLock>,
    sign_as_issuer: bool,
    batch_id: Option<&str>,
) -> Result<PhysicalNote> {
    let validated_lock = match p2pk_lock {
        Some(lock) => Some(lock.validated().map_err(|e| anyhow!("{}", e))?),
        None => None,
    };

    let issuer_privkey = if sign_as_issuer {
        Some(
            state
                .get_nostr_privkey()
                .ok_or_else(|| {
                    anyhow!(
                        "Cannot sign note as issuer: no Nostr key configured in Settings > Nostr."
                    )
                })?
                .to_string(),
        )
    } else {
        None
    };

    // 1. Pre-flight NUT-11, QR capacity & balance checks before mutating any wallet state
    let mint_url_refs: Vec<&str> = allocations.iter().map(|(m, _)| *m).collect();
    if validated_lock.is_some() {
        crate::client::verify_mints_support_nut11(&mint_url_refs).await?;
    }

    let estimated_proof_count: usize = allocations
        .iter()
        .map(|(_, amt)| ecash_core::types::split_into_powers_of_2(*amt).len())
        .sum();
    if let Err(e) = ecash_core::compact::check_note_qr_capacity_with_attestation(
        &mint_url_refs,
        estimated_proof_count,
        validated_lock.as_ref(),
        sign_as_issuer,
    ) {
        return Err(anyhow!(
            "This note would require {} proofs and exceeds printable QR code capacity ({}). Please choose a rounder amount or fewer mints.",
            estimated_proof_count,
            e
        ));
    }

    for (mint_url, amt) in allocations {
        let balance: u64 = state.proofs.get(*mint_url).map(|v| v.iter().map(|p| p.amount).sum()).unwrap_or(0);
        if balance < *amt {
            return Err(anyhow!("Insufficient balance in mint {}. Have {}, need {}.", mint_url, balance, amt));
        }
    }

    // 2. Fetch keysets for all allocated mints concurrently before creating any pending record
    let metadata_futures = allocations.iter().map(|&(mint_url, amt)| {
        let mint_url_owned = mint_url.to_string();
        async move {
            let client = MintClient::new(&mint_url_owned);
            let all_keysets = client.fetch_keysets().await.unwrap_or_default();
            let keyset = client
                .resolve_active_keyset(&all_keysets)
                .await
                .map_err(|e| anyhow!("Failed to fetch keyset: {}", e))?;
            Ok::<_, anyhow::Error>((mint_url_owned, amt, keyset, all_keysets))
        }
    });
    let mut fetched_mints = Vec::with_capacity(allocations.len());
    for res in futures::future::join_all(metadata_futures).await {
        fetched_mints.push(res?);
    }

    // 3. Deterministically derive note master seed & prepare disjoint blinding sessions for every mint
    let note_seed_hex = state.next_note_seed_hex()?;
    let mut note_deriv = TokenDerivation::from_hex(&note_seed_hex)?;
    state.advance_derivation_index_past_proofs();
    let mut wallet_deriv = TokenDerivation::from_hex(&state.seed_hex)?;
    wallet_deriv.index = state.derivation_index;

    let total_sats = allocations.iter().map(|a| a.1).sum();
    let mut allocs = Vec::with_capacity(allocations.len());
    for (m, a) in allocations {
        allocs.push((m.to_string(), *a));
    }

    struct PreparedIssueSwap {
        mint_url: String,
        keyset: crate::client::KeysetInfo,
        input_json: Vec<serde_json::Value>,
        input_secrets: std::collections::HashSet<String>,
        output_json: Vec<serde_json::Value>,
        sessions: Vec<(u64, ecash_core::dhke::BlindingSession, u64, bool)>,
    }

    let mut prepared_swaps = Vec::with_capacity(fetched_mints.len());
    let mut total_swap_fee: u64 = 0;
    let now_secs = crate::p2pk::current_unix_secs();

    for (mint_url, amt, keyset, all_keysets) in fetched_mints {
        let mut sorted_proofs = state
            .proofs
            .get(&mint_url)
            .ok_or_else(|| anyhow!("Insufficient balance in mint {}.", mint_url))?
            .clone();
        sorted_proofs.sort_by_key(|p| p.amount);

        let mut selected_for_swap = Vec::new();
        let mut swap_total = 0u64;
        let mut fee_ppk_sum = 0u64;
        for p in sorted_proofs {
            fee_ppk_sum += crate::client::proof_input_fee_ppk(&p.id, &all_keysets);
            swap_total += p.amount;
            selected_for_swap.push(p);
            let fee = if fee_ppk_sum > 0 { (fee_ppk_sum + 999) / 1000 } else { 0 };
            if swap_total >= amt + fee {
                break;
            }
        }

        let fee = if fee_ppk_sum > 0 { (fee_ppk_sum + 999) / 1000 } else { 0 };
        if swap_total < amt + fee {
            return Err(anyhow!(
                "Insufficient balance on {}. Need {} sats (including {} sats mint fee), have {} sats",
                mint_url,
                amt + fee,
                fee,
                swap_total
            ));
        }
        total_swap_fee = total_swap_fee.saturating_add(fee);

        let change_amount = swap_total - amt - fee;
        let desired_denoms = ecash_core::types::split_into_powers_of_2(amt);
        let change_denoms = ecash_core::types::split_into_powers_of_2(change_amount);

        crate::p2pk::sign_p2pk_proofs(
            &mut selected_for_swap,
            state.get_nostr_privkey(),
            now_secs,
        )?;

        let mut input_json = Vec::with_capacity(selected_for_swap.len());
        let mut input_secrets = std::collections::HashSet::with_capacity(selected_for_swap.len());
        for p in &selected_for_swap {
            let mut val = serde_json::to_value(p)?;
            if let Some(obj) = val.as_object_mut() {
                obj.remove("derivation_index");
                obj.remove("B_");
                obj.remove("C_");
                obj.remove("dleq");
            }
            input_json.push(val);
            input_secrets.insert(p.secret.clone());
        }

        let mut output_json = Vec::with_capacity(desired_denoms.len() + change_denoms.len());
        let mut sessions = Vec::with_capacity(desired_denoms.len() + change_denoms.len());

        for &d_amt in &desired_denoms {
            let index = note_deriv.index;
            let sess = match &validated_lock {
                Some(lock) => note_deriv.next_p2pk_session(lock),
                None => note_deriv.next_session(),
            };
            output_json.push(serde_json::json!({"amount": d_amt, "id": keyset.id, "B_": sess.b_prime_hex()}));
            sessions.push((d_amt, sess, index, true));
        }

        for &c_amt in &change_denoms {
            let index = wallet_deriv.index;
            let sess = wallet_deriv.next_session();
            output_json.push(serde_json::json!({"amount": c_amt, "id": keyset.id, "B_": sess.b_prime_hex()}));
            sessions.push((c_amt, sess, index, false));
        }

        prepared_swaps.push(PreparedIssueSwap {
            mint_url,
            keyset,
            input_json,
            input_secrets,
            output_json,
            sessions,
        });
    }

    // Commit pending issue tx AND all reserved wallet derivation indices in ONE atomic pre-swap save.
    state.derivation_index = wallet_deriv.index;
    let tx_id = format!(
        "tx_issue_{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis()
    );
    let pending_tx = Transaction {
        id: tx_id.clone(),
        tx_type: TransactionType::Issue(IssueTransactionData {
            note: None,
            allocations: allocs,
            hub_mint: "Direct Wallet Issue".to_string(),
            quote_id: "".to_string(),
            master_seed_hex: note_seed_hex.clone(),
            fee_strategy: "direct".to_string(),
            hub_blinding_sessions_hex: vec![],
            hub_outputs: vec![],
            child_quotes: vec![],
            p2pk_lock: validated_lock.clone(),
            batch_id: batch_id.map(str::to_string),
        }),
        amount: total_sats,
        fee: 0,
        status: TransactionStatus::Pending,
        timestamp: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs(),
        mint_url: "Local Wallet".to_string(),
    };
    state.transactions.push(pending_tx);
    state.normalize_proofs_for_persistence();
    state.save_encrypted(wallet_path, passphrase)?;

    // 4. Execute all mint swaps concurrently alongside cached/fast block height lookup
    let swap_futures = prepared_swaps.iter().map(|prep| {
        let mint_url = prep.mint_url.clone();
        let input_json = prep.input_json.clone();
        let output_json = prep.output_json.clone();
        async move {
            let client = MintClient::new(&mint_url);
            client.swap_tokens(input_json, output_json).await
        }
    });
    let (swap_results, block_height) = tokio::join!(
        futures::future::join_all(swap_futures),
        crate::get_block_height(),
    );

    let mut entries = Vec::with_capacity(prepared_swaps.len());
    let mut public_entries = Vec::with_capacity(prepared_swaps.len());
    let mut first_error: Option<anyhow::Error> = None;
    let mut any_leg_mutated = false;

    for (prep, sigs_result) in prepared_swaps.into_iter().zip(swap_results.into_iter()) {
        let sigs = match sigs_result {
            Ok(s) => s,
            Err(e) => {
                if first_error.is_none() {
                    first_error = Some(anyhow!(
                        "Network error during swap with {}: {}. Transaction is pending.",
                        prep.mint_url,
                        e
                    ));
                }
                continue;
            }
        };

        if sigs.len() != prep.sessions.len() {
            if first_error.is_none() {
                first_error = Some(anyhow!(
                    "Mint {} returned {} signatures, expected {}",
                    prep.mint_url,
                    sigs.len(),
                    prep.sessions.len()
                ));
            }
            continue;
        }

        let mut desired_proofs = Vec::new();
        let mut change_proofs = Vec::new();
        let mut unblind_err = None;

        for (i, sig_val) in sigs.iter().enumerate() {
            let unblind_res = (|| -> Result<()> {
                let s_amt = sig_val["amount"]
                    .as_u64()
                    .ok_or_else(|| anyhow!("Missing amount in swap signature"))?;
                let sig_id = sig_val["id"]
                    .as_str()
                    .ok_or_else(|| anyhow!("Missing keyset id in swap signature"))?
                    .to_string();
                let c_prime_str = sig_val["C_"]
                    .as_str()
                    .ok_or_else(|| anyhow!("Missing C_ in swap signature"))?;
                let c_prime = point_from_hex(c_prime_str)?;
                let mint_pk_str = prep
                    .keyset
                    .keys
                    .get(&s_amt)
                    .ok_or_else(|| anyhow!("Unknown amount {} in keyset", s_amt))?;
                let mint_pk = point_from_hex(mint_pk_str)?;

                let (_, ref sess, idx, is_desired) = prep.sessions[i];
                let dleq = crate::melt::parse_dleq(sig_val);
                let mut proof = sess.unblind(&c_prime, &mint_pk, s_amt, &sig_id, dleq);
                proof.derivation_index = idx;

                if is_desired {
                    desired_proofs.push(proof);
                } else {
                    change_proofs.push(proof);
                }
                Ok(())
            })();
            if let Err(e) = unblind_res {
                unblind_err = Some(e);
                break;
            }
        }

        if let Some(e) = unblind_err {
            if first_error.is_none() {
                first_error = Some(e);
            }
            continue;
        }

        // Persist every succeeded leg's input removal and change proofs even if a sibling leg failed.
        if let Some(mint_proofs) = state.proofs.get_mut(&prep.mint_url) {
            mint_proofs.retain(|p| !prep.input_secrets.contains(&p.secret));
            mint_proofs.extend(change_proofs);
            any_leg_mutated = true;
        }

        let token_entry = TokenEntry {
            mint: prep.mint_url,
            proofs: desired_proofs,
        };
        public_entries.push(token_entry.to_public());
        entries.push(token_entry);
    }

    if let Some(err) = first_error {
        if any_leg_mutated {
            state.normalize_proofs_for_persistence();
            if let Err(save_err) = state.save_encrypted(wallet_path, passphrase) {
                return Err(anyhow!(
                    "{err}. Also failed to save succeeded swap legs: {save_err:#}"
                ));
            }
        }
        return Err(err);
    }

    let validation_hash =
        ecash_core::dhke::compute_note_validation_hash(&public_entries, validated_lock.as_ref());
    let serial = crate::serial_from_hash(&validation_hash);

    let issuer_attestation = match issuer_privkey {
        Some(ref privkey) => Some(
            ecash_core::sign_note_attestation(&validation_hash, privkey)
                .map_err(|e| anyhow!("Failed to sign issuer attestation: {}", e))?,
        ),
        None => None,
    };

    let note = PhysicalNote {
        amount_sats: total_sats,
        mint_urls: allocations.iter().map(|a| a.0.to_string()).collect(),
        serial,
        validation_hash: validation_hash.clone(),
        block_height,
        fee_strategy: "direct".to_string(),
        public_data: PublicNoteData {
            entries: public_entries,
            validation_hash,
            face_value_sats: total_sats,
            p2pk_lock: validated_lock,
            issuer_attestation,
        },
        private_data: PrivateNoteData { master_seed_hex: note_seed_hex },
    };

    if let Some(tx) = state.transactions.iter_mut().find(|t| t.id == tx_id) {
        if let TransactionType::Issue(data) = &mut tx.tx_type {
            data.note = Some(note.clone());
        }
        tx.fee = total_swap_fee;
        tx.status = TransactionStatus::Success;
    }
    state.normalize_proofs_for_persistence();
    state.save_encrypted(wallet_path, passphrase)?;

    Ok(note)
}

/// Save a scanned physical note offline in encrypted `WalletState` for explicit later claiming.
/// Does not credit the wallet balance until claimed online with each issuing mint.
pub fn save_note_for_later(
    state: &mut WalletState,
    wallet_path: &PathBuf,
    passphrase: &str,
    public_data: &ecash_core::types::PublicNoteData,
    master_seed_hex: &str,
) -> Result<String> {
    if state.transactions.iter().any(|t| {
        if let TransactionType::Redeem(r) = &t.tx_type {
            r.public_data.validation_hash == public_data.validation_hash
                && t.status == TransactionStatus::Success
        } else {
            false
        }
    }) {
        return Err(anyhow!(
            "This note has already been redeemed into your wallet."
        ));
    }

    if let Some(existing) = state.transactions.iter().find(|t| {
        if let TransactionType::Redeem(r) = &t.tx_type {
            r.public_data.validation_hash == public_data.validation_hash
                && t.status == TransactionStatus::Pending
                && r.claim_deferred
        } else {
            false
        }
    }) {
        return Ok(existing.id.clone());
    }

    // Pre-flight P2PK authorization check before queueing an unspendable note
    crate::p2pk::ensure_lock_spendable(
        public_data.p2pk_lock.as_ref(),
        state.get_nostr_privkey(),
        crate::p2pk::current_unix_secs(),
    )?;

    if public_data.entries.is_empty() {
        return Err(anyhow!("Note contains no mint proofs."));
    }

    let proof_sum: u64 = public_data
        .entries
        .iter()
        .flat_map(|e| e.proofs.iter())
        .map(|p| p.amount)
        .sum();
    let expected_total = if public_data.face_value_sats > 0 {
        public_data.face_value_sats
    } else {
        proof_sum
    };

    for entry in &public_data.entries {
        state.ensure_mint(&entry.mint);
    }

    let tx_id = format!("tx_redeem_{}", uuid::Uuid::new_v4());
    let pending_tx = Transaction {
        id: tx_id.clone(),
        tx_type: TransactionType::Redeem(ecash_core::types::RedeemTransactionData {
            public_data: public_data.clone(),
            master_seed_hex: master_seed_hex.to_string(),
            external_invoice: "Saved Note (Pending Claim)".to_string(),
            claim_deferred: true,
            claimed_mints: Vec::new(),
            claimed_amount_sats: 0,
        }),
        amount: expected_total,
        fee: 0,
        status: TransactionStatus::Pending,
        timestamp: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs(),
        mint_url: "Local Wallet".to_string(),
    };
    state.transactions.push(pending_tx);
    state.normalize_proofs_for_persistence();
    state.save_encrypted(wallet_path, passphrase)?;

    Ok(tx_id)
}

/// Claim a previously saved or partially claimed physical note by its pending transaction ID.
pub async fn claim_saved_note(
    state: &mut WalletState,
    wallet_path: &PathBuf,
    passphrase: &str,
    tx_id: &str,
) -> Result<DirectRedeemOutcome> {
    let (public_data, master_seed_hex) = state
        .transactions
        .iter()
        .find(|t| t.id == tx_id)
        .and_then(|t| match (&t.tx_type, &t.status) {
            (TransactionType::Redeem(r), TransactionStatus::Pending) => {
                Some((r.public_data.clone(), r.master_seed_hex.clone()))
            }
            _ => None,
        })
        .ok_or_else(|| anyhow!("Saved note transaction not found or already settled."))?;

    redeem_direct_note_with_tx(
        state,
        wallet_path,
        passphrase,
        Some(tx_id.to_string()),
        &public_data,
        &master_seed_hex,
    )
    .await
}

/// Resilient direct-to-wallet note sweep that credits every reachable mint immediately
/// and preserves any temporarily unreachable mints in a pending transaction for retry.
pub async fn redeem_direct_note_resilient(
    state: &mut WalletState,
    wallet_path: &PathBuf,
    passphrase: &str,
    public_data: &ecash_core::types::PublicNoteData,
    master_seed_hex: &str,
) -> Result<DirectRedeemOutcome> {
    let existing_pending_id = state.transactions.iter().find_map(|t| {
        if let TransactionType::Redeem(r) = &t.tx_type {
            if r.public_data.validation_hash == public_data.validation_hash
                && t.status == TransactionStatus::Pending
                && (r.claim_deferred
                    || r.external_invoice.is_empty()
                    || r.external_invoice == "Direct Wallet Redeem")
            {
                return Some(t.id.clone());
            }
        }
        None
    });

    redeem_direct_note_with_tx(
        state,
        wallet_path,
        passphrase,
        existing_pending_id,
        public_data,
        master_seed_hex,
    )
    .await
}

pub async fn redeem_direct_note(
    state: &mut WalletState,
    wallet_path: &PathBuf,
    passphrase: &str,
    public_data: &ecash_core::types::PublicNoteData,
    master_seed_hex: &str,
) -> Result<u64> {
    let outcome =
        redeem_direct_note_resilient(state, wallet_path, passphrase, public_data, master_seed_hex)
            .await?;
    if outcome.credited_sats == 0 && !outcome.failed_mints.is_empty() {
        let first = &outcome.failed_mints[0];
        return Err(anyhow!(
            "Failed to receive ecash from {}: {}",
            first.mint_url,
            first.reason
        ));
    }
    Ok(outcome.credited_sats)
}

async fn redeem_direct_note_with_tx(
    state: &mut WalletState,
    wallet_path: &PathBuf,
    passphrase: &str,
    existing_tx_id: Option<String>,
    public_data: &ecash_core::types::PublicNoteData,
    master_seed_hex: &str,
) -> Result<DirectRedeemOutcome> {
    // 0. Check idempotency
    if state.transactions.iter().any(|t| {
        if let TransactionType::Redeem(r) = &t.tx_type {
            r.public_data.validation_hash == public_data.validation_hash
                && t.status == TransactionStatus::Success
        } else {
            false
        }
    }) {
        return Err(anyhow!(
            "This note has already been redeemed into your wallet."
        ));
    }

    // 0a. Pre-flight P2PK authorization check before touching any mint or mutating wallet state
    crate::p2pk::ensure_lock_spendable(
        public_data.p2pk_lock.as_ref(),
        state.get_nostr_privkey(),
        crate::p2pk::current_unix_secs(),
    )?;

    if public_data.entries.is_empty() {
        return Err(anyhow!("Empty token"));
    }

    // 0b. Verify full multi-mint note integrity hash before per-mint reconstruction
    let expected_hash = ecash_core::dhke::compute_note_validation_hash(
        &public_data.entries,
        public_data.p2pk_lock.as_ref(),
    );
    if !public_data.validation_hash.is_empty() && expected_hash != public_data.validation_hash {
        return Err(anyhow!(
            "Incorrect scratch-off secret! The reconstructed note does not match the physical note."
        ));
    }

    // 1. Register all note mints AND persist/reuse a Pending Redeem transaction BEFORE swapping
    let mut expected_total: u64 = 0;
    for entry in &public_data.entries {
        state.ensure_mint(&entry.mint);
        expected_total =
            expected_total.saturating_add(entry.proofs.iter().map(|p| p.amount).sum::<u64>());
    }

    let (tx_id, mut claimed_mints, mut total_amount) = if let Some(id) = existing_tx_id {
        let mut prior_mints = Vec::new();
        let mut prior_amount = 0u64;
        if let Some(tx) = state.transactions.iter_mut().find(|t| t.id == id) {
            if let TransactionType::Redeem(r) = &mut tx.tx_type {
                r.claim_deferred = false;
                r.external_invoice = "Direct Wallet Redeem".to_string();
                prior_mints = r.claimed_mints.clone();
                prior_amount = r.claimed_amount_sats;
            }
            tx.amount = expected_total;
        }
        (id, prior_mints, prior_amount)
    } else {
        let new_id = format!("tx_redeem_{}", uuid::Uuid::new_v4());
        let pending_tx = Transaction {
            id: new_id.clone(),
            tx_type: TransactionType::Redeem(ecash_core::types::RedeemTransactionData {
                public_data: public_data.clone(),
                master_seed_hex: master_seed_hex.to_string(),
                external_invoice: "Direct Wallet Redeem".to_string(),
                claim_deferred: false,
                claimed_mints: Vec::new(),
                claimed_amount_sats: 0,
            }),
            amount: expected_total,
            fee: 0,
            status: TransactionStatus::Pending,
            timestamp: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs(),
            mint_url: "Local Wallet".to_string(),
        };
        state.transactions.push(pending_tx);
        (new_id, Vec::new(), 0u64)
    };
    state.normalize_proofs_for_persistence();
    state.save_encrypted(wallet_path, passphrase)?;

    let mut failed_mints: Vec<MintRedeemFailure> = Vec::new();
    let mut remaining_sats: u64 = 0;

    // 2. Reconstruct note proofs and fetch active keysets concurrently across all unclaimed mints
    // so one offline mint never blocks healthy mints.
    let unclaimed_entries: Vec<_> = public_data
        .entries
        .iter()
        .filter(|e| !e.proofs.is_empty() && !claimed_mints.contains(&e.mint))
        .collect();

    let recon_futures = unclaimed_entries.into_iter().map(|public_entry| {
        let mint_url = public_entry.mint.clone();
        let mint_amt: u64 = public_entry.proofs.iter().map(|p| p.amount).sum();
        let single_entries = vec![public_entry.clone()];
        let single_hash = ecash_core::dhke::compute_note_validation_hash(
            &single_entries,
            public_data.p2pk_lock.as_ref(),
        );
        let single_mint_public = ecash_core::types::PublicNoteData {
            entries: single_entries,
            validation_hash: single_hash,
            face_value_sats: mint_amt,
            p2pk_lock: public_data.p2pk_lock.clone(),
            issuer_attestation: None,
        };
        let seed_hex = master_seed_hex.to_string();
        async move {
            let reconstructed = crate::melt::reconstruct_token(&single_mint_public, &seed_hex).await;
            let proofs = match reconstructed {
                Ok(mut token) => match token.token.pop() {
                    Some(entry) if !entry.proofs.is_empty() => entry.proofs,
                    _ => return (mint_url, mint_amt, Ok(None)),
                },
                Err(e) => return (mint_url, mint_amt, Err(e)),
            };
            let client = MintClient::new(&mint_url);
            let all_keysets = client.fetch_keysets().await.unwrap_or_default();
            let keyset = match client.resolve_active_keyset(&all_keysets).await {
                Ok(ks) => ks,
                Err(e) => return (mint_url, mint_amt, Err(e)),
            };
            (mint_url, mint_amt, Ok(Some((proofs, keyset, all_keysets))))
        }
    });

    struct PreparedRedeemSwap {
        mint_url: String,
        mint_amt: u64,
        proofs: Vec<ecash_core::types::Proof>,
        keyset: crate::client::KeysetInfo,
        all_keysets: Vec<crate::client::KeysetSummary>,
        input_json: Vec<serde_json::Value>,
        output_json: Vec<serde_json::Value>,
        sessions: Vec<(u64, ecash_core::dhke::BlindingSession, u64)>,
        pre_swap_idx: u64,
        desired_amounts: Vec<u64>,
    }

    let recon_results = futures::future::join_all(recon_futures).await;
    state.advance_derivation_index_past_proofs();
    let mut deriv = TokenDerivation::from_hex(&state.seed_hex)?;
    deriv.index = state.derivation_index;
    let now_secs = crate::p2pk::current_unix_secs();

    let mut prepared_redeems = Vec::new();
    for (mint_url, mint_amt, res) in recon_results {
        match res {
            Ok(None) => continue,
            Err(e) => {
                let err_msg = e.to_string();
                let is_secret_mismatch = err_msg.contains("Incorrect scratch-off secret")
                    || err_msg.contains("P2PK lock mismatch");
                if is_secret_mismatch {
                    return Err(e);
                }
                tracing::warn!(
                    "Mint {} unreachable while reconstructing note proofs ({}); continuing with other mints.",
                    mint_url,
                    err_msg
                );
                remaining_sats = remaining_sats.saturating_add(mint_amt);
                failed_mints.push(MintRedeemFailure {
                    mint_url,
                    amount_sats: mint_amt,
                    reason: err_msg,
                    retryable: true,
                });
            }
            Ok(Some((mut proofs, keyset, all_keysets))) => {
                // Expand truncated v2 keyset IDs before fee calculation and submission.
                for p in &mut proofs {
                    if p.id.starts_with("01") && p.id.len() < 66 {
                        if let Some(m) = all_keysets.iter().find(|ks| ks.id.starts_with(&p.id)) {
                            p.id = m.id.clone();
                        } else if keyset.id.starts_with(&p.id) {
                            p.id = keyset.id.clone();
                        }
                    } else if p.id.len() < 16 {
                        if let Some(m) = all_keysets.iter().find(|ks| ks.id.starts_with(&p.id)) {
                            p.id = m.id.clone();
                        }
                    }
                }

                if let Err(e) = crate::p2pk::sign_p2pk_proofs(
                    &mut proofs,
                    state.get_nostr_privkey(),
                    now_secs,
                ) {
                    return Err(e);
                }

                let fee = crate::client::calculate_input_fee(&proofs, &all_keysets);
                let total_input: u64 = proofs.iter().map(|p| p.amount).sum();
                let max_output = total_input.saturating_sub(fee);
                if max_output == 0 {
                    failed_mints.push(MintRedeemFailure {
                        mint_url,
                        amount_sats: mint_amt,
                        reason: format!(
                            "Input proofs ({total_input} sats) cannot cover mint fee ({fee} sats)"
                        ),
                        retryable: false,
                    });
                    continue;
                }

                let desired_amounts = ecash_core::types::split_into_powers_of_2(max_output);
                let mut input_json = Vec::with_capacity(proofs.len());
                for p in &proofs {
                    let mut val = serde_json::to_value(p)?;
                    if let Some(obj) = val.as_object_mut() {
                        obj.remove("derivation_index");
                        obj.remove("B_");
                        obj.remove("C_");
                        obj.remove("dleq");
                    }
                    input_json.push(val);
                }

                let pre_swap_idx = deriv.index;
                let mut output_json = Vec::with_capacity(desired_amounts.len());
                let mut sessions = Vec::with_capacity(desired_amounts.len());
                for &amt in &desired_amounts {
                    let index = deriv.index;
                    let sess = deriv.next_session();
                    output_json.push(serde_json::json!({
                        "amount": amt,
                        "id": keyset.id,
                        "B_": sess.b_prime_hex()
                    }));
                    sessions.push((amt, sess, index));
                }

                prepared_redeems.push(PreparedRedeemSwap {
                    mint_url,
                    mint_amt,
                    proofs,
                    keyset,
                    all_keysets,
                    input_json,
                    output_json,
                    sessions,
                    pre_swap_idx,
                    desired_amounts,
                });
            }
        }
    }

    // Persist pending redeem tx + all disjoint reserved derivation indices in ONE pre-swap save.
    if !prepared_redeems.is_empty() {
        state.derivation_index = deriv.index;
        state.normalize_proofs_for_persistence();
        state.save_encrypted(wallet_path, passphrase)?;
    }

    // 3. Execute all mint swaps concurrently.
    let swap_futures = prepared_redeems.iter().map(|prep| {
        let mint_url = prep.mint_url.clone();
        let input_json = prep.input_json.clone();
        let output_json = prep.output_json.clone();
        async move {
            let client = MintClient::new(&mint_url);
            client.swap_tokens(input_json, output_json).await
        }
    });
    let swap_results = futures::future::join_all(swap_futures).await;

    for (prep, swap_res) in prepared_redeems.into_iter().zip(swap_results.into_iter()) {
        let mint_url = prep.mint_url;
        let mint_amt = prep.mint_amt;

        let new_proofs_res: Result<Vec<ecash_core::types::Proof>> = match swap_res {
            Ok(sigs) => {
                if sigs.len() != prep.sessions.len() {
                    Err(anyhow!(
                        "Mint returned {} signatures, expected {}",
                        sigs.len(),
                        prep.sessions.len()
                    ))
                } else {
                    let client = MintClient::new(&mint_url);
                    let mut unblinded = Vec::with_capacity(sigs.len());
                    let mut err = None;
                    for (i, sig_val) in sigs.iter().enumerate() {
                        let res = async {
                            let amt = sig_val["amount"]
                                .as_u64()
                                .ok_or_else(|| anyhow!("Mint signature missing amount"))?;
                            let sig_id = sig_val["id"]
                                .as_str()
                                .ok_or_else(|| anyhow!("Mint signature missing id"))?
                                .to_string();
                            let c_prime_str = sig_val["C_"]
                                .as_str()
                                .ok_or_else(|| anyhow!("Mint signature missing C_"))?;
                            let c_prime = point_from_hex(c_prime_str)?;
                            let mint_pk_hex = match prep.keyset.keys.get(&amt) {
                                Some(k) => k.clone(),
                                None => {
                                    let fallback_ks = client.fetch_keyset_by_id(&sig_id).await?;
                                    fallback_ks
                                        .keys
                                        .get(&amt)
                                        .cloned()
                                        .ok_or_else(|| anyhow!("Unknown amount {} in keyset", amt))?
                                }
                            };
                            let mint_pk = point_from_hex(&mint_pk_hex)?;
                            let (_, ref sess, idx) = prep.sessions[i];
                            let dleq = crate::melt::parse_dleq(sig_val);
                            let mut proof = sess.unblind(&c_prime, &mint_pk, amt, &sig_id, dleq);
                            proof.derivation_index = idx;
                            Ok::<_, anyhow::Error>(proof)
                        }
                        .await;
                        match res {
                            Ok(proof) => unblinded.push(proof),
                            Err(e) => {
                                err = Some(e);
                                break;
                            }
                        }
                    }
                    match err {
                        Some(e) => Err(e),
                        None => Ok(unblinded),
                    }
                }
            }
            Err(e) => {
                let err_lower = e.to_string().to_lowercase();
                if err_lower.contains("already signed")
                    || err_lower.contains("already been signed")
                    || err_lower.contains("already exists")
                    || err_lower.contains("outputs already")
                {
                    // Rare output-index collision: fall back to the retrying swap helper.
                    state.derivation_index += 25;
                    crate::swap::swap_proofs_uncommitted_with_precomputed(
                        state,
                        wallet_path,
                        passphrase,
                        &mint_url,
                        prep.proofs,
                        prep.desired_amounts,
                        vec![],
                        None,
                        crate::swap::SwapPrecomputed {
                            keyset: Some(prep.keyset),
                            all_keysets: Some(prep.all_keysets),
                            pre_reserved_derivation: None,
                        },
                    )
                    .await
                } else {
                    Err(e)
                }
            }
        };

        match new_proofs_res {
            Ok(new_proofs) => {
                let rec_amt: u64 = new_proofs.iter().map(|x| x.amount).sum();
                total_amount = total_amount.saturating_add(rec_amt);
                claimed_mints.push(mint_url.clone());

                state
                    .proofs
                    .entry(mint_url.clone())
                    .or_default()
                    .extend(new_proofs);
                state.ensure_mint(&mint_url);
                if let Some(tx) = state.transactions.iter_mut().find(|t| t.id == tx_id) {
                    if let TransactionType::Redeem(r) = &mut tx.tx_type {
                        r.claimed_mints = claimed_mints.clone();
                        r.claimed_amount_sats = total_amount;
                    }
                }
            }
            Err(e) => {
                let err_msg = e.to_string();
                if err_msg.to_lowercase().contains("already spent") {
                    let start_idx = prep.pre_swap_idx.saturating_sub(30);
                    let end_idx = state.derivation_index + 10;
                    if let Ok(restored) = crate::restore::restore_from_mints_range(
                        state,
                        wallet_path,
                        passphrase,
                        vec![mint_url.clone()],
                        start_idx,
                        end_idx,
                        None,
                    )
                    .await
                    {
                        if restored > 0 {
                            total_amount = total_amount.saturating_add(restored);
                            claimed_mints.push(mint_url.clone());
                            if let Some(tx) = state.transactions.iter_mut().find(|t| t.id == tx_id)
                            {
                                if let TransactionType::Redeem(r) = &mut tx.tx_type {
                                    r.claimed_mints = claimed_mints.clone();
                                    r.claimed_amount_sats = total_amount;
                                }
                            }
                            continue;
                        }
                    }
                    tracing::warn!("The tokens on {} are already spent. Skipping.", mint_url);
                    failed_mints.push(MintRedeemFailure {
                        mint_url,
                        amount_sats: mint_amt,
                        reason: "Tokens already spent".to_string(),
                        retryable: false,
                    });
                    continue;
                }

                // Network / server error: keep proofs queued in this Pending tx and continue
                tracing::warn!(
                    "Mint {} unreachable during direct note redeem ({}); continuing with other mints.",
                    mint_url,
                    err_msg
                );
                remaining_sats = remaining_sats.saturating_add(mint_amt);
                failed_mints.push(MintRedeemFailure {
                    mint_url,
                    amount_sats: mint_amt,
                    reason: err_msg,
                    retryable: true,
                });
            }
        }
    }

    let has_retryable = failed_mints.iter().any(|f| f.retryable);

    if total_amount == 0 && !has_retryable {
        if let Some(tx) = state.transactions.iter_mut().find(|t| t.id == tx_id) {
            tx.status = TransactionStatus::Failed;
        }
        state.normalize_proofs_for_persistence();
        state.save_encrypted(wallet_path, passphrase)?;
        return Err(anyhow!(
            "This note has already been redeemed. The tokens are already spent."
        ));
    }

    let status_str = if !has_retryable {
        if let Some(tx) = state.transactions.iter_mut().find(|t| t.id == tx_id) {
            tx.amount = total_amount;
            tx.status = TransactionStatus::Success;
            if let TransactionType::Redeem(r) = &mut tx.tx_type {
                r.claimed_mints = claimed_mints.clone();
                r.claimed_amount_sats = total_amount;
            }
        }
        "complete"
    } else if total_amount > 0 {
        if let Some(tx) = state.transactions.iter_mut().find(|t| t.id == tx_id) {
            tx.status = TransactionStatus::Pending;
            if let TransactionType::Redeem(r) = &mut tx.tx_type {
                r.claimed_mints = claimed_mints.clone();
                r.claimed_amount_sats = total_amount;
            }
        }
        "partial"
    } else {
        "pending"
    };

    state.normalize_proofs_for_persistence();
    state.save_encrypted(wallet_path, passphrase)?;

    Ok(DirectRedeemOutcome {
        tx_id,
        status: status_str.to_string(),
        credited_sats: total_amount,
        remaining_sats,
        claimed_mints,
        failed_mints,
    })
}

#[cfg(test)]
mod saved_note_tests {
    use super::*;
    use ecash_core::types::{PublicNoteData, PublicProof, PublicTokenEntry};

    fn sample_public_note(validation_hash: &str) -> PublicNoteData {
        PublicNoteData {
            entries: vec![PublicTokenEntry {
                mint: "https://mint.example".to_string(),
                proofs: vec![PublicProof {
                    amount: 500,
                    id: "009a1f293253e41e".to_string(),
                    c: "02".to_string() + &"11".repeat(32),
                    c_prime: None,
                    b_prime: None,
                    witness: None,
                    dleq: None,
                    y: Some("02".to_string() + &"22".repeat(32)),
                    derivation_index: 0,
                }],
            }],
            validation_hash: validation_hash.to_string(),
            face_value_sats: 500,
            p2pk_lock: None,
            issuer_attestation: None,
        }
    }

    #[test]
    fn save_note_for_later_persists_deferred_tx_idempotently_without_crediting_balance() {
        let mut state = WalletState::new("11".repeat(32), None);
        let path = std::env::temp_dir().join(format!(
            "bitnotes_saved_note_{}.json",
            uuid::Uuid::new_v4()
        ));
        let note = sample_public_note("abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234");

        let first_id = save_note_for_later(&mut state, &path, "pass", &note, &"22".repeat(32))
            .expect("first save should succeed");
        let second_id = save_note_for_later(&mut state, &path, "pass", &note, &"22".repeat(32))
            .expect("duplicate save should be idempotent");

        assert_eq!(first_id, second_id);
        assert_eq!(state.transactions.len(), 1);
        assert_eq!(state.transactions[0].status, TransactionStatus::Pending);
        assert_eq!(state.transactions[0].amount, 500);
        assert!(state.proofs.values().all(|v| v.is_empty()));

        let loaded = WalletState::load_encrypted(&path, "pass").expect("wallet should reload");
        assert_eq!(loaded.transactions.len(), 1);
        match &loaded.transactions[0].tx_type {
            TransactionType::Redeem(r) => {
                assert!(r.claim_deferred);
                assert!(r.claimed_mints.is_empty());
            }
            other => panic!("expected Redeem tx, got {:?}", other),
        }

        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn save_note_for_later_rejects_unauthorized_p2pk_note() {
        let mut state = WalletState::new("11".repeat(32), None);
        let path = std::env::temp_dir().join(format!(
            "bitnotes_saved_note_p2pk_{}.json",
            uuid::Uuid::new_v4()
        ));
        let mut note = sample_public_note("beef1234beef1234beef1234beef1234beef1234beef1234beef1234beef1234");
        note.p2pk_lock = Some(ecash_core::p2pk::P2pkLock {
            pubkey: "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798".to_string(),
            extra_pubkeys: Vec::new(),
            n_sigs: 1,
            locktime: None,
            refund_pubkeys: Vec::new(),
        });

        let err = save_note_for_later(&mut state, &path, "pass", &note, &"22".repeat(32))
            .expect_err("unauthorized P2PK note should be rejected");
        assert!(!err.to_string().is_empty());
        assert!(state.transactions.is_empty());
        let _ = std::fs::remove_file(&path);
    }

    #[tokio::test]
    async fn partial_direct_redeem_skips_claimed_mints_and_keeps_offline_mint_pending() {
        let mut state = WalletState::new("11".repeat(32), None);
        let path = std::env::temp_dir().join(format!(
            "bitnotes_partial_redeem_{}.json",
            uuid::Uuid::new_v4()
        ));
        let entries = vec![
            PublicTokenEntry {
                mint: "https://mint-a.example".to_string(),
                proofs: vec![PublicProof {
                    amount: 400,
                    id: "009a1f293253e41e".to_string(),
                    c: "02".to_string() + &"11".repeat(32),
                    c_prime: None,
                    b_prime: None,
                    witness: None,
                    dleq: None,
                    y: Some("02".to_string() + &"22".repeat(32)),
                    derivation_index: 0,
                }],
            },
            PublicTokenEntry {
                mint: "http://127.0.0.1:1".to_string(),
                proofs: vec![PublicProof {
                    amount: 300,
                    id: "009a1f293253e41e".to_string(),
                    c: "02".to_string() + &"33".repeat(32),
                    c_prime: None,
                    b_prime: None,
                    witness: None,
                    dleq: None,
                    y: Some("02".to_string() + &"44".repeat(32)),
                    derivation_index: 1,
                }],
            },
        ];
        let validation_hash = ecash_core::dhke::compute_note_validation_hash(&entries, None);
        let public_data = PublicNoteData {
            entries,
            validation_hash,
            face_value_sats: 700,
            p2pk_lock: None,
            issuer_attestation: None,
        };

        // Pre-seed a pending partial transaction where Mint A was already claimed
        state.transactions.push(Transaction {
            id: "tx_partial_1".to_string(),
            tx_type: TransactionType::Redeem(ecash_core::types::RedeemTransactionData {
                public_data: public_data.clone(),
                master_seed_hex: "22".repeat(32),
                external_invoice: "Direct Wallet Redeem".to_string(),
                claim_deferred: false,
                claimed_mints: vec!["https://mint-a.example".to_string()],
                claimed_amount_sats: 400,
            }),
            amount: 700,
            fee: 0,
            status: TransactionStatus::Pending,
            timestamp: 1_700_000_000,
            mint_url: "Local Wallet".to_string(),
        });

        let outcome = claim_saved_note(&mut state, &path, "pass", "tx_partial_1")
            .await
            .expect("partial retry should succeed without aborting");

        assert_eq!(outcome.tx_id, "tx_partial_1");
        assert_eq!(outcome.status, "partial");
        assert_eq!(outcome.credited_sats, 400);
        assert_eq!(outcome.remaining_sats, 300);
        assert_eq!(outcome.claimed_mints, vec!["https://mint-a.example".to_string()]);
        assert_eq!(outcome.failed_mints.len(), 1);
        assert_eq!(outcome.failed_mints[0].mint_url, "http://127.0.0.1:1");
        assert!(outcome.failed_mints[0].retryable);
        assert_eq!(state.transactions[0].status, TransactionStatus::Pending);

        let _ = std::fs::remove_file(&path);
    }
}
