use crate::error::{CommandError, CommandResult};
use serde::{Deserialize, Serialize};

use crate::commands::auth::AppState;
use tauri::State;

#[derive(Debug, Serialize, Deserialize)]
pub struct WalletInfo {
    pub is_initialized: bool,
    pub balance_sats: u64,
    pub mnemonic: Option<String>,
    pub mint_balances: std::collections::HashMap<String, u64>,
}

#[tauri::command]
pub async fn wallet_info(state: State<'_, AppState>) -> CommandResult<WalletInfo> {
    // Fast non-blocking path when unlocked: try reading live in-memory state first (avoiding
    // a sync `path.exists()` syscall), and if a slow mint operation currently holds the wallet
    // mutex, serve the latest committed read snapshot instead of stalling UI refreshes.
    if state.get_passphrase().is_ok() {
        match state.wallet.try_lock() {
            Ok(guard) => {
                if let Some(ref w_state) = *guard {
                    let mut balances = w_state.balance_by_mint();
                    for mint in &w_state.mints {
                        balances.entry(mint.clone()).or_insert(0);
                    }
                    return Ok(WalletInfo {
                        is_initialized: true,
                        balance_sats: w_state.total_balance(),
                        mnemonic: None,
                        mint_balances: balances,
                    });
                }
            }
            Err(_) => {
                if let Some(snap) = state.read_wallet_snapshot() {
                    return Ok(WalletInfo {
                        is_initialized: true,
                        balance_sats: snap.balance_sats,
                        mnemonic: None,
                        mint_balances: snap.mint_balances.clone(),
                    });
                }
            }
        }
    }

    let path = state.wallet_path.clone();
    if !path.exists() {
        return Ok(WalletInfo {
            is_initialized: false,
            balance_sats: 0,
            mnemonic: None,
            mint_balances: std::collections::HashMap::new(),
        });
    }

    let (wallet_guard, _, _) = state.lock_and_get_wallet().await?;
    let w_state = wallet_guard.as_ref().unwrap();

    let mut balances = w_state.balance_by_mint();
    for mint in &w_state.mints {
        balances.entry(mint.clone()).or_insert(0);
    }

    Ok(WalletInfo {
        is_initialized: true,
        balance_sats: w_state.total_balance(),
        mnemonic: None, // Don't return mnemonic normally
        mint_balances: balances,
    })
}

#[derive(Debug, Serialize, Deserialize)]
pub struct MnemonicBackupKeyMaterial {
    pub backup_privkey_hex: String,
    pub seed_hex: String,
}

#[tauri::command]
pub async fn get_seed_hex(state: State<'_, AppState>) -> CommandResult<String> {
    let (wallet_guard, _, _) = state.lock_and_get_wallet().await?;
    let w_state = wallet_guard.as_ref().unwrap();
    Ok(w_state.seed_hex.clone())
}

#[tauri::command]
pub async fn get_backup_key_hex(state: State<'_, AppState>) -> CommandResult<String> {
    let (wallet_guard, _, _) = state.lock_and_get_wallet().await?;
    let w_state = wallet_guard.as_ref().unwrap();
    let deriv = ecash_core::derivation::TokenDerivation::from_hex(&w_state.seed_hex)
        .map_err(|e| CommandError(format!("Invalid wallet seed: {}", e)))?;
    Ok(deriv.derive_nostr_backup_privkey_hex())
}

#[tauri::command]
pub async fn derive_backup_key_from_mnemonic(
    mnemonic: String,
) -> CommandResult<MnemonicBackupKeyMaterial> {
    let normalized = mnemonic.split_whitespace().collect::<Vec<_>>().join(" ");
    let seed_hex = ecash_wallet::mnemonic_to_seed_hex(&normalized)?;
    let deriv = ecash_core::derivation::TokenDerivation::from_hex(&seed_hex)
        .map_err(|e| CommandError(format!("Invalid wallet seed: {}", e)))?;
    Ok(MnemonicBackupKeyMaterial {
        backup_privkey_hex: deriv.derive_nostr_backup_privkey_hex(),
        seed_hex,
    })
}

#[tauri::command]
pub async fn get_custom_nostr_key(state: State<'_, AppState>) -> CommandResult<Option<String>> {
    let (wallet_guard, _, _) = state.lock_and_get_wallet().await?;
    let w_state = wallet_guard.as_ref().unwrap();
    Ok(w_state.custom_nostr_key.clone())
}

#[tauri::command]
pub async fn set_custom_nostr_key(key: Option<String>, state: State<'_, AppState>) -> CommandResult<bool> {
    let (mut wallet_guard, path, passphrase) = state.lock_and_get_wallet().await?;
    let w_state = wallet_guard.as_mut().unwrap();
    w_state.custom_nostr_key = key;
    w_state.normalize_proofs_for_persistence();
    w_state.save_encrypted(&path, &passphrase)?;

    Ok(true)
}

#[tauri::command]
pub async fn set_default_nostr_key(key: String, state: State<'_, AppState>) -> CommandResult<bool> {
    let (mut wallet_guard, path, passphrase) = state.lock_and_get_wallet().await?;
    let w_state = wallet_guard.as_mut().unwrap();
    if w_state.default_nostr_key.as_deref() != Some(&key) {
        w_state.default_nostr_key = Some(key);
        w_state.normalize_proofs_for_persistence();
        w_state.save_encrypted(&path, &passphrase)?;
    }

    Ok(true)
}

#[tauri::command]
pub async fn get_recovery_words(state: State<'_, AppState>) -> CommandResult<Vec<String>> {
    let (wallet_guard, _, _) = state.lock_and_get_wallet().await?;
    let w_state = wallet_guard.as_ref().unwrap();
    if let Some(ref m) = w_state.mnemonic {
        Ok(m.split_whitespace().map(|s| s.to_string()).collect())
    } else {
        Err(CommandError("No recovery words stored.".to_string()))
    }
}

#[tauri::command]
pub async fn remove_mint(mint_url: String, state: State<'_, AppState>) -> CommandResult<()> {
    let (mut wallet_guard, path, passphrase) = state.lock_and_get_wallet().await?;
    let w_state = wallet_guard.as_mut().unwrap();
    w_state.remove_mint(&mint_url)?;
    w_state.normalize_proofs_for_persistence();
    w_state.save_encrypted(&path, &passphrase)?;

    Ok(())
}

#[tauri::command]
pub async fn add_mint(mint_url: String, state: State<'_, AppState>) -> CommandResult<()> {
    let mint_url = ecash_wallet::state::normalize_mint_url(&mint_url);

    // Check if the wallet is initialized
    let path = state.wallet_path.clone();
    if !path.exists() {
        return Err(CommandError("Wallet not initialized".to_string()));
    }

    {
        let (wallet_guard, _, _) = state.lock_and_get_wallet().await?;
        let w_state = wallet_guard.as_ref().unwrap();
        if w_state.mints.contains(&mint_url) {
            return Err(CommandError("Mint is already in the wallet".to_string()));
        }
    }

    // Try to fetch the keys to verify the mint is valid and responsive
    let client = ecash_wallet::client::MintClient::new(&mint_url);
    let keyset = client
        .fetch_keyset()
        .await
        .map_err(|e| CommandError(format!("Failed to connect to mint or fetch keys: {}", e)))?;

    let (mut wallet_guard, path, passphrase) = state.lock_and_get_wallet().await?;
    let w_state = wallet_guard.as_mut().unwrap();
    if w_state.mints.contains(&mint_url) {
        return Err(CommandError("Mint is already in the wallet".to_string()));
    }
    w_state.cache_mint_keys(
        &mint_url,
        std::collections::HashMap::from([(keyset.id, keyset.keys)]),
    );
    w_state.normalize_proofs_for_persistence();
    w_state.save_encrypted(&path, &passphrase)?;

    Ok(())
}

#[derive(Debug, Serialize, Deserialize)]
pub struct BackupMintSyncResult {
    pub added_mints: Vec<String>,
    pub restored_sats: u64,
}

#[tauri::command]
pub async fn sync_mints_from_backup(
    mint_urls: Vec<String>,
    state: State<'_, AppState>,
) -> CommandResult<BackupMintSyncResult> {
    let (mut wallet_guard, path, passphrase) = state.lock_and_get_wallet().await?;
    let w_state = wallet_guard.as_mut().unwrap();

    let mut added_mints = Vec::new();
    for raw in mint_urls {
        let normalized = ecash_wallet::state::normalize_mint_url(&raw);
        if normalized.is_empty() {
            continue;
        }
        if !w_state.mints.contains(&normalized) {
            w_state.ensure_mint(&normalized);
            added_mints.push(normalized);
        }
    }

    let restored_sats = if !added_mints.is_empty() {
        ecash_wallet::restore::restore_from_mints(
            w_state,
            &path,
            &passphrase,
            added_mints.clone(),
            None,
        )
        .await
        .unwrap_or(0)
    } else {
        0
    };

    if !added_mints.is_empty() {
        w_state.normalize_proofs_for_persistence();
        w_state.save_encrypted(&path, &passphrase)?;
    }

    Ok(BackupMintSyncResult {
        added_mints,
        restored_sats,
    })
}

#[tauri::command]
pub async fn clean_wallet(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
) -> CommandResult<ecash_wallet::restore::CleanWalletResult> {
    let path = state.wallet_path.clone();
    if !path.exists() {
        return Err(CommandError("Wallet not initialized".to_string()));
    }

    let (mut wallet_guard, path, passphrase) = state.lock_and_get_wallet().await?;
    let w_state = wallet_guard.as_mut().unwrap();

    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let app = app_handle.clone();
    tokio::spawn(async move {
        while let Some(msg) = rx.recv().await {
            use tauri::Emitter;
            app.emit("clean-wallet-progress", msg).ok();
        }
    });

    let res =
        ecash_wallet::restore::clean_wallet_proofs(w_state, &path, &passphrase, Some(tx)).await?;

    Ok(res)
}

#[cfg(test)]
mod contract_tests {
    use super::WalletInfo;
    use ecash_core::types::{
        MintTransactionData, Transaction, TransactionStatus, TransactionType,
    };
    use serde_json::Value;
    use std::collections::HashMap;

    fn fixture() -> Value {
        serde_json::from_str(include_str!(
            "../../../tests/fixtures/native-wallet-responses.json"
        ))
        .expect("native wallet response fixture must be valid JSON")
    }

    #[test]
    fn wallet_info_serialization_matches_frontend_fixture() {
        let responses = [
            WalletInfo {
                is_initialized: false,
                balance_sats: 0,
                mnemonic: None,
                mint_balances: HashMap::new(),
            },
            WalletInfo {
                is_initialized: true,
                balance_sats: 42_000,
                mnemonic: None,
                mint_balances: HashMap::from([
                    ("https://mint.example".to_string(), 42_000),
                    ("https://empty-mint.example".to_string(), 0),
                ]),
            },
        ];

        assert_eq!(
            serde_json::to_value(responses).expect("wallet info must serialize"),
            fixture()["wallet_info"]
        );
    }

    #[test]
    fn transaction_serialization_matches_frontend_fixture() {
        let transactions: Vec<_> = [
            TransactionStatus::Pending,
            TransactionStatus::Success,
            TransactionStatus::Failed,
            TransactionStatus::FailedMintError,
        ]
        .into_iter()
        .map(|status| {
            // New native statuses must also be represented in the shared fixture.
            let index = match &status {
                TransactionStatus::Pending => 0,
                TransactionStatus::Success => 1,
                TransactionStatus::Failed => 2,
                TransactionStatus::FailedMintError => 3,
            };
            Transaction {
                id: format!("tx-{index}"),
                tx_type: TransactionType::Mint(MintTransactionData {
                    quote_id: "fixture-quote".to_string(),
                    outputs: Vec::new(),
                    blinding_sessions_hex: Vec::new(),
                }),
                amount: 100,
                fee: 1,
                status,
                timestamp: 1_700_000_000 + index,
                mint_url: "https://mint.example".to_string(),
            }
        })
        .collect();

        assert_eq!(
            serde_json::to_value(transactions).expect("transactions must serialize"),
            fixture()["transactions"]
        );
    }
}
