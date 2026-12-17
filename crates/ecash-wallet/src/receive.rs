//! Receive orchestration independent of Tauri state; the caller owns exclusive wallet access.

use crate::{
    proof_selection::split_for_pocket_change,
    receive_input::{
        decode_receive_token, prepare_receive_input, validate_receive_constraints_with_decoded,
        DecodedReceiveToken, PreparedReceiveInput,
    },
    swap::{swap_proofs_uncommitted_with_precomputed, SwapPrecomputed},
    WalletState,
};
use anyhow::{anyhow, Result};
use ecash_core::types::{TransactionStatus, TransactionType};
use std::path::PathBuf;

/// The existing receive inputs, shared by the native command and standalone callers.
pub struct ReceiveEcashRequest {
    pub token_string: String,
    pub nostr_key: Option<String>,
    pub expected_mint: Option<String>,
    pub expected_amount: Option<u64>,
    pub expected_invoice_id: Option<String>,
}

/// Receive inputs whose pre-wallet invoice constraints have already been validated.
pub struct ValidatedReceiveRequest {
    request: ReceiveEcashRequest,
    has_invoice: bool,
    predecoded: Option<DecodedReceiveToken>,
}

impl ReceiveEcashRequest {
    /// Run pre-wallet invoice constraint checks before acquiring exclusive wallet access.
    pub fn validate(self) -> Result<ValidatedReceiveRequest> {
        let predecoded = validate_receive_constraints_with_decoded(
            &self.token_string,
            self.expected_mint.as_deref(),
            self.expected_amount,
            self.expected_invoice_id.as_deref(),
        )?
        .map(|(_, decoded)| decoded);
        let has_invoice = predecoded.is_some();
        Ok(ValidatedReceiveRequest {
            request: self,
            has_invoice,
            predecoded,
        })
    }
}

/// Execute under the caller's exclusive wallet access, retained across mint awaits.
/// Runs pre-wallet invoice constraint checks before executing the receive workflow.
pub async fn receive_ecash(
    w_state: &mut WalletState,
    path: &PathBuf,
    passphrase: &str,
    request: ReceiveEcashRequest,
) -> Result<u64> {
    let validated = request.validate()?;
    receive_ecash_validated(w_state, path, passphrase, validated).await
}

/// Execute the wallet-locked receive workflow after pre-wallet constraint validation.
/// Preserves Nostr updates, receipt lookup order, mint fetch policy, pending claim durability,
/// scoped restore on spent ordinary receives and G2 recovery diagnostics.
pub async fn receive_ecash_validated(
    w_state: &mut WalletState,
    path: &PathBuf,
    passphrase: &str,
    validated: ValidatedReceiveRequest,
) -> Result<u64> {
    let ValidatedReceiveRequest {
        request:
            ReceiveEcashRequest {
                token_string,
                nostr_key,
                expected_mint,
                expected_amount,
                expected_invoice_id,
            },
        has_invoice,
        predecoded,
    } = validated;
    let invoice = if has_invoice {
        expected_mint.as_deref().zip(expected_amount)
    } else {
        None
    };

    if let Some(ref key) = nostr_key {
        w_state.set_default_nostr_key(key);
    }

    // Idempotency check: if we already successfully received this exact token, return early
    // (and prune any stale Pending/deferred duplicate for the same token so History stays clean).
    if let Some((success_amount, success_id)) = w_state.transactions.iter().find_map(|tx| {
        if tx.status == TransactionStatus::Success {
            if let TransactionType::ReceiveEcash(ref data) = tx.tx_type {
                if data.token_string == token_string {
                    return Some((tx.amount, tx.id.clone()));
                }
            }
        }
        None
    }) {
        if let Some(tx) = w_state.transactions.iter().find(|t| t.id == success_id) {
            if let TransactionType::ReceiveEcash(ref data) = tx.tx_type {
                if let Some(id) = expected_invoice_id.as_deref() {
                    crate::payment_request::validate_invoice_receipt(
                        data.invoice_id.as_deref(),
                        id,
                    )?;
                }
                if let Some((mint, amount)) = invoice {
                    crate::payment_request::validate_invoice_payment(
                        &tx.mint_url,
                        tx.amount,
                        0,
                        mint,
                        amount,
                    )?;
                }
            }
        }
        let before = w_state.transactions.len();
        w_state.transactions.retain(|tx| {
            !(tx.id != success_id
                && tx.status != TransactionStatus::Success
                && matches!(
                    &tx.tx_type,
                    TransactionType::ReceiveEcash(data) if data.token_string == token_string
                ))
        });
        if w_state.transactions.len() != before {
            w_state.normalize_proofs_for_persistence();
            w_state.save_encrypted(path, passphrase)?;
        }
        return Ok(success_amount);
    }

    if let Some(inv_id) = expected_invoice_id.as_deref() {
        for tx in &w_state.transactions {
            if tx.status == TransactionStatus::Success {
                if let TransactionType::ReceiveEcash(ref data) = tx.tx_type {
                    if data.invoice_id.as_deref() == Some(inv_id) && data.token_string != token_string
                    {
                        return Err(anyhow!(
                            "This invoice has already been paid by another token"
                        ));
                    }
                }
            }
        }
    }

    let decoded = match predecoded {
        Some(d) => d,
        None => decode_receive_token(&token_string)?,
    };
    let incoming_secrets: std::collections::BTreeSet<&str> = decoded
        .input_proofs
        .iter()
        .map(|p| p.secret.as_str())
        .collect();

    // Also detect idempotent re-claims when the same proofs arrive in a different encoding (e.g. cashuA vs cashuB).
    // Pre-filter by normalized mint URL and gross amount so unrelated historical tokens are never decoded.
    if !incoming_secrets.is_empty() {
        let normalized_incoming_mint = crate::state::normalize_mint_url(&decoded.mint_url);
        let matched_success = w_state.transactions.iter().find_map(|tx| {
            if tx.status != TransactionStatus::Success {
                return None;
            }
            let TransactionType::ReceiveEcash(ref data) = tx.tx_type else {
                return None;
            };
            if data.token_string == token_string
                || tx.amount.saturating_add(tx.fee) != decoded.total_amount
                || (tx.mint_url != decoded.mint_url
                    && crate::state::normalize_mint_url(&tx.mint_url) != normalized_incoming_mint)
            {
                return None;
            }
            let prev = decode_receive_token(&data.token_string).ok()?;
            let prev_secrets: std::collections::BTreeSet<&str> =
                prev.input_proofs.iter().map(|p| p.secret.as_str()).collect();
            (prev_secrets == incoming_secrets).then(|| (tx.id.clone(), tx.amount))
        });

        if let Some((success_id, success_amount)) = matched_success {
            if let Some(tx) = w_state.transactions.iter().find(|t| t.id == success_id) {
                if let TransactionType::ReceiveEcash(ref data) = tx.tx_type {
                    if let Some(id) = expected_invoice_id.as_deref() {
                        crate::payment_request::validate_invoice_receipt(
                            data.invoice_id.as_deref(),
                            id,
                        )?;
                    }
                    if let Some((mint, amount)) = invoice {
                        crate::payment_request::validate_invoice_payment(
                            &tx.mint_url,
                            tx.amount,
                            0,
                            mint,
                            amount,
                        )?;
                    }
                }
            }
            let before = w_state.transactions.len();
            w_state.transactions.retain(|tx| {
                if tx.id == success_id || tx.status == TransactionStatus::Success {
                    return true;
                }
                let TransactionType::ReceiveEcash(ref data) = tx.tx_type else {
                    return true;
                };
                if data.token_string == token_string {
                    return false;
                }
                if let Ok(other) = decode_receive_token(&data.token_string) {
                    let other_secrets: std::collections::BTreeSet<&str> = other
                        .input_proofs
                        .iter()
                        .map(|p| p.secret.as_str())
                        .collect();
                    if other_secrets == incoming_secrets {
                        return false;
                    }
                }
                true
            });
            if w_state.transactions.len() != before {
                w_state.normalize_proofs_for_persistence();
                w_state.save_encrypted(path, passphrase)?;
            }
            return Ok(success_amount);
        }
    }

    // Track whether a prior Pending claim attempt already existed for this exact invoice + token
    // (indicating a retry after a crash mid-swap, where scoped NUT-13 restore is safe).
    let had_prior_pending_invoice_attempt = expected_invoice_id.as_deref().is_some_and(|inv_id| {
        w_state.transactions.iter().any(|tx| {
            tx.status == TransactionStatus::Pending
                && matches!(
                    &tx.tx_type,
                    TransactionType::ReceiveEcash(data)
                        if data.invoice_id.as_deref() == Some(inv_id)
                            && data.token_string == token_string
                )
        })
    });

    // Fetch mint metadata at the same point, retaining strict invoice failures.
    let client = crate::client::MintClient::new(&decoded.mint_url);
    let all_keysets = if invoice.is_some() {
        client.fetch_keysets().await?
    } else {
        client.fetch_keysets_cached().await.unwrap_or_default()
    };
    let PreparedReceiveInput {
        mint_url,
        input_proofs,
        net_amount,
        fee,
    } = prepare_receive_input(decoded, &all_keysets, invoice)?;

    let existing_proofs = w_state
        .proofs
        .get(&mint_url)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let desired_amounts = split_for_pocket_change(net_amount, existing_proofs);

    // Reserve deterministic output indices in the same atomic pre-swap save as the pending claim.
    w_state.advance_derivation_index_past_proofs();
    let reserved_start = w_state.derivation_index;
    let reserved_count = desired_amounts.len();
    w_state.derivation_index = reserved_start.saturating_add(reserved_count as u64);

    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let tx_id = crate::deferred_ecash::record_claim_attempt(
        w_state,
        &token_string,
        &mint_url,
        net_amount,
        fee,
        expected_invoice_id,
        now,
    )?;
    w_state.normalize_proofs_for_persistence();
    w_state.save_encrypted(path, passphrase)?;

    // Swap proofs with the mint to re-blind them (prevents sender tracking).
    // Leave the post-swap encrypted save to this function so crediting proofs and
    // marking the transaction Success commit in one single atomic disk write.
    let swap_result = swap_proofs_uncommitted_with_precomputed(
        w_state,
        path,
        passphrase,
        &mint_url,
        input_proofs,
        desired_amounts,
        vec![], // no change needed — we want all of it
        None,
        SwapPrecomputed {
            keyset: None,
            all_keysets: Some(all_keysets),
            pre_reserved_derivation: Some((reserved_start, reserved_count)),
        },
    )
    .await;

    let new_proofs = match swap_result {
        Ok(proofs) => proofs,
        Err(e) => {
            let err_str = e.to_string().to_lowercase();
            let is_spent = err_str.contains("already spent")
                || err_str.contains("token already spent")
                || err_str.contains("already signed")
                || err_str.contains("already issued");

            if is_spent && (invoice.is_none() || had_prior_pending_invoice_attempt) {
                // The input proofs were already swapped (likely by a previous attempt whose
                // response was lost). Try to recover the output proofs via restore.
                println!(
                    "[receive_ecash] Input proofs already spent — attempting scoped restore for {}",
                    mint_url
                );
                let start_idx = w_state.derivation_index.saturating_sub(30);
                let end_idx = w_state.derivation_index + 10;
                let restore_result = crate::restore::restore_from_mints_range(
                    w_state,
                    path,
                    passphrase,
                    vec![mint_url.clone()],
                    start_idx,
                    end_idx,
                    None,
                )
                .await;

                let total_restored = restore_result.unwrap_or(0);
                let covers_invoice = invoice
                    .map(|(_, req_amt)| total_restored >= req_amt)
                    .unwrap_or(total_restored > 0);
                if let Some(tx) = w_state.transactions.iter_mut().find(|t| t.id == tx_id) {
                    if total_restored > 0 && covers_invoice {
                        tx.status = TransactionStatus::Success;
                        tx.amount = total_restored;
                        w_state.normalize_proofs_for_persistence();
                        if let Err(save_error) = w_state.save_encrypted(path, passphrase) {
                            let message = format!(
                                "Recovered {total_restored} sats from spent token, but failed to save wallet state: {save_error:#}. Check History before claiming again."
                            );
                            eprintln!("[receive_ecash] {tx_id}: {message}");
                            return Err(anyhow!(message));
                        }
                        return Ok(total_restored);
                    } else {
                        println!("[receive_ecash] Restore recovered 0 proofs");
                        tx.status = TransactionStatus::Failed;
                        w_state.normalize_proofs_for_persistence();
                        let mut message =
                            "Tokens are already spent and could not be recovered".to_string();
                        if let Err(save_error) = w_state.save_encrypted(path, passphrase) {
                            message.push_str(&format!(
                                " Failed status could not be saved: {save_error:#}."
                            ));
                            eprintln!("[receive_ecash] {tx_id}: {message}");
                        }
                        return Err(anyhow!(message));
                    }
                }
                w_state.normalize_proofs_for_persistence();
                let mut message = format!("Failed to receive ecash: {}", e);
                if let Err(save_error) = w_state.save_encrypted(path, passphrase) {
                    message.push_str(&format!(
                        " Recovery state could not be saved: {save_error:#}."
                    ));
                    eprintln!("[receive_ecash] {tx_id}: {message}");
                }
                return Err(anyhow!(message));
            }

            if let Some(tx) = w_state.transactions.iter_mut().find(|t| t.id == tx_id) {
                tx.status = TransactionStatus::Pending;
            }
            let mut message = format!("Failed to receive ecash: {}", e);
            w_state.normalize_proofs_for_persistence();
            if let Err(save_error) = w_state.save_encrypted(path, passphrase) {
                message.push_str(&format!(
                    " Recovery state could not be saved: {save_error:#}. Outcome remains unknown; check History before claiming again."
                ));
                eprintln!("[receive_ecash] {tx_id}: {message}");
            }
            return Err(anyhow!(message));
        }
    };

    let actual_received: u64 = new_proofs.iter().map(|p| p.amount).sum();

    // Store the new proofs in the wallet and ensure mint is tracked
    w_state.credit_proofs(&mint_url, new_proofs);

    // Update transaction to Success
    if let Some(tx) = w_state.find_transaction_mut(&tx_id) {
        tx.amount = actual_received;
        tx.fee += net_amount.saturating_sub(actual_received);
        tx.status = TransactionStatus::Success;
    }
    w_state.normalize_proofs_for_persistence();
    w_state.save_encrypted(path, passphrase)?;

    Ok(actual_received)
}
