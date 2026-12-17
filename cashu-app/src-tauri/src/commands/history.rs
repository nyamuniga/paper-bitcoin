use crate::error::{CommandError, CommandResult};
use ecash_core::types::{Transaction, TransactionStatus, TransactionType};
use serde::Serialize;

use crate::commands::auth::AppState;
use tauri::State;

/// Compact per-transaction metadata returned by `get_transactions` so wallets with
/// thousands of entries never serialize heavy token strings, proofs, physical notes,
/// or blinding secrets across IPC on every refresh.
#[derive(Debug, Clone, Serialize)]
pub enum TransactionTypeSummary {
    Mint {
        quote_id: String,
    },
    Melt {
        quote_id: String,
        proof_count: usize,
        #[serde(skip_serializing_if = "Option::is_none")]
        recipient: Option<String>,
        has_invoice: bool,
    },
    Issue {
        quote_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        serial: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        batch_id: Option<String>,
    },
    Redeem {
        claim_deferred: bool,
        claimed_amount_sats: u64,
    },
    Send {
        has_token: bool,
    },
    ReceiveEcash {
        claim_deferred: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        invoice_id: Option<String>,
        has_token: bool,
    },
    ReceiveLightning {
        quote_id: String,
        has_invoice: bool,
    },
    SendOnchain {
        txid: Option<String>,
        address: String,
        amount: u64,
        ark_fee: u64,
        cashu_fee: u64,
    },
    ReceiveOnchain {
        address: String,
        txid: Option<String>,
        quote_id: Option<String>,
    },
}

#[derive(Debug, Clone, Serialize)]
pub struct TransactionSummary {
    pub id: String,
    pub tx_type: TransactionTypeSummary,
    pub amount: u64,
    pub fee: u64,
    pub status: TransactionStatus,
    pub timestamp: u64,
    pub mint_url: String,
}

impl TransactionSummary {
    pub fn from_transaction(tx: &Transaction) -> Self {
        let tx_type = match &tx.tx_type {
            TransactionType::Mint(d) => TransactionTypeSummary::Mint {
                quote_id: d.quote_id.clone(),
            },
            TransactionType::Melt(d) => TransactionTypeSummary::Melt {
                quote_id: d.quote_id.clone(),
                proof_count: d.proofs.len(),
                recipient: d.recipient.clone(),
                has_invoice: d.invoice.as_ref().is_some_and(|s| !s.is_empty()),
            },
            TransactionType::Issue(d) => TransactionTypeSummary::Issue {
                quote_id: d.quote_id.clone(),
                serial: d.note.as_ref().map(|n| n.serial.clone()),
                batch_id: d.batch_id.clone(),
            },
            TransactionType::Redeem(d) => TransactionTypeSummary::Redeem {
                claim_deferred: d.claim_deferred,
                claimed_amount_sats: d.claimed_amount_sats,
            },
            TransactionType::Send(d) => TransactionTypeSummary::Send {
                has_token: !d.token_string.is_empty(),
            },
            TransactionType::ReceiveEcash(d) => TransactionTypeSummary::ReceiveEcash {
                claim_deferred: d.claim_deferred,
                invoice_id: d.invoice_id.clone(),
                has_token: !d.token_string.is_empty(),
            },
            TransactionType::ReceiveLightning(d) => TransactionTypeSummary::ReceiveLightning {
                quote_id: d.quote_id.clone(),
                has_invoice: d.invoice.as_ref().is_some_and(|s| !s.is_empty()),
            },
            TransactionType::SendOnchain(d) => TransactionTypeSummary::SendOnchain {
                txid: d.txid.clone(),
                address: d.address.clone(),
                amount: d.amount,
                ark_fee: d.ark_fee,
                cashu_fee: d.cashu_fee,
            },
            TransactionType::ReceiveOnchain(d) => TransactionTypeSummary::ReceiveOnchain {
                address: d.address.clone(),
                txid: d.txid.clone(),
                quote_id: d.quote_id.clone(),
            },
        };
        Self {
            id: tx.id.clone(),
            tx_type,
            amount: tx.amount,
            fee: tx.fee,
            status: tx.status.clone(),
            timestamp: tx.timestamp,
            mint_url: tx.mint_url.clone(),
        }
    }
}

/// On-demand details for a single transaction when the user opens its details modal.
#[derive(Debug, Clone, Serialize)]
pub struct TransactionDetail {
    pub id: String,
    pub token_string: Option<String>,
    pub proof_count: Option<usize>,
    pub note_serial: Option<String>,
    pub invoice: Option<String>,
    pub recipient: Option<String>,
}

impl TransactionDetail {
    pub fn from_transaction(tx: &Transaction) -> Self {
        let (token_string, proof_count, note_serial, invoice, recipient) = match &tx.tx_type {
            TransactionType::Send(d) => (
                (!d.token_string.is_empty()).then(|| d.token_string.clone()),
                Some(d.proofs.len()),
                None,
                None,
                None,
            ),
            TransactionType::ReceiveEcash(d) => (
                (!d.token_string.is_empty()).then(|| d.token_string.clone()),
                None,
                None,
                None,
                None,
            ),
            TransactionType::Melt(d) => (
                None,
                Some(d.proofs.len()),
                None,
                d.invoice.clone().filter(|s| !s.is_empty()),
                d.recipient.clone().filter(|s| !s.is_empty()),
            ),
            TransactionType::ReceiveLightning(d) => (
                None,
                None,
                None,
                d.invoice.clone().filter(|s| !s.is_empty()),
                None,
            ),
            TransactionType::Issue(d) => (
                None,
                None,
                d.note.as_ref().map(|n| n.serial.clone()),
                None,
                None,
            ),
            _ => (None, None, None, None, None),
        };
        Self {
            id: tx.id.clone(),
            token_string,
            proof_count,
            note_serial,
            invoice,
            recipient,
        }
    }
}

/// Deduplicate only *unquoted* Pending ReceiveOnchain placeholders (those with `quote_id == None`).
/// Never remove a Pending ReceiveOnchain that already carries a Cashu `quote_id`, because its
/// Lightning payment may already be paid or in flight.
fn deduplicate_unquoted_pending_onchain(transactions: &mut Vec<Transaction>) -> bool {
    let unquoted_pending_count = transactions
        .iter()
        .filter(|t| {
            t.status == ecash_core::types::TransactionStatus::Pending
                && matches!(
                    &t.tx_type,
                    ecash_core::types::TransactionType::ReceiveOnchain(d) if d.quote_id.is_none()
                )
        })
        .count();

    if unquoted_pending_count <= 1 {
        return false;
    }

    let real_address_and_mint = transactions.iter().find_map(|t| {
        if t.status == ecash_core::types::TransactionStatus::Pending {
            if let ecash_core::types::TransactionType::ReceiveOnchain(ref d) = t.tx_type {
                if d.quote_id.is_none()
                    && !d.address.is_empty()
                    && d.address != "spark-onchain-bridge"
                {
                    return Some((d.address.clone(), t.mint_url.clone()));
                }
            }
        }
        None
    });

    if let Some(keep_id) = transactions
        .iter()
        .filter(|t| {
            t.status == ecash_core::types::TransactionStatus::Pending
                && matches!(
                    &t.tx_type,
                    ecash_core::types::TransactionType::ReceiveOnchain(d) if d.quote_id.is_none()
                )
        })
        .max_by_key(|t| t.timestamp)
        .map(|t| t.id.clone())
    {
        transactions.retain(|t| {
            t.id == keep_id
                || t.status != ecash_core::types::TransactionStatus::Pending
                || !matches!(
                    &t.tx_type,
                    ecash_core::types::TransactionType::ReceiveOnchain(d) if d.quote_id.is_none()
                )
        });
        if let Some((real_addr, real_mint)) = real_address_and_mint {
            if let Some(kept) = transactions.iter_mut().find(|t| t.id == keep_id) {
                if !real_mint.is_empty() {
                    kept.mint_url = real_mint;
                }
                if let ecash_core::types::TransactionType::ReceiveOnchain(ref mut d) = kept.tx_type
                {
                    if d.address == "spark-onchain-bridge" || d.address.is_empty() {
                        d.address = real_addr;
                    }
                }
            }
        }
        return true;
    }

    false
}

#[tauri::command]
pub async fn get_transactions(state: State<'_, AppState>) -> CommandResult<Vec<TransactionSummary>> {
    let _ = state.get_passphrase()?;
    if state.wallet.try_lock().is_err() {
        if let Some(snap) = state.read_wallet_snapshot() {
            return Ok(snap.transactions.clone());
        }
    }

    let (mut wallet_guard, path, passphrase) = state.lock_and_get_wallet().await?;
    let w_state = wallet_guard.as_mut().unwrap();

    if deduplicate_unquoted_pending_onchain(&mut w_state.transactions) {
        w_state.normalize_proofs_for_persistence();
        let _ = w_state.save_encrypted(&path, &passphrase);
    }

    let mut txs: Vec<TransactionSummary> = w_state
        .transactions
        .iter()
        .map(TransactionSummary::from_transaction)
        .collect();
    txs.sort_by(|a, b| b.timestamp.cmp(&a.timestamp)); // Newest first
    Ok(txs)
}

#[tauri::command]
pub async fn get_transaction_detail(
    tx_id: String,
    state: State<'_, AppState>,
) -> CommandResult<TransactionDetail> {
    let (wallet_guard, _, _) = state.lock_and_get_wallet().await?;
    let w_state = wallet_guard.as_ref().unwrap();
    let tx = w_state
        .transactions
        .iter()
        .find(|t| t.id == tx_id)
        .ok_or_else(|| CommandError("Transaction not found".to_string()))?;
    Ok(TransactionDetail::from_transaction(tx))
}

#[tauri::command]
pub async fn retry_mint(tx_id: String, state: State<'_, AppState>) -> CommandResult<bool> {
    let (mut wallet_guard, path, passphrase) = state.lock_and_get_wallet().await?;
    let w_state = wallet_guard.as_mut().unwrap();

    ecash_wallet::retry_mint(w_state, &path, &passphrase, &tx_id).await?;

    Ok(true)
}

#[tauri::command]
pub async fn check_transaction_status(
    tx_id: String,
    state: State<'_, AppState>,
) -> CommandResult<ecash_core::types::TransactionStatus> {
    // Phase 1: Acquire lock, read state, extract tx (or handle Issue directly under lock)
    let (tx, trusted_keys) = {
        let (mut wallet_guard, path, passphrase) = state.lock_and_get_wallet().await?;
        let w_state = wallet_guard.as_mut().unwrap();
        let tx = w_state
            .transactions
            .iter()
            .find(|t| t.id == tx_id)
            .ok_or_else(|| crate::error::CommandError("Transaction not found".to_string()))?
            .clone();

        if matches!(tx.tx_type, ecash_core::types::TransactionType::Issue(_)) {
            return Ok(
                ecash_wallet::check_transaction_status_legacy(w_state, &path, &passphrase, &tx_id)
                    .await?,
            );
        }

        let keys = w_state.trusted_keys.get(&tx.mint_url).cloned();
        (tx, keys)
    };

    // Phase 2: Lock-free network I/O
    let diff = ecash_wallet::check_transaction_network(&tx, trusted_keys.as_ref()).await?;

    // Phase 3: Acquire lock, apply diff, save
    let status = {
        let (mut wallet_guard, path, passphrase) = state.lock_and_get_wallet().await?;
        let w_state = wallet_guard.as_mut().unwrap();
        ecash_wallet::apply_transaction_diff(w_state, &path, &passphrase, &tx_id, diff).await?
    };

    Ok(status)
}

#[tauri::command]
pub async fn get_note_pdf(tx_id: String, state: State<'_, AppState>) -> CommandResult<Vec<u8>> {
    let note = {
        let (wallet_guard, _, _) = state.lock_and_get_wallet().await?;
        let w_state = wallet_guard.as_ref().unwrap();
        let tx = w_state
            .transactions
            .iter()
            .find(|t| t.id == tx_id)
            .ok_or_else(|| CommandError("Transaction not found".to_string()))?;

        match &tx.tx_type {
            ecash_core::types::TransactionType::Issue(data) => data
                .note
                .clone()
                .ok_or_else(|| CommandError("Note is not yet fully minted".to_string()))?,
            _ => return Err(CommandError("Not an Issue transaction".to_string())),
        }
    };

    let svg_string =
        ecash_encoder::generate_note_svg(&note).map_err(|e| anyhow::anyhow!(e.to_string()))?;

    let result = tokio::task::spawn_blocking(move || -> anyhow::Result<Vec<u8>> {
        let mut fontdb = svg2pdf::usvg::fontdb::Database::new();
        fontdb.load_font_data(include_bytes!("../../assets/Roboto-Regular.ttf").to_vec());
        fontdb.set_serif_family("Roboto");
        fontdb.set_sans_serif_family("Roboto");
        fontdb.set_monospace_family("Roboto");
        fontdb.set_cursive_family("Roboto");
        fontdb.set_fantasy_family("Roboto");

        let mut opt = svg2pdf::usvg::Options::default();
        opt.font_family = "Roboto".to_string();
        opt.fontdb = std::sync::Arc::new(fontdb);

        let tree = svg2pdf::usvg::Tree::from_str(&svg_string, &opt)
            .map_err(|e| anyhow::anyhow!("SVG parse error: {}", e))?;

        let pdf_bytes = svg2pdf::to_pdf(
            &tree,
            svg2pdf::ConversionOptions::default(),
            svg2pdf::PageOptions::default(),
        )
        .map_err(|e| anyhow::anyhow!("PDF generation failed: {:?}", e))?;

        Ok(pdf_bytes)
    })
    .await
    .map_err(|e| anyhow::anyhow!("Task panic: {}", e))?;

    let bytes = result.map_err(|e| CommandError(format!("Failed to generate PDF: {}", e)))?;
    Ok(bytes)
}

#[tauri::command]
pub async fn check_issue_status(
    tx_id: String,
    state: State<'_, AppState>,
) -> CommandResult<crate::commands::issue::IssuedNote> {
    let note = {
        let (mut wallet_guard, path, passphrase) = state.lock_and_get_wallet().await?;
        let w_state = wallet_guard.as_mut().unwrap();
        ecash_wallet::resume_issue_note(w_state, &path, &passphrase, &tx_id).await?
    };

    let bin_data = ecash_core::compact::encode_full_note(&note).unwrap();
    use base64::Engine;
    let bin_b64 = base64::engine::general_purpose::STANDARD.encode(&bin_data);
    let serial = note.serial.chars().take(8).collect::<String>();

    let svg_string =
        ecash_encoder::generate_note_svg(&note).map_err(|e| anyhow::anyhow!(e.to_string()))?;
    let svg_b64 = base64::engine::general_purpose::STANDARD.encode(svg_string.as_bytes());

    Ok(crate::commands::issue::IssuedNote {
        serial,
        bin_b64,
        svg_b64,
        face_value: note.amount_sats,
    })
}

#[tauri::command]
pub async fn check_token_spend_status(
    tx_id: String,
    state: State<'_, AppState>,
) -> CommandResult<String> {
    let tx = {
        let (wallet_guard, _, _) = state.lock_and_get_wallet().await?;
        let w_state = wallet_guard.as_ref().unwrap();
        w_state
            .transactions
            .iter()
            .find(|t| t.id == tx_id)
            .cloned()
            .ok_or_else(|| CommandError("Transaction not found".to_string()))?
    };

    // We only support checking state for outgoing transactions (Send, Issue).
    let mut total_tokens = 0;
    let mut spent_tokens = 0;

    match &tx.tx_type {
        ecash_core::types::TransactionType::ReceiveEcash(data) => {
            let (mint, proofs, _) = ecash_wallet::decode_token_string(&data.token_string)?;
            let ys: Vec<String> = proofs.iter().map(|proof| ecash_core::dhke::point_to_hex(
                &ecash_core::dhke::hash_to_curve(proof.secret.as_bytes()))).collect();
            let client = ecash_wallet::client::MintClient::new(&mint);
            let states = client.check_state(&ys).await?;
            if ys.iter().any(|y| !states.contains_key(y)) {
                return Err(CommandError("The mint returned an incomplete token status".into()));
            }
            total_tokens = ys.len();
            spent_tokens = ys.iter().filter(|y| states.get(*y).is_some_and(|status| status == "SPENT")).count();

            if total_tokens > 0 && spent_tokens == total_tokens && tx.status == TransactionStatus::Pending {
                let target_secrets: std::collections::BTreeSet<&str> =
                    proofs.iter().map(|p| p.secret.as_str()).collect();
                let (mut wallet_guard, path, passphrase) = state.lock_and_get_wallet().await?;
                let w_state = wallet_guard.as_mut().unwrap();
                let already_claimed_in_wallet = w_state.transactions.iter().any(|other| {
                    if other.id == tx_id || other.status != TransactionStatus::Success {
                        return false;
                    }
                    let ecash_core::types::TransactionType::ReceiveEcash(ref other_data) = other.tx_type else {
                        return false;
                    };
                    if other_data.token_string == data.token_string {
                        return true;
                    }
                    ecash_wallet::decode_token_string(&other_data.token_string)
                        .ok()
                        .is_some_and(|(_, other_proofs, _)| {
                            let other_secrets: std::collections::BTreeSet<&str> =
                                other_proofs.iter().map(|p| p.secret.as_str()).collect();
                            other_secrets == target_secrets
                        })
                });

                if already_claimed_in_wallet {
                    w_state.transactions.retain(|t| t.id != tx_id);
                    w_state.normalize_proofs_for_persistence();
                    w_state.save_encrypted(&path, &passphrase)?;
                    return Ok("Spent".to_string());
                } else if let Some(stored) = w_state.transactions.iter_mut().find(|t| t.id == tx_id) {
                    stored.status = TransactionStatus::Failed;
                    if let ecash_core::types::TransactionType::ReceiveEcash(ref mut stored_data) = stored.tx_type {
                        stored_data.claim_deferred = false;
                    }
                    w_state.normalize_proofs_for_persistence();
                    w_state.save_encrypted(&path, &passphrase)?;
                    return Ok("SpentElsewhere".to_string());
                }
            }
        }
        ecash_core::types::TransactionType::Send(data) => {
            // Send transactions are digital tokens with 1 mint.
            let mint_url = &tx.mint_url;
            let ys: Vec<String> = data
                .proofs
                .iter()
                .map(|p| {
                    ecash_core::dhke::point_to_hex(&ecash_core::dhke::hash_to_curve(
                        p.secret.as_bytes(),
                    ))
                })
                .collect();

            if ys.is_empty() {
                return Ok("Unspent".to_string());
            }

            let client = ecash_wallet::client::MintClient::new(mint_url);
            let state_results = client.check_state(&ys).await?;

            total_tokens += ys.len();
            for y in ys {
                if let Some(s) = state_results.get(&y) {
                    if s == "SPENT" {
                        spent_tokens += 1;
                    }
                }
            }
        }
        ecash_core::types::TransactionType::Issue(data) => {
            // Issue transactions can span multiple mints; query all mints concurrently.
            if let Some(note) = &data.note {
                let mut join_set = tokio::task::JoinSet::new();
                for entry in &note.public_data.entries {
                    let ys: Vec<String> = entry.proofs.iter().filter_map(|p| p.y.clone()).collect();
                    if ys.is_empty() {
                        continue;
                    }
                    let mint_url = entry.mint.clone();
                    join_set.spawn(async move {
                        let client = ecash_wallet::client::MintClient::new(&mint_url);
                        let state_results = client.check_state(&ys).await?;
                        let spent = ys
                            .iter()
                            .filter(|y| state_results.get(*y).is_some_and(|s| s == "SPENT"))
                            .count();
                        Ok::<_, anyhow::Error>((ys.len(), spent))
                    });
                }
                while let Some(joined) = join_set.join_next().await {
                    let (count, spent) = joined
                        .map_err(|e| CommandError(format!("Spend status task failed: {}", e)))??;
                    total_tokens += count;
                    spent_tokens += spent;
                }
            } else {
                return Err(CommandError("Note is not fully minted yet".to_string()));
            }
        }
        ecash_core::types::TransactionType::Redeem(data) => {
            match ecash_verifier::OfflineVerifier::check_spend_state(&data.public_data).await {
                Ok(ecash_verifier::SpentStatus::Spent) => return Ok("Spent".to_string()),
                Ok(ecash_verifier::SpentStatus::PartiallySpent) => return Ok("Partially Spent".to_string()),
                Ok(ecash_verifier::SpentStatus::Unspent) => return Ok("Unspent".to_string()),
                Err(e) => return Err(CommandError(format!("Failed to check spend status: {}", e))),
            }
        }
        _ => {
            return Err(CommandError(
                "Can only check status of outgoing transactions".to_string(),
            ));
        }
    }

    if total_tokens == 0 {
        return Ok("Unspent".to_string());
    }

    if spent_tokens == total_tokens {
        Ok("Spent".to_string())
    } else if spent_tokens > 0 {
        Ok("Partially Spent".to_string())
    } else {
        Ok("Unspent".to_string())
    }
}

#[tauri::command]
pub async fn inspect_quote(
    mint_url: String,
    quote_id: String,
    kind: Option<String>,
    state: State<'_, AppState>,
) -> CommandResult<ecash_wallet::quote_recovery::QuoteInspection> {
    let _ = state.get_passphrase()?;
    let hint = ecash_wallet::quote_recovery::QuoteKindHint::from_optional_str(kind.as_deref())?;
    let (normalized_mint, clean_quote_id, fetched) =
        ecash_wallet::quote_recovery::fetch_quote_from_mint(&mint_url, &quote_id, hint).await?;

    let local_tx = {
        let (wallet_guard, _, _) = state.lock_and_get_wallet().await?;
        let w_state = wallet_guard.as_ref().unwrap();
        ecash_wallet::quote_recovery::find_local_tx_by_quote_id(
            &w_state.transactions,
            &clean_quote_id,
        )
        .cloned()
    };

    Ok(ecash_wallet::quote_recovery::build_inspection(
        normalized_mint,
        &fetched,
        local_tx.as_ref(),
    ))
}

#[tauri::command]
pub async fn restore_tx_from_quote(
    mint_url: String,
    quote_id: String,
    kind: Option<String>,
    track_if_unpaid: Option<bool>,
    state: State<'_, AppState>,
) -> CommandResult<ecash_wallet::quote_recovery::QuoteRestoreOutcome> {
    let _ = state.get_passphrase()?;
    let hint = ecash_wallet::quote_recovery::QuoteKindHint::from_optional_str(kind.as_deref())?;
    let (normalized_mint, _, fetched) =
        ecash_wallet::quote_recovery::fetch_quote_from_mint(&mint_url, &quote_id, hint).await?;

    let (mut wallet_guard, path, passphrase) = state.lock_and_get_wallet().await?;
    let w_state = wallet_guard.as_mut().unwrap();

    let outcome = ecash_wallet::quote_recovery::restore_fetched_quote(
        w_state,
        &path,
        &passphrase,
        &normalized_mint,
        fetched,
        track_if_unpaid.unwrap_or(false),
    )
    .await?;

    Ok(outcome)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ecash_core::types::{
        ReceiveOnchainTransactionData, TransactionStatus, TransactionType,
    };

    fn pending_onchain(
        id: &str,
        address: &str,
        amount: u64,
        quote_id: Option<&str>,
        timestamp: u64,
    ) -> Transaction {
        Transaction {
            id: id.to_string(),
            tx_type: TransactionType::ReceiveOnchain(ReceiveOnchainTransactionData {
                address: address.to_string(),
                txid: None,
                quote_id: quote_id.map(str::to_string),
                outputs: Vec::new(),
                blinding_sessions_hex: Vec::new(),
            }),
            amount,
            fee: 0,
            status: TransactionStatus::Pending,
            timestamp,
            mint_url: "https://mint.example".to_string(),
        }
    }

    #[test]
    fn dedup_preserves_all_quoted_pending_onchain_transactions() {
        let mut txs = vec![
            pending_onchain("quote_1", "bc1paddr", 216_487, Some("quote_1"), 100),
            pending_onchain("quote_2", "spark-onchain-bridge", 314, Some("quote_2"), 105),
        ];

        assert!(!deduplicate_unquoted_pending_onchain(&mut txs));
        assert_eq!(txs.len(), 2);
        assert!(txs.iter().any(|t| t.id == "quote_1" && t.amount == 216_487));
        assert!(txs.iter().any(|t| t.id == "quote_2" && t.amount == 314));
    }

    #[test]
    fn dedup_collapses_only_unquoted_placeholders_without_touching_quoted_ones() {
        let mut txs = vec![
            pending_onchain("quote_1", "bc1paddr", 216_487, Some("quote_1"), 100),
            pending_onchain("placeholder_old", "bc1paddr", 220_000, None, 101),
            pending_onchain("placeholder_new", "spark-onchain-bridge", 220_000, None, 102),
        ];

        assert!(deduplicate_unquoted_pending_onchain(&mut txs));
        assert_eq!(txs.len(), 2);
        assert!(txs.iter().any(|t| t.id == "quote_1"));
        let kept = txs.iter().find(|t| t.id == "placeholder_new").unwrap();
        match &kept.tx_type {
            TransactionType::ReceiveOnchain(d) => assert_eq!(d.address, "bc1paddr"),
            _ => panic!("expected ReceiveOnchain"),
        }
    }

    #[test]
    fn summary_strips_heavy_blobs_and_detail_recovers_token_on_demand() {
        let send_tx = Transaction {
            id: "send_1".to_string(),
            tx_type: TransactionType::Send(ecash_core::types::SendTransactionData {
                payment_request: Some("creqA...".to_string()),
                token_string: "cashuB_super_long_token_payload".to_string(),
                proofs: vec![],
            }),
            amount: 500,
            fee: 2,
            status: TransactionStatus::Success,
            timestamp: 1_700_000_000,
            mint_url: "https://mint.example".to_string(),
        };

        let summary_json = serde_json::to_string(&TransactionSummary::from_transaction(&send_tx)).unwrap();
        assert!(!summary_json.contains("cashuB_super_long_token_payload"));
        assert!(!summary_json.contains("creqA"));
        assert!(summary_json.contains("\"has_token\":true"));

        let detail = TransactionDetail::from_transaction(&send_tx);
        assert_eq!(detail.id, "send_1");
        assert_eq!(
            detail.token_string.as_deref(),
            Some("cashuB_super_long_token_payload")
        );
        assert_eq!(detail.proof_count, Some(0));
    }

    #[test]
    fn lightning_summary_strips_invoice_and_detail_recovers_invoice_and_recipient() {
        let melt_tx = Transaction {
            id: "melt_1".to_string(),
            tx_type: TransactionType::Melt(ecash_core::types::MeltTransactionData {
                quote_id: "q_melt_1".to_string(),
                proofs: vec![],
                change_outputs: vec![],
                change_blinding_sessions_hex: vec![],
                invoice: Some("lnbc100n1p_synthetic_send_invoice".to_string()),
                recipient: Some("alice@bit-notes.com".to_string()),
            }),
            amount: 100,
            fee: 2,
            status: TransactionStatus::Success,
            timestamp: 1_700_000_001,
            mint_url: "https://mint.example".to_string(),
        };
        let melt_summary_json =
            serde_json::to_string(&TransactionSummary::from_transaction(&melt_tx)).unwrap();
        assert!(!melt_summary_json.contains("lnbc100n1p_synthetic_send_invoice"));
        assert!(melt_summary_json.contains("\"has_invoice\":true"));
        assert!(melt_summary_json.contains("\"recipient\":\"alice@bit-notes.com\""));

        let melt_detail = TransactionDetail::from_transaction(&melt_tx);
        assert_eq!(
            melt_detail.invoice.as_deref(),
            Some("lnbc100n1p_synthetic_send_invoice")
        );
        assert_eq!(melt_detail.recipient.as_deref(), Some("alice@bit-notes.com"));

        let recv_tx = Transaction {
            id: "recv_ln_1".to_string(),
            tx_type: TransactionType::ReceiveLightning(
                ecash_core::types::ReceiveLightningTransactionData {
                    quote_id: "q_recv_1".to_string(),
                    outputs: vec![],
                    blinding_sessions_hex: vec![],
                    invoice: Some("lnbc500n1p_synthetic_recv_invoice".to_string()),
                },
            ),
            amount: 500,
            fee: 0,
            status: TransactionStatus::Success,
            timestamp: 1_700_000_002,
            mint_url: "https://mint.example".to_string(),
        };
        let recv_summary_json =
            serde_json::to_string(&TransactionSummary::from_transaction(&recv_tx)).unwrap();
        assert!(!recv_summary_json.contains("lnbc500n1p_synthetic_recv_invoice"));
        assert!(recv_summary_json.contains("\"has_invoice\":true"));

        let recv_detail = TransactionDetail::from_transaction(&recv_tx);
        assert_eq!(
            recv_detail.invoice.as_deref(),
            Some("lnbc500n1p_synthetic_recv_invoice")
        );
    }
}
