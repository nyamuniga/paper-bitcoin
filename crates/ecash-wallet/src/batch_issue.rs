use crate::state::WalletState;
use anyhow::{anyhow, Result};
use ecash_core::types::{PhysicalNote, TransactionType};
use std::path::PathBuf;

pub const MAX_BATCH_NOTES: usize = 20;

/// Issue `quantity` identical physical notes directly from local wallet balances.
///
/// Pre-validates quantity bounds, NUT-11 mint capability, QR capacity, and total
/// balance across every selected mint before mutating wallet state. Each note gets
/// its own deterministic seed, serial, and `Issue` transaction linked by a shared
/// `batch_id` so every note remains individually reclaimable in History.
pub async fn issue_direct_note_batch(
    state: &mut WalletState,
    wallet_path: &PathBuf,
    passphrase: &str,
    allocations: &[(&str, u64)],
    quantity: usize,
    p2pk_lock: Option<ecash_core::p2pk::P2pkLock>,
) -> Result<Vec<PhysicalNote>> {
    issue_direct_note_batch_with_options(
        state,
        wallet_path,
        passphrase,
        allocations,
        quantity,
        p2pk_lock,
        false,
    )
    .await
}

pub async fn issue_direct_note_batch_with_options(
    state: &mut WalletState,
    wallet_path: &PathBuf,
    passphrase: &str,
    allocations: &[(&str, u64)],
    quantity: usize,
    p2pk_lock: Option<ecash_core::p2pk::P2pkLock>,
    sign_as_issuer: bool,
) -> Result<Vec<PhysicalNote>> {
    if quantity == 0 || quantity > MAX_BATCH_NOTES {
        return Err(anyhow!(
            "Batch quantity must be between 1 and {} notes.",
            MAX_BATCH_NOTES
        ));
    }
    if allocations.is_empty() {
        return Err(anyhow!("No mints selected."));
    }

    let validated_lock = match p2pk_lock {
        Some(lock) => Some(lock.validated().map_err(|e| anyhow!("{}", e))?),
        None => None,
    };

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
            "Each note would require {} proofs and exceeds printable QR code capacity ({}). Please choose a rounder amount or fewer mints.",
            estimated_proof_count,
            e
        ));
    }

    for (mint_url, amt) in allocations {
        let required = amt
            .checked_mul(quantity as u64)
            .ok_or_else(|| anyhow!("Batch total overflows sats range."))?;
        let balance: u64 = state
            .proofs
            .get(*mint_url)
            .map(|v| v.iter().map(|p| p.amount).sum())
            .unwrap_or(0);
        if balance < required {
            return Err(anyhow!(
                "Insufficient balance in mint {}. Need {} sats for {} notes, have {} sats.",
                mint_url,
                required,
                quantity,
                balance
            ));
        }
    }

    let batch_id = if quantity > 1 {
        Some(format!("batch_{}", uuid::Uuid::new_v4()))
    } else {
        None
    };

    let mut notes = Vec::with_capacity(quantity);
    for _ in 0..quantity {
        let note = crate::direct::issue_direct_note_with_options(
            state,
            wallet_path,
            passphrase,
            allocations,
            validated_lock.clone(),
            sign_as_issuer,
        )
        .await?;

        if let Some(ref bid) = batch_id {
            if let Some(tx) = state.transactions.iter_mut().rev().find(|t| {
                matches!(
                    &t.tx_type,
                    TransactionType::Issue(data)
                        if data.note.as_ref().map(|n| n.validation_hash.as_str())
                            == Some(note.validation_hash.as_str())
                )
            }) {
                if let TransactionType::Issue(data) = &mut tx.tx_type {
                    data.batch_id = Some(bid.clone());
                }
            }
            state.normalize_proofs_for_persistence();
            state.save_encrypted(wallet_path, passphrase)?;
        }

        notes.push(note);
    }

    Ok(notes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn batch_issue_rejects_invalid_quantity_and_insufficient_total_balance() {
        let mut state = WalletState::new("11".repeat(32), None);
        let path = std::env::temp_dir().join(format!(
            "bitnotes_batch_issue_{}.json",
            uuid::Uuid::new_v4()
        ));

        let err_zero = issue_direct_note_batch(
            &mut state,
            &path,
            "pass",
            &[("https://mint.a", 100)],
            0,
            None,
        )
        .await
        .expect_err("quantity 0 must fail");
        assert!(err_zero.to_string().contains("between 1 and"));

        let err_too_many = issue_direct_note_batch(
            &mut state,
            &path,
            "pass",
            &[("https://mint.a", 100)],
            MAX_BATCH_NOTES + 1,
            None,
        )
        .await
        .expect_err("quantity above max must fail");
        assert!(err_too_many.to_string().contains("between 1 and"));

        let err_balance = issue_direct_note_batch(
            &mut state,
            &path,
            "pass",
            &[("https://mint.a", 100)],
            4,
            None,
        )
        .await
        .expect_err("insufficient balance must fail before mutating state");
        assert!(err_balance
            .to_string()
            .contains("Need 400 sats for 4 notes"));
        assert!(state.transactions.is_empty());

        let _ = std::fs::remove_file(&path);
    }
}
