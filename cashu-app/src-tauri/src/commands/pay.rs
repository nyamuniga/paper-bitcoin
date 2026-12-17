use crate::error::CommandResult;

use crate::commands::auth::AppState;
use ecash_wallet::{client::MintClient, PrefetchedMeltQuote};
use tauri::State;

/// Pre-warm `/v1/keysets` and `/v1/keys` caches for a mint without locking the wallet.
#[tauri::command]
pub async fn warm_mint_cache(mint_url: String) -> CommandResult<()> {
    let client = MintClient::new(&mint_url);
    let _ = client.fetch_keysets_and_active_keyset(false).await;
    Ok(())
}

/// Pre-fetch a BOLT11 melt quote (and warm mint keysets/keys in parallel) while the user
/// reviews a Lightning invoice, without locking the wallet.
#[tauri::command]
pub async fn prefetch_melt_quote(
    invoice: String,
    mint_url: String,
) -> CommandResult<PrefetchedMeltQuote> {
    let quote = ecash_wallet::prefetch_bolt11_melt_quote(&mint_url, &invoice).await?;
    Ok(quote)
}

#[tauri::command]
pub async fn pay_invoice(
    invoice: String,
    mint_url: Option<String>,
    max_total: Option<u64>,
    recovery_id: Option<String>,
    recipient: Option<String>,
    prefetched_quote: Option<PrefetchedMeltQuote>,
    state: State<'_, AppState>,
) -> CommandResult<u64> {
    let (mut wallet_guard, path, passphrase) = state.lock_and_get_wallet().await?;
    let w_state = wallet_guard.as_mut().unwrap();

    let (sats_paid, _preimage) = ecash_wallet::pay_invoice_with_prefetched_quote(
        w_state,
        &path,
        &passphrase,
        &invoice,
        mint_url,
        max_total,
        recovery_id,
        recipient,
        prefetched_quote,
    )
    .await?;

    Ok(sats_paid)
}
