pub mod biometrics;
pub mod native_share;
pub mod nwc;
mod commands;
mod error;

static RUNTIME: std::sync::OnceLock<tokio::runtime::Runtime> = std::sync::OnceLock::new();

fn init_runtime() {
    let rt = RUNTIME.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .thread_stack_size(4 * 1024 * 1024) // 4 MB stack per worker thread
            .enable_all()
            .build()
            .expect("Failed to initialize Tokio runtime")
    });
    tauri::async_runtime::set(rt.handle().clone());
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    init_runtime();

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_http::init())
        .setup(|app| {
            use tauri::Manager;
            use tauri_plugin_store::StoreExt;
            let wallet_path = app.path().app_data_dir().unwrap().join("gui-wallet.json");
            let initial_nwc_enabled = app
                .store("settings.bin")
                .ok()
                .and_then(|s| s.get("nwc_enabled"))
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            app.manage(commands::auth::AppState {
                passphrase: std::sync::Mutex::new(None),
                wallet_path,
                wallet: tokio::sync::Mutex::new(None),
                read_snapshot: std::sync::RwLock::new(None),
                pending_nwc_requests: std::sync::Mutex::new(Vec::new()),
                nwc_enabled: std::sync::atomic::AtomicBool::new(initial_nwc_enabled),
            });
            
            app.manage(commands::spark::SparkState::new());
            
            let app_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                if let Err(e) = crate::nwc::spawn_nwc_listener(app_handle).await {
                    eprintln!("NWC listener error: {}", e);
                }
            });
            
            Ok(())
        })
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(tauri_plugin_opener::init())
        .plugin(biometrics::init_plugin())
        .plugin(native_share::init_plugin());

    builder
        .invoke_handler(tauri::generate_handler![
            commands::wallet::wallet_info,
            commands::wallet::get_seed_hex,
            commands::wallet::get_backup_key_hex,
            commands::wallet::derive_backup_key_from_mnemonic,
            commands::wallet::get_custom_nostr_key,
            commands::wallet::set_custom_nostr_key,
            commands::wallet::set_default_nostr_key,
            commands::wallet::get_recovery_words,
            commands::wallet::add_mint,
            commands::wallet::remove_mint,
            commands::wallet::sync_mints_from_backup,
            commands::wallet::clean_wallet,
            commands::issue::check_mints_nut11,
            commands::issue::issue_note,
            commands::issue::issue_note_direct,
            commands::issue::issue_note_direct_batch,
            commands::issue::get_pdf_from_bin,
            commands::issue::get_batch_sheet_pdfs,
            commands::history::get_note_pdf,
            commands::verify::decode_bin,
            commands::verify::verify_note,
            commands::verify::verify_note_offline,
            commands::verify::check_note_spend_state,
            commands::redeem::redeem_note,
            commands::redeem::redeem_note_direct,
            commands::redeem::reclaim_issued_note,
            commands::redeem::save_note_for_later,
            commands::redeem::claim_saved_note,
            commands::pay::warm_mint_cache,
            commands::pay::prefetch_melt_quote,
            commands::pay::pay_invoice,
            commands::momo::momo_operations,
            commands::momo::save_momo_operations,
            commands::ecash_invoice::ecash_invoices,
            commands::ecash_invoice::ecash_save_invoice,
            commands::ecash_invoice::ecash_invoice,
            commands::ecash_invoice::ecash_invoice_payment,
            commands::ecash_invoice::ecash_invoice_relays,
            commands::payment_request::ecash_payment_quote,
            commands::payment_request::ecash_resume_payment,
            commands::payment_request::ecash_validate_payment,
            commands::send::send_ecash,
            commands::send::send_ecash_v2,
            commands::send::receive_ecash,
            commands::send::save_ecash_for_later,
            commands::send::get_nearest_offline_send_amounts,
            commands::receive::receive_lightning,
            commands::auth::is_wallet_setup,
            commands::auth::auto_login,
            commands::auth::unlock_wallet,
            commands::auth::lock_wallet,
            commands::auth::is_wallet_unlocked,
            commands::auth::verify_passphrase,
            commands::auth::reset_wallet,
            commands::auth::create_wallet,
            commands::auth::restore_wallet,
            commands::auth::get_biometric_status,
            commands::auth::enable_biometric_unlock,
            commands::auth::disable_biometric_unlock,
            commands::auth::unlock_wallet_biometric,
            commands::history::get_transactions,
            commands::history::get_transaction_detail,
            commands::history::retry_mint,
            commands::history::check_transaction_status,
            commands::history::check_token_spend_status,
            commands::history::check_issue_status,
            commands::history::inspect_quote,
            commands::history::restore_tx_from_quote,
            crate::nwc::get_nwc_uri,
            crate::nwc::enable_nwc,
            crate::nwc::disable_nwc,
            crate::nwc::reset_nwc_keys,
            crate::nwc::get_nwc_config,
            crate::nwc::set_nwc_config,
            crate::nwc::set_app_default_mint,
            crate::nwc::get_pending_nwc_requests,
            crate::nwc::approve_nwc_request,
            crate::nwc::reject_nwc_request,
            commands::stable::stable_operations,
            commands::stable::stable_mint_quote_preview,
            commands::stable::stable_accept_mint_quote,
            commands::stable::stable_recover_legacy_conversion,
            commands::stable::stable_prepare_return,
            commands::stable::stable_funding_quote,
            commands::stable::stable_begin,
            commands::stable::stable_refresh_quote,
            commands::stable::stable_fund,
            commands::stable::stable_advance,
            commands::stable::stable_recover_unsubmitted_conversion,
            commands::spark::spark_get_config,
            commands::spark::spark_get_limits,
            commands::spark::spark_is_sending,
            commands::spark::spark_validate_address,
            commands::spark::spark_quote_cashu_melt,
            commands::spark::spark_melt_to_spark,
            commands::spark::spark_topup_for_send,
            commands::spark::spark_finalize_onchain_send,
            commands::spark::spark_clear_sending,
            commands::spark::spark_prepare_onchain_receive,
            commands::spark::spark_prepare_mint_from_spark,
            commands::spark::spark_complete_mint_from_spark,
            commands::spark::spark_abort_unpaid_mint_from_spark,
            crate::native_share::share_text,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
pub mod utils;
