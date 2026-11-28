use crate::commands::auth::AppState;
use crate::error::CommandResult;
use tauri::State;

#[tauri::command]
pub async fn momo_operations(state: State<'_, AppState>) -> CommandResult<Vec<serde_json::Value>> {
    let (wallet_guard, _, _) = state.lock_and_get_wallet().await?;
    let w_state = wallet_guard.as_ref().unwrap();
    Ok(w_state.momo_operations.clone())
}

#[tauri::command]
pub async fn save_momo_operations(
    operations: Vec<serde_json::Value>,
    state: State<'_, AppState>,
) -> CommandResult<()> {
    let (mut wallet_guard, path, passphrase) = state.lock_and_get_wallet().await?;
    let w_state = wallet_guard.as_mut().unwrap();
    w_state.set_momo_operations(operations);
    w_state.normalize_proofs_for_persistence();
    w_state.save_encrypted(&path, &passphrase)?;
    Ok(())
}
