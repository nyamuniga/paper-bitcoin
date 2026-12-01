use anyhow::{anyhow, Result};
use ecash_core::{
    dhke::point_from_hex,
    types::{PhysicalNote, TokenEntry, PublicNoteData, PrivateNoteData, Transaction, TransactionType, IssueTransactionData, TransactionStatus},
    derivation::TokenDerivation,
};
use crate::{
    state::WalletState,
    client::MintClient,
};
use std::path::PathBuf;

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
    let validated_lock = match p2pk_lock {
        Some(lock) => Some(lock.validated().map_err(|e| anyhow!("{}", e))?),
        None => None,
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
    if let Err(e) = ecash_core::compact::check_note_qr_capacity(
        &mint_url_refs,
        estimated_proof_count,
        validated_lock.as_ref(),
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

    // 2. Deterministically derive note master seed from wallet seed so mnemonic recovery covers notes
    let note_seed_hex = state.next_note_seed_hex()?;
    let mut note_deriv = TokenDerivation::from_hex(&note_seed_hex)?;
    let total_sats = allocations.iter().map(|a| a.1).sum();

    let mut allocs = Vec::new();
    for (m, a) in allocations { allocs.push((m.to_string(), *a)); }

    // Record the pending issue tx
    let tx_id = format!("tx_issue_{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis());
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
        }),
        amount: total_sats,
        fee: 0,
        status: TransactionStatus::Pending,
        timestamp: std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs(),
        mint_url: "Local Wallet".to_string(),
    };
    state.transactions.push(pending_tx);
    state.normalize_proofs_for_persistence();
    state.save_encrypted(wallet_path, passphrase)?;

    let mut entries = Vec::new();
    let mut public_entries = Vec::new();
    let mut total_swap_fee: u64 = 0;

    // 3. For each mint allocation, perform a swap to get fresh tokens
    for (mint_url, amt) in allocations {
        let client = MintClient::new(*mint_url);
        let keyset = client.fetch_keyset().await.map_err(|e| {
            if entries.is_empty() {
                if let Some(tx) = state.transactions.iter_mut().find(|t| t.id == tx_id) { tx.status = TransactionStatus::Failed; }
                state.normalize_proofs_for_persistence();
                if let Err(save_err) = state.save_encrypted(wallet_path, passphrase) {
                    return anyhow!("Failed to fetch keyset: {}. Also failed to save status: {save_err:#}", e);
                }
            }
            anyhow!("Failed to fetch keyset: {}", e)
        })?;
        
        let all_keysets = client.fetch_keysets().await.unwrap_or_default();
        
        // Find inputs to melt
        let mut sorted_proofs = state.proofs.get(*mint_url).unwrap().clone();
        sorted_proofs.sort_by_key(|p| p.amount);
        
        let mut selected_for_swap = Vec::new();
        let mut swap_total = 0;
        for p in &sorted_proofs {
            selected_for_swap.push(p.clone());
            swap_total += p.amount;
            let fee = crate::client::calculate_input_fee(&selected_for_swap, &all_keysets);
            if swap_total >= *amt + fee { break; }
        }

        let fee = crate::client::calculate_input_fee(&selected_for_swap, &all_keysets);
        if swap_total < *amt + fee {
            if entries.is_empty() {
                if let Some(tx) = state.transactions.iter_mut().find(|t| t.id == tx_id) {
                    tx.status = TransactionStatus::Failed;
                }
                state.normalize_proofs_for_persistence();
                let _ = state.save_encrypted(wallet_path, passphrase);
            }
            return Err(anyhow!("Insufficient balance on {}. Need {} sats (including {} sats mint fee), have {} sats", mint_url, *amt + fee, fee, swap_total));
        }
        total_swap_fee = total_swap_fee.saturating_add(fee);

        let change_amount = swap_total - amt - fee;
        let desired_denoms = ecash_core::types::split_into_powers_of_2(*amt);
        let change_denoms = ecash_core::types::split_into_powers_of_2(change_amount);

        crate::p2pk::sign_p2pk_proofs(
            &mut selected_for_swap,
            state.get_nostr_privkey(),
            crate::p2pk::current_unix_secs(),
        )?;

        let mut input_json = Vec::new();
        let mut input_secrets = std::collections::HashSet::new();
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

        // Setup outputs
        let mut output_json = Vec::new();
        let mut sessions = Vec::new(); // (amount, session, idx, is_desired)
        
        // Desired amounts (use note_deriv; P2PK-locked when lock is enabled)
        for &d_amt in &desired_denoms {
            let index = note_deriv.index;
            let sess = match &validated_lock {
                Some(lock) => note_deriv.next_p2pk_session(lock),
                None => note_deriv.next_session(),
            };
            output_json.push(serde_json::json!({"amount": d_amt, "id": keyset.id, "B_": sess.b_prime_hex()}));
            sessions.push((d_amt, sess, index, true));
        }

        // Change amounts (use wallet deriv)
        let mut wallet_deriv = TokenDerivation::from_hex(&state.seed_hex)?;
        wallet_deriv.index = state.derivation_index;
        for &c_amt in &change_denoms {
            let index = wallet_deriv.index;
            let sess = wallet_deriv.next_session();
            output_json.push(serde_json::json!({"amount": c_amt, "id": keyset.id, "B_": sess.b_prime_hex()}));
            sessions.push((c_amt, sess, index, false));
        }
        
        state.derivation_index = wallet_deriv.index;
        state.normalize_proofs_for_persistence();
        state.save_encrypted(wallet_path, passphrase)?;

        // Call swap
        let sigs_result = client.swap_tokens(input_json, output_json).await;
        let sigs = match sigs_result {
            Ok(s) => s,
            Err(e) => {
                // Network error mid-loop. It's pending. Keep pending and abort.
                // The user can recover via history.
                return Err(anyhow!("Network error during swap with {}: {}. Transaction is pending.", mint_url, e));
            }
        };

        if sigs.len() != sessions.len() {
            return Err(anyhow!("Mint {} returned {} signatures, expected {}", mint_url, sigs.len(), sessions.len()));
        }

        let mut desired_proofs = Vec::new();
        let mut change_proofs = Vec::new();

        for (i, sig_val) in sigs.iter().enumerate() {
            let s_amt = sig_val["amount"].as_u64().ok_or_else(|| anyhow!("Missing amount in swap signature"))?;
            let sig_id = sig_val["id"].as_str().ok_or_else(|| anyhow!("Missing keyset id in swap signature"))?.to_string();
            let c_prime_str = sig_val["C_"].as_str().ok_or_else(|| anyhow!("Missing C_ in swap signature"))?;
            let c_prime = point_from_hex(c_prime_str)?;
            let mint_pk_str = keyset.keys.get(&s_amt).ok_or_else(|| anyhow!("Unknown amount {} in keyset", s_amt))?;
            let mint_pk = point_from_hex(mint_pk_str)?;
            
            let (_, ref sess, idx, is_desired) = sessions[i];
            let dleq = crate::melt::parse_dleq(sig_val);
            let mut proof = sess.unblind(&c_prime, &mint_pk, s_amt, &sig_id, dleq);
            proof.derivation_index = idx;

            if is_desired {
                desired_proofs.push(proof);
            } else {
                change_proofs.push(proof);
            }
        }

        // Update state
        if let Some(mint_proofs) = state.proofs.get_mut(*mint_url) {
            mint_proofs.retain(|p| !input_secrets.contains(&p.secret));
            mint_proofs.extend(change_proofs);
        }
        
        state.normalize_proofs_for_persistence();
        state.save_encrypted(wallet_path, passphrase)?;

        let token_entry = TokenEntry { mint: mint_url.to_string(), proofs: desired_proofs };
        public_entries.push(token_entry.to_public());
        entries.push(token_entry);
    }

    let validation_hash =
        ecash_core::dhke::compute_note_validation_hash(&public_entries, validated_lock.as_ref());
    let serial = crate::serial_from_hash(&validation_hash);

    let block_height = crate::get_block_height().await;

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

pub async fn redeem_direct_note(
    state: &mut WalletState,
    wallet_path: &PathBuf,
    passphrase: &str,
    public_data: &ecash_core::types::PublicNoteData,
    master_seed_hex: &str,
) -> Result<u64> {
    // 0. Check idempotency
    if state.transactions.iter().any(|t| {
        if let TransactionType::Redeem(r) = &t.tx_type {
            r.public_data.validation_hash == public_data.validation_hash && t.status == TransactionStatus::Success
        } else {
            false
        }
    }) {
        return Err(anyhow!("This note has already been redeemed into your wallet."));
    }

    // 0a. Pre-flight P2PK authorization check before touching any mint or mutating wallet state
    crate::p2pk::ensure_lock_spendable(
        public_data.p2pk_lock.as_ref(),
        state.get_nostr_privkey(),
        crate::p2pk::current_unix_secs(),
    )?;

    // 0b. Pre-flight check online spend status
    if let Ok(ecash_verifier::SpentStatus::Spent) = ecash_verifier::OfflineVerifier::check_spend_state(public_data).await {
        return Err(anyhow!("This note has already been redeemed. The tokens are already spent."));
    }

    // 1. Reconstruct token from note
    let token = crate::melt::reconstruct_token(public_data, master_seed_hex).await?;
    if token.token.is_empty() {
        return Err(anyhow!("Empty token"));
    }

    // 1b. Register all note mints AND persist a Pending Redeem transaction BEFORE swapping
    // so crashes mid-swap are visible in History and recoverable via Clean Wallet / NUT-13 restore.
    let mut expected_total: u64 = 0;
    for entry in &token.token {
        state.ensure_mint(&entry.mint);
        expected_total = expected_total.saturating_add(entry.proofs.iter().map(|p| p.amount).sum::<u64>());
    }
    let tx_id = format!("tx_redeem_{}", uuid::Uuid::new_v4());
    let pending_tx = Transaction {
        id: tx_id.clone(),
        tx_type: TransactionType::Redeem(ecash_core::types::RedeemTransactionData {
            public_data: public_data.clone(),
            master_seed_hex: master_seed_hex.to_string(),
            external_invoice: "Direct Wallet Redeem".to_string(),
        }),
        amount: expected_total,
        fee: 0,
        status: TransactionStatus::Pending,
        timestamp: std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs(),
        mint_url: "Local Wallet".to_string(),
    };
    state.transactions.push(pending_tx);
    state.normalize_proofs_for_persistence();
    state.save_encrypted(wallet_path, passphrase)?;

    let mut total_amount = 0;

    // 2. For each mint in the token, perform swap to receive the proofs
    for entry in &token.token {
        let mint_url = &entry.mint;
        let proofs = entry.proofs.clone();
        
        if proofs.is_empty() { continue; }
        
        let mint_amt: u64 = proofs.iter().map(|p| p.amount).sum();
        let pre_swap_idx = state.derivation_index;

        // Perform swap
        let desired_amounts = ecash_core::types::split_into_powers_of_2(mint_amt);
        
        // Use swap_proofs from swap.rs
        let new_proofs = match crate::swap::swap_proofs(
            state,
            wallet_path,
            passphrase,
            mint_url,
            proofs,
            desired_amounts,
            vec![], // no change needed
            None,
        ).await {
            Ok(p) => {
                let rec_amt: u64 = p.iter().map(|x| x.amount).sum();
                total_amount += rec_amt;
                p
            },
            Err(e) => {
                let err_msg = e.to_string();
                if err_msg.to_lowercase().contains("already spent") {
                    // If a previous crash occurred right after the mint signed our swap,
                    // scoped NUT-13 restore recovers the proofs automatically.
                    let start_idx = pre_swap_idx.saturating_sub(30);
                    let end_idx = state.derivation_index + 10;
                    if let Ok(restored) = crate::restore::restore_from_mints_range(
                        state,
                        wallet_path,
                        passphrase,
                        vec![mint_url.clone()],
                        start_idx,
                        end_idx,
                        None,
                    ).await {
                        if restored > 0 {
                            total_amount += restored;
                            continue;
                        }
                    }
                    tracing::warn!("The tokens on {} are already spent. Skipping.", mint_url);
                    continue;
                }
                return Err(anyhow!("Failed to receive ecash from {}: {}", mint_url, e));
            }
        };

        // Add to wallet
        state.proofs.entry(mint_url.clone()).or_default().extend(new_proofs);
        state.ensure_mint(mint_url);
        state.normalize_proofs_for_persistence();
        state.save_encrypted(wallet_path, passphrase)?;
    }

    if total_amount == 0 {
        if let Some(tx) = state.transactions.iter_mut().find(|t| t.id == tx_id) {
            tx.status = TransactionStatus::Failed;
        }
        state.normalize_proofs_for_persistence();
        state.save_encrypted(wallet_path, passphrase)?;
        return Err(anyhow!("This note has already been redeemed. The tokens are already spent."));
    }

    // 3. Finalize transaction
    if let Some(tx) = state.transactions.iter_mut().find(|t| t.id == tx_id) {
        tx.amount = total_amount;
        tx.status = TransactionStatus::Success;
    }
    state.normalize_proofs_for_persistence();
    state.save_encrypted(wallet_path, passphrase)?;

    Ok(total_amount)
}
