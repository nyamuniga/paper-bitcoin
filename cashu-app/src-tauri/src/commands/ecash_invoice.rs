use super::auth::AppState;
use crate::error::{CommandError, CommandResult};
use ecash_wallet::ecash_invoice::{EcashInvoiceSummary, SavedEcashInvoice};
use nostr_sdk::prelude::Keys;
use serde::Serialize;
use tauri::State;

#[derive(Serialize)]
pub struct InvoiceDetails {
    #[serde(flatten)]
    invoice: SavedEcashInvoice,
    status: &'static str,
}

#[tauri::command]
pub async fn ecash_invoices(state: State<'_, AppState>) -> CommandResult<Vec<EcashInvoiceSummary>> {
    let (wallet, _, _) = state.lock_and_get_wallet().await?;
    let wallet = wallet.as_ref().unwrap();
    Ok(wallet
        .ecash_invoices
        .iter()
        .rev()
        .map(|invoice| invoice.summary(&wallet.transactions))
        .collect())
}

#[tauri::command]
pub async fn ecash_save_invoice(
    mut invoice: SavedEcashInvoice,
    state: State<'_, AppState>,
) -> CommandResult<()> {
    // Receiving keys belong only in the encrypted wallet, never a browser database.
    if invoice.secret_hex.len() != 64 || hex::decode(&invoice.secret_hex).is_err() {
        return Err(CommandError("Invalid invoice receiving key".into()));
    }
    Keys::parse(&invoice.secret_hex)
        .map_err(|_| CommandError("Invalid invoice receiving key".into()))?;
    let mint = reqwest::Url::parse(&invoice.mint)
        .map_err(|_| CommandError("Invalid invoice mint".into()))?;
    invoice.mint = ecash_wallet::state::normalize_mint_url(&invoice.mint);
    if invoice.id.is_empty()
        || invoice.id.len() > 64
        || invoice.amount == 0
        || invoice.amount > 9_007_199_254_740_991
        || mint.scheme() != "https"
        || invoice.qr.len() > 28671
        || !invoice.qr.starts_with("creqA")
        || invoice.description.len() > 640
        || invoice.relays.is_empty()
        || invoice.relays.len() > 4
        || invoice.relays.iter().any(|relay| {
            reqwest::Url::parse(relay).map_or(true, |url| {
                url.scheme() != "wss"
                    || url.host_str().is_none()
                    || !url.username().is_empty()
                    || url.password().is_some()
            })
        })
        || invoice.pending_token.is_some()
    {
        return Err(CommandError("Invalid ecash request".into()));
    }
    let (mut wallet, path, passphrase) = state.lock_and_get_wallet().await?;
    let wallet = wallet.as_mut().unwrap();
    if wallet
        .ecash_invoices
        .iter()
        .any(|saved| saved.id == invoice.id)
    {
        return Err(CommandError("This request is already saved".into()));
    }
    invoice.created_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    wallet.ecash_invoices.push(invoice);
    wallet.normalize_proofs_for_persistence();
    if let Err(error) = wallet.save_encrypted(&path, &passphrase) {
        wallet.ecash_invoices.pop();
        return Err(error.into());
    }
    Ok(())
}

#[tauri::command]
pub async fn ecash_invoice(
    id: String,
    state: State<'_, AppState>,
) -> CommandResult<InvoiceDetails> {
    let (wallet, _, _) = state.lock_and_get_wallet().await?;
    let wallet = wallet.as_ref().unwrap();
    let invoice = wallet
        .ecash_invoices
        .iter()
        .find(|invoice| invoice.id == id)
        .ok_or_else(|| CommandError("Request not found".into()))?;
    Ok(InvoiceDetails {
        invoice: invoice.clone(),
        status: invoice.summary(&wallet.transactions).status,
    })
}

#[tauri::command]
pub async fn ecash_invoice_payment(
    id: String,
    token: String,
    state: State<'_, AppState>,
) -> CommandResult<()> {
    if token.len() > 100000 {
        return Err(CommandError("Invoice payment is too large".into()));
    }
    let (mint, proofs, amount) = ecash_wallet::decode_token_string(&token)?;

    // Snapshot invoice metadata and check basic constraints before network verification.
    let (invoice_mint, invoice_amount, existing_pending_token) = {
        let (wallet, _, _) = state.lock_and_get_wallet().await?;
        let wallet = wallet.as_ref().unwrap();
        let invoice = wallet
            .ecash_invoices
            .iter()
            .find(|invoice| invoice.id == id)
            .ok_or_else(|| CommandError("Request not found".into()))?;
        if invoice.summary(&wallet.transactions).status == "paid" {
            return Err(CommandError("This request is already paid".into()));
        }
        (
            invoice.mint.clone(),
            invoice.amount,
            invoice.pending_token.clone(),
        )
    };

    // Verify net-of-fee amount and unspent state at the mint before locking pending_token
    // so an underfunded or already-spent token can never wedge the invoice.
    let client = ecash_wallet::client::MintClient::new(&mint);
    let ys: Vec<String> = proofs
        .iter()
        .map(|p| {
            ecash_core::dhke::point_to_hex(&ecash_core::dhke::hash_to_curve(p.secret.as_bytes()))
        })
        .collect();

    // Pre-decode any differing saved pending_token so its spent-state check can run concurrently.
    let saved_check_target = existing_pending_token
        .as_ref()
        .filter(|saved| *saved != &token)
        .and_then(|saved| ecash_wallet::decode_token_string(saved).ok())
        .and_then(|(saved_mint, saved_proofs, _)| {
            let saved_ys: Vec<String> = saved_proofs
                .iter()
                .map(|p| {
                    ecash_core::dhke::point_to_hex(&ecash_core::dhke::hash_to_curve(
                        p.secret.as_bytes(),
                    ))
                })
                .collect();
            (!saved_ys.is_empty()).then_some((saved_mint, saved_ys))
        });

    let (keysets_res, incoming_states_res, existing_is_spent) = tokio::join!(
        client.fetch_keysets(),
        async {
            if ys.is_empty() {
                None
            } else {
                client.check_state(&ys).await.ok()
            }
        },
        async {
            let Some((saved_mint, saved_ys)) = saved_check_target else {
                return false;
            };
            ecash_wallet::client::MintClient::new(&saved_mint)
                .check_state(&saved_ys)
                .await
                .ok()
                .is_some_and(|states| {
                    saved_ys
                        .iter()
                        .any(|y| states.get(y).map(String::as_str) == Some("SPENT"))
                })
        },
    );

    let fee = if let Ok(keysets) = keysets_res {
        ecash_wallet::client::calculate_input_fee(&proofs, &keysets)
    } else {
        0
    };
    ecash_wallet::payment_request::validate_invoice_payment(
        &mint,
        amount,
        fee,
        &invoice_mint,
        invoice_amount,
    )?;

    if let Some(states) = incoming_states_res {
        if ys
            .iter()
            .any(|y| states.get(y).map(String::as_str) == Some("SPENT"))
        {
            return Err(CommandError(
                "Incoming invoice token is already spent and was rejected.".into(),
            ));
        }
    }

    let (mut wallet, path, passphrase) = state.lock_and_get_wallet().await?;
    let wallet = wallet.as_mut().unwrap();
    let invoice = wallet
        .ecash_invoices
        .iter()
        .find(|invoice| invoice.id == id)
        .ok_or_else(|| CommandError("Request not found".into()))?;
    if invoice.summary(&wallet.transactions).status == "paid" {
        return Err(CommandError("This request is already paid".into()));
    }
    if !existing_is_spent
        && invoice
            .pending_token
            .as_ref()
            .is_some_and(|saved| saved != &token)
    {
        return Err(CommandError(
            "A payment is already saved for this request. Claim it first.".into(),
        ));
    }
    let invoice = wallet
        .ecash_invoices
        .iter_mut()
        .find(|invoice| invoice.id == id)
        .unwrap();
    let previous = invoice.pending_token.replace(token);
    wallet.normalize_proofs_for_persistence();
    if let Err(error) = wallet.save_encrypted(&path, &passphrase) {
        wallet
            .ecash_invoices
            .iter_mut()
            .find(|invoice| invoice.id == id)
            .unwrap()
            .pending_token = previous;
        return Err(error.into());
    }
    Ok(())
}

/// Persist additional inbox routes before the UI advertises them in an existing request.
#[tauri::command]
pub async fn ecash_invoice_relays(
    id: String,
    relays: Vec<String>,
    state: State<'_, AppState>,
) -> CommandResult<Vec<String>> {
    if relays.len() > 4
        || relays.iter().any(|relay| {
            relay.len() > 256
                || reqwest::Url::parse(relay).map_or(true, |url| {
                    url.scheme() != "wss"
                        || url.host_str().is_none()
                        || !url.username().is_empty()
                        || url.password().is_some()
                })
        })
    {
        return Err(CommandError("Invalid invoice delivery relays".into()));
    }
    let (mut guard, path, passphrase) = state.lock_and_get_wallet().await?;
    let wallet = guard.as_mut().unwrap();
    let index = wallet
        .ecash_invoices
        .iter()
        .position(|invoice| invoice.id == id)
        .ok_or_else(|| CommandError("Request not found".into()))?;
    let previous = wallet.ecash_invoices[index].relays.clone();
    if wallet.ecash_invoices[index].add_delivery_relays(&relays) {
        wallet.normalize_proofs_for_persistence();
        if let Err(error) = wallet.save_encrypted(&path, &passphrase) {
            wallet.ecash_invoices[index].relays = previous;
            return Err(error.into());
        }
    }
    Ok(wallet.ecash_invoices[index].relays.clone())
}
