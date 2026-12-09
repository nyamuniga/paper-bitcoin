use crate::error::CommandResult;
use ecash_core::derivation::TokenDerivation;
use ecash_core::types::{
    ReceiveLightningTransactionData, Transaction, TransactionStatus, TransactionType,
};
use ecash_wallet::client::MintClient;
use ecash_wallet::proof_selection::split_for_pocket_change;
use ecash_wallet::stable::StableStage;
use serde::{Deserialize, Serialize};

use crate::commands::auth::AppState;
use tauri::State;

#[derive(Debug, Serialize, Deserialize)]
pub struct ReceiveLightningQuote {
    pub quote_id: String,
    pub invoice: String,
    pub amount: u64,
}

#[tauri::command]
pub async fn receive_lightning(
    mint_url: String,
    amount: u64,
    state: State<'_, AppState>,
) -> CommandResult<ReceiveLightningQuote> {
    // Fail fast if wallet is locked
    let _ = state.get_passphrase()?;

    let mint_url = ecash_wallet::state::normalize_mint_url(&mint_url);
    let client = MintClient::new(&mint_url);

    let ((quote_id, invoice), keyset) = tokio::try_join!(
        async {
            client
                .request_mint_quote(amount)
                .await
                .map_err(|e| crate::error::CommandError(format!("Failed to get mint quote: {}", e)))
        },
        async {
            client
                .fetch_keyset()
                .await
                .map_err(|e| crate::error::CommandError(format!("Failed to fetch keyset: {}", e)))
        },
    )?;

    persist_receive_quote(mint_url, amount, quote_id, invoice, keyset, state, None).await
}

/// Save recovery outputs for an already-created invoice, without another POST.
pub(crate) async fn persist_receive_quote(
    mint_url: String,
    amount: u64,
    quote_id: String,
    invoice: String,
    keyset: ecash_wallet::client::KeysetInfo,
    state: State<'_, AppState>,
    conversion: Option<(String, String)>,
) -> CommandResult<ReceiveLightningQuote> {
    let (mut wallet_guard, path, passphrase) = state.lock_and_get_wallet().await?;
    let w_state = wallet_guard.as_mut().unwrap();
    w_state.cache_mint_keys(
        &mint_url,
        std::collections::HashMap::from([(keyset.id.clone(), keyset.keys.clone())]),
    );

    let desired_amounts = split_for_pocket_change(
        amount,
        w_state.proofs.get(&mint_url).map(Vec::as_slice).unwrap_or(&[]),
    );

    if let Some((id, expected_quote)) = conversion {
        let current = w_state.stable_operations.iter().find(|op| op.id == id)
            .ok_or_else(|| crate::error::CommandError("Conversion wallet changed".into()))?;
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs();
        if current.stage != StableStage::Quoted
            || current.direction != "toSats" || current.quote_json != expected_quote
            || current.mint_url != mint_url || current.mint_quote_id != quote_id
            || current.output_amount != amount.to_string() || current.expires_at <= now {
            return Err(crate::error::CommandError("The reviewed conversion changed during receive preparation".into()));
        }
    }

    if let Some(existing) = w_state.transactions.iter().find(|tx| tx.id == quote_id) {
        if existing.mint_url != mint_url || existing.amount != amount || existing.status != TransactionStatus::Pending
            || !matches!(existing.tx_type, TransactionType::ReceiveLightning(_)) {
            return Err(crate::error::CommandError("Receive quote conflicts with an existing transaction".into()));
        }
        return Ok(ReceiveLightningQuote {quote_id, invoice, amount});
    }
    let previous_index = w_state.derivation_index;
    w_state.advance_derivation_index_past_proofs();

    let mut deriv = TokenDerivation::from_hex(&w_state.seed_hex)
        .map_err(|e| crate::error::CommandError(format!("Derivation error: {}", e)))?;
    deriv.index = w_state.derivation_index;

    let mut sessions = Vec::new();
    let mut outputs = Vec::new();

    for &amt in &desired_amounts {
        let index = deriv.index;
        let sess = deriv.next_session();
        outputs.push(serde_json::json!({
            "amount": amt,
            "id": keyset.id,
            "B_": sess.b_prime_hex()
        }));
        sessions.push((amt, sess, index));
    }

    w_state.derivation_index = deriv.index;

    let pending_tx = Transaction {
        id: quote_id.clone(), // Use quote_id as the transaction ID for easy polling
        tx_type: TransactionType::ReceiveLightning(ReceiveLightningTransactionData {
            quote_id: quote_id.clone(),
            outputs: outputs.clone(),
            blinding_sessions_hex: sessions
                .iter()
                .map(|(_, sess, _)| sess.to_session_hex())
                .collect(),
            invoice: (!invoice.trim().is_empty()).then(|| invoice.clone()),
        }),
        amount,
        fee: 0,
        status: TransactionStatus::Pending,
        timestamp: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs(),
        mint_url: mint_url.clone(),
    };
    w_state.transactions.insert(0, pending_tx);
    w_state.normalize_proofs_for_persistence();
    if let Err(error) = w_state.save_encrypted(&path, &passphrase) {
        w_state.transactions.remove(0);
        w_state.derivation_index = previous_index;
        return Err(error.into());
    }

    Ok(ReceiveLightningQuote {
        quote_id,
        invoice,
        amount,
    })
}
