use anyhow::{Result, Context};
use tauri::{AppHandle, Manager};

use tauri_plugin_store::StoreExt;
use serde::{Deserialize, Serialize};

use nostr_sdk::prelude::*;
use nostr_sdk::nips::nip47::{
    GetInfoResponse, Method, PayInvoiceResponse, Request, RequestParams, Response,
    ResponseResult,
};

use crate::commands::auth::AppState;
use ecash_wallet::WalletState;

use lightning_invoice::Bolt11Invoice as Invoice;
use std::collections::{HashSet, VecDeque};
use std::str::FromStr;
use std::sync::atomic::{AtomicU64, Ordering};
use tauri::State;

static NWC_LISTENER_GEN: AtomicU64 = AtomicU64::new(0);
const MAX_PROCESSED_NWC_EVENTS: usize = 500;

#[derive(Default)]
struct ProcessedEventLog {
    order: VecDeque<String>,
    set: HashSet<String>,
}

impl ProcessedEventLog {
    fn from_vec(ids: Vec<String>) -> Self {
        let mut log = Self::default();
        for id in ids {
            log.insert(id);
        }
        log
    }

    fn insert(&mut self, id: String) -> bool {
        if !self.set.insert(id.clone()) {
            return false;
        }
        self.order.push_back(id);
        while self.order.len() > MAX_PROCESSED_NWC_EVENTS {
            if let Some(oldest) = self.order.pop_front() {
                self.set.remove(&oldest);
            }
        }
        true
    }

    fn to_vec(&self) -> Vec<String> {
        self.order.iter().cloned().collect()
    }
}

fn load_processed_nwc_events(app: &AppHandle) -> ProcessedEventLog {
    let ids = app
        .store("settings.bin")
        .ok()
        .and_then(|store| store.get("nwc_processed_event_ids"))
        .and_then(|val| serde_json::from_value::<Vec<String>>(val).ok())
        .unwrap_or_default();
    ProcessedEventLog::from_vec(ids)
}

fn save_processed_nwc_events(app: &AppHandle, log: &ProcessedEventLog, last_sync: Option<u64>) {
    if let Ok(store) = app.store("settings.bin") {
        store.set("nwc_processed_event_ids", serde_json::json!(log.to_vec()));
        if let Some(sync_ts) = last_sync {
            store.set("last_nwc_sync_time", serde_json::json!(sync_ts));
        }
        let _ = store.save();
    }
}

fn load_pending_nwc_requests(app: &AppHandle) -> Vec<PendingNwcRequest> {
    app.store("settings.bin")
        .ok()
        .and_then(|store| store.get("nwc_pending_requests"))
        .and_then(|val| serde_json::from_value::<Vec<PendingNwcRequest>>(val).ok())
        .unwrap_or_default()
}

fn save_pending_nwc_requests(app: &AppHandle, queue: &[PendingNwcRequest]) {
    if let Ok(store) = app.store("settings.bin") {
        store.set("nwc_pending_requests", serde_json::json!(queue));
        let _ = store.save();
    }
}

fn nwc_settled_at_status(status: &ecash_core::types::TransactionStatus, timestamp: u64) -> Option<u64> {
    match status {
        ecash_core::types::TransactionStatus::Success => Some(timestamp),
        _ => None,
    }
}

#[cfg(test)]
fn nwc_settled_at(tx: &ecash_core::types::Transaction) -> Option<u64> {
    nwc_settled_at_status(&tx.status, tx.timestamp)
}

#[derive(Serialize, Deserialize, Clone)]
pub struct PendingNwcRequest {
    pub event_id: String,
    pub invoice: String,
    pub amount_msats: u64,
    pub created_at: u64,
    pub raw_event: String,
}

const NWC_RELAYS: &[&str] = &[
    "wss://relay.primal.net",
    "wss://nos.lol",
    "wss://relay.getalby.com/v1",
];

#[tauri::command]
pub fn get_nwc_uri(app: tauri::AppHandle) -> Result<String, String> {
    let store = app.store("settings.bin").map_err(|e| e.to_string())?;
    
    let secret_hex = if let Some(val) = store.get("nwc_secret_key") {
        val.as_str().unwrap_or_default().to_string()
    } else {
        let key = SecretKey::generate();
        let hex = key.to_secret_hex();
        store.set("nwc_secret_key", serde_json::json!(hex));
        store.save().map_err(|e| e.to_string())?;
        hex
    };

    let secret_key = SecretKey::from_hex(&secret_hex).map_err(|e| e.to_string())?;
    let pubkey = Keys::new(secret_key).public_key();
    
    // NWC URI Format: nostr+walletconnect://<pubkey>?relay=<relay>&secret=<client_secret>
    // For a provider, we generate a random client secret for the connection if one doesn't exist.
    let client_secret_hex = if let Some(val) = store.get("nwc_client_secret") {
        val.as_str().unwrap_or_default().to_string()
    } else {
        let key = SecretKey::generate();
        let hex = key.to_secret_hex();
        store.set("nwc_client_secret", serde_json::json!(hex));
        store.save().map_err(|e| e.to_string())?;
        hex
    };

    let mut uri = format!("nostr+walletconnect://{}?", pubkey.to_string());
    for relay in NWC_RELAYS {
        uri.push_str(&format!("relay={}&", relay));
    }
    uri.push_str(&format!("secret={}", client_secret_hex));
    Ok(uri)
}

#[derive(Serialize, Deserialize)]
pub struct NwcConfig {
    mint_url: Option<String>,
    payment_limit_sats: Option<u64>,
}

#[tauri::command]
pub fn get_nwc_config(app: tauri::AppHandle) -> Result<NwcConfig, String> {
    let store = app.store("settings.bin").map_err(|e| e.to_string())?;
    let mint_url = store.get("nwc_mint_url").and_then(|v| v.as_str().map(|s| s.to_string()));
    let payment_limit_sats = store.get("nwc_payment_limit_sats").and_then(|v| v.as_u64());
    Ok(NwcConfig {
        mint_url,
        payment_limit_sats,
    })
}

#[tauri::command]
pub fn set_nwc_config(app: tauri::AppHandle, mint_url: Option<String>, limit_sats: Option<u64>) -> Result<(), String> {
    let store = app.store("settings.bin").map_err(|e| e.to_string())?;
    
    if let Some(url) = mint_url {
        store.set("nwc_mint_url", serde_json::json!(url));
    } else {
        store.delete("nwc_mint_url");
    }
    
    if let Some(limit) = limit_sats {
        store.set("nwc_payment_limit_sats", serde_json::json!(limit));
    } else {
        store.delete("nwc_payment_limit_sats");
    }
    
    store.save().map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn set_app_default_mint(app: tauri::AppHandle, mint_url: Option<String>) -> Result<(), String> {
    let store = app.store("settings.bin").map_err(|e| e.to_string())?;
    
    if let Some(url) = mint_url {
        store.set("app_default_mint", serde_json::json!(url));
    } else {
        store.delete("app_default_mint");
    }
    
    store.save().map_err(|e| e.to_string())?;
    Ok(())
}

fn get_authorized_nwc_client_pubkey(app: &AppHandle) -> Option<PublicKey> {
    let store = app.store("settings.bin").ok()?;
    let client_secret_hex = store.get("nwc_client_secret")?.as_str()?.to_string();
    let secret_key = SecretKey::from_hex(&client_secret_hex).ok()?;
    Some(Keys::new(secret_key).public_key())
}

#[tauri::command]
pub fn enable_nwc(app: tauri::AppHandle) -> Result<bool, String> {
    // To enable NWC, we force "Remember Me" so the daemon can decrypt the wallet in the background.
    let state = app.state::<AppState>();
    let passphrase = { state.passphrase.lock().unwrap().clone() };
    if let Some(p) = passphrase {
        crate::commands::auth::save_passphrase(&app, &p);

        if let Ok(settings) = app.store("settings.bin") {
            settings.set("nwc_enabled", serde_json::json!(true));
            let _ = settings.save();
        }
        state
            .nwc_enabled
            .store(true, std::sync::atomic::Ordering::SeqCst);
        Ok(true)
    } else {
        Err("Wallet must be unlocked to enable NWC".to_string())
    }
}

#[tauri::command]
pub fn disable_nwc(app: tauri::AppHandle) -> Result<bool, String> {
    let state = app.state::<AppState>();
    state
        .nwc_enabled
        .store(false, std::sync::atomic::Ordering::SeqCst);
    clear_active_nwc_client();
    if let Ok(mut queue) = state.pending_nwc_requests.lock() {
        queue.clear();
        save_pending_nwc_requests(&app, &queue);
    }
    if let Ok(settings) = app.store("settings.bin") {
        settings.set("nwc_enabled", serde_json::json!(false));
        let _ = settings.save();
    }
    Ok(true)
}

#[tauri::command]
pub fn reset_nwc_keys(app: tauri::AppHandle) -> Result<String, String> {
    let store = app.store("settings.bin").map_err(|e| e.to_string())?;
    let state = app.state::<AppState>();
    clear_active_nwc_client();
    if let Ok(mut queue) = state.pending_nwc_requests.lock() {
        queue.clear();
        save_pending_nwc_requests(&app, &queue);
    }
    
    // Generate new provider keys
    let new_secret_key = SecretKey::generate();
    let new_hex = new_secret_key.to_secret_hex();
    store.set("nwc_secret_key", serde_json::json!(new_hex));
    
    // Generate new client secret
    let new_client_secret = SecretKey::generate();
    let new_client_hex = new_client_secret.to_secret_hex();
    store.set("nwc_client_secret", serde_json::json!(new_client_hex));
    store.set("nwc_processed_event_ids", serde_json::json!(Vec::<String>::new()));
    
    store.save().map_err(|e| e.to_string())?;

    // Respawn NWC listener on the newly rotated keypair so the old listener retires immediately.
    let respawn_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = spawn_nwc_listener(respawn_handle).await {
            eprintln!("Failed to respawn NWC listener after key reset: {}", e);
        }
    });
    
    let pubkey = Keys::new(new_secret_key).public_key();
    let mut uri = format!("nostr+walletconnect://{}?", pubkey.to_string());
    for relay in NWC_RELAYS {
        uri.push_str(&format!("relay={}&", relay));
    }
    uri.push_str(&format!("secret={}&lud16=bitnotes@ecash.wallet", new_client_hex));
    
    Ok(uri)
}

#[tauri::command]
pub fn get_pending_nwc_requests(state: State<'_, AppState>) -> Result<Vec<PendingNwcRequest>, String> {
    let queue = state.pending_nwc_requests.lock().unwrap();
    Ok(queue.clone())
}

static ACTIVE_NWC_CLIENT: std::sync::OnceLock<std::sync::Mutex<Option<(u64, Client, Keys)>>> =
    std::sync::OnceLock::new();

fn active_nwc_client_slot() -> &'static std::sync::Mutex<Option<(u64, Client, Keys)>> {
    ACTIVE_NWC_CLIENT.get_or_init(|| std::sync::Mutex::new(None))
}

fn clear_active_nwc_client() {
    if let Ok(mut slot) = active_nwc_client_slot().lock() {
        *slot = None;
    }
}

async fn get_or_create_nwc_client(app: &AppHandle) -> Result<(Client, Keys, bool)> {
    let current_gen = NWC_LISTENER_GEN.load(Ordering::SeqCst);
    if let Ok(slot) = active_nwc_client_slot().lock() {
        if let Some((gen, client, keys)) = slot.as_ref() {
            if *gen == current_gen {
                return Ok((client.clone(), keys.clone(), false));
            }
        }
    }
    let (client, keys) = create_temp_nwc_client(app).await?;
    Ok((client, keys, true))
}

async fn create_temp_nwc_client(app: &AppHandle) -> Result<(Client, Keys)> {
    let store = app.store("settings.bin")?;
    let secret_key = if let Some(val) = store.get("nwc_secret_key") {
        let hex = val.as_str().context("nwc_secret_key must be a string")?;
        SecretKey::from_hex(hex)?
    } else {
        return Err(anyhow::anyhow!("NWC not initialized"));
    };
    
    let keys = Keys::new(secret_key);
    let client = Client::new(keys.clone());
    for relay in NWC_RELAYS {
        let _ = client.add_relay(*relay).await;
    }
    client.connect().await;
    Ok((client, keys))
}

#[tauri::command]
pub async fn approve_nwc_request(event_id: String, app: tauri::AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let pending_req = {
        let mut queue = state.pending_nwc_requests.lock().unwrap();
        let idx = queue.iter().position(|r| r.event_id == event_id).ok_or_else(|| "Request not found".to_string())?;
        let removed = queue.remove(idx);
        save_pending_nwc_requests(&app, &queue);
        removed
    };

    if let Ok(event) = serde_json::from_str::<Event>(&pending_req.raw_event) {
        if get_authorized_nwc_client_pubkey(&app) != Some(event.pubkey) {
            return Err("Unauthorized NWC client pubkey".to_string());
        }
    }
    
    // Pay the invoice
    match handle_pay_invoice(&app, &pending_req.invoice, &pending_req.event_id).await {
        Ok((preimage, fees_paid_msats)) => {
            // Send NIP-47 response using the active listener client when available.
            if let Ok(event) = serde_json::from_str::<Event>(&pending_req.raw_event) {
                if let Ok((client, keys, is_temp)) = get_or_create_nwc_client(&app).await {
                    let resp = Response {
                        result_type: Method::PayInvoice,
                        error: None,
                        result: Some(ResponseResult::PayInvoice(PayInvoiceResponse {
                            preimage,
                            fees_paid: Some(fees_paid_msats),
                        })),
                    };
                    let _ = send_nip47_response(&client, &keys, &event, resp).await;
                    if is_temp {
                        let _ = client.disconnect().await;
                    }
                }
            }
            use tauri::Emitter;
            let _ = app.emit("nwc_queue_updated", ());
            Ok(())
        },
        Err(e) => {
            if let Ok(event) = serde_json::from_str::<Event>(&pending_req.raw_event) {
                if let Ok((client, keys, is_temp)) = get_or_create_nwc_client(&app).await {
                    let _ = send_nip47_error(&client, &keys, &event, Method::PayInvoice, "PAYMENT_FAILED", &e.to_string()).await;
                    if is_temp {
                        let _ = client.disconnect().await;
                    }
                }
            }
            Err(e.to_string())
        }
    }
}

#[tauri::command]
pub async fn reject_nwc_request(event_id: String, app: tauri::AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let pending_req = {
        let mut queue = state.pending_nwc_requests.lock().unwrap();
        let idx = queue.iter().position(|r| r.event_id == event_id).ok_or_else(|| "Request not found".to_string())?;
        let removed = queue.remove(idx);
        save_pending_nwc_requests(&app, &queue);
        removed
    };
    
    if let Ok(event) = serde_json::from_str::<Event>(&pending_req.raw_event) {
        if let Ok((client, keys, is_temp)) = get_or_create_nwc_client(&app).await {
            let _ = send_nip47_error(&client, &keys, &event, Method::PayInvoice, "UNAUTHORIZED", "User rejected the request").await;
            if is_temp {
                let _ = client.disconnect().await;
            }
        }
    }
    
    use tauri::Emitter;
    let _ = app.emit("nwc_queue_updated", ());
    Ok(())
}

pub async fn spawn_nwc_listener(app: AppHandle) -> Result<()> {
    // Attempt to load the NWC keys from the store.
    let store = app.store("settings.bin")?;
    
    let secret_key = if let Some(val) = store.get("nwc_secret_key") {
        let hex = val.as_str().context("nwc_secret_key must be a string")?;
        SecretKey::from_hex(hex)?
    } else {
        let key = SecretKey::generate();
        store.set("nwc_secret_key", serde_json::json!(key.to_secret_hex()));
        store.save()?;
        key
    };

    let keys = Keys::new(secret_key);
    let pubkey = keys.public_key();
    
    let client = Client::new(keys.clone());
    for relay in NWC_RELAYS {
        let _ = client.add_relay(*relay).await;
    }
    client.connect().await;

    // Fetch last sync time
    let mut last_sync: u64 = 0;
    if let Some(val) = store.get("last_nwc_sync_time") {
        if let Some(t) = val.as_u64() {
            last_sync = t;
        }
    }
    let since_timestamp = if last_sync > 0 {
        Timestamp::from_secs(last_sync)
    } else {
        Timestamp::now()
    };

    // We only care about NIP-47 requests sent to our pubkey.
    let filter = Filter::new()
        .pubkey(pubkey)
        .kind(Kind::WalletConnectRequest)
        .since(since_timestamp);
    client.subscribe(filter, None).await?;

    println!("NWC Listener started on pubkey {}", pubkey.to_bech32()?);

    let app_handle = app.clone();
    let listener_gen = NWC_LISTENER_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    if let Ok(mut slot) = active_nwc_client_slot().lock() {
        *slot = Some((listener_gen, client.clone(), keys.clone()));
    }

    // Hydrate any persisted pending manual-approval NWC requests across restarts.
    {
        let persisted = load_pending_nwc_requests(&app_handle);
        if !persisted.is_empty() {
            let state = app_handle.state::<AppState>();
            let mut queue = state.pending_nwc_requests.lock().unwrap();
            for req in persisted {
                if !queue.iter().any(|existing| existing.event_id == req.event_id) {
                    queue.push(req);
                }
            }
        }
    }
    
    tokio::spawn(async move {
        let mut processed_events = load_processed_nwc_events(&app_handle);
        let mut notifications = client.notifications();
        
        loop {
            if NWC_LISTENER_GEN.load(Ordering::SeqCst) != listener_gen {
                let _ = client.disconnect().await;
                break;
            }
            let notification = match notifications.recv().await {
                Ok(n) => n,
                Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                    eprintln!("NWC notification stream lagged by {} event(s); continuing", skipped);
                    continue;
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            };
            if NWC_LISTENER_GEN.load(Ordering::SeqCst) != listener_gen {
                let _ = client.disconnect().await;
                break;
            }
            if let RelayPoolNotification::Event { event, .. } = notification {
                if event.kind == Kind::WalletConnectRequest {
                    let state = app_handle.state::<AppState>();
                    if !state.nwc_enabled.load(std::sync::atomic::Ordering::SeqCst) {
                        continue;
                    }

                    if event.verify().is_err() {
                        eprintln!("Rejected NWC request with invalid Nostr signature");
                        continue;
                    }

                    let Some(authorized_pubkey) = get_authorized_nwc_client_pubkey(&app_handle) else {
                        eprintln!("Rejected NWC request: no authorized nwc_client_secret configured");
                        continue;
                    };
                    if event.pubkey != authorized_pubkey {
                        eprintln!(
                            "Rejected unauthorized NWC request from pubkey {} (expected {})",
                            event.pubkey, authorized_pubkey
                        );
                        continue;
                    }

                    let event_id_hex = event.id.to_hex();
                    if !processed_events.insert(event_id_hex.clone()) {
                        continue;
                    }
                    // Persist processed event IDs and last sync timestamp in one single store save.
                    let updated_sync = if event.created_at.as_secs() > last_sync {
                        last_sync = event.created_at.as_secs();
                        Some(last_sync)
                    } else {
                        None
                    };
                    save_processed_nwc_events(&app_handle, &processed_events, updated_sync);
                    
                    let req = match nip47_request_from_event(&keys, &event) {
                        Ok(r) => r,
                        Err(e) => {
                            eprintln!("Failed to parse NIP-47 request: {}", e);
                            continue;
                        }
                    };
                    
                    println!("Received NWC method: {:?}", req.method);
                    
                    if req.method == Method::PayInvoice {
                        if let RequestParams::PayInvoice(params) = req.params {
                            let invoice = params.invoice;
                            let created_at_secs = event.created_at.as_secs();
                            let now_secs = Timestamp::now().as_secs();
                            
                            // If delayed > 5 mins (300 secs)
                            if now_secs.saturating_sub(created_at_secs) > 300 {
                                let amount_msats = match Invoice::from_str(&invoice) {
                                    Ok(inv) => inv.amount_milli_satoshis().unwrap_or(0),
                                    Err(_) => 0,
                                };
                                
                                let pending = PendingNwcRequest {
                                    event_id: event_id_hex.clone(),
                                    invoice: invoice.clone(),
                                    amount_msats,
                                    created_at: created_at_secs,
                                    raw_event: serde_json::to_string(&event).unwrap_or_default(),
                                };
                                
                                let state = app_handle.state::<AppState>();
                                {
                                    let mut queue = state.pending_nwc_requests.lock().unwrap();
                                    queue.push(pending);
                                    save_pending_nwc_requests(&app_handle, &queue);
                                }
                                
                                use tauri::Emitter;
                                let _ = app_handle.emit("nwc_delayed_request_added", ());
                                continue;
                            }
                            
                            // Decouple Lightning payment execution from the broadcast receive loop
                            // so slow payments never cause RecvError::Lagged.
                            let app_for_pay = app_handle.clone();
                            let client_for_pay = client.clone();
                            let keys_for_pay = keys.clone();
                            let event_for_pay = event.clone();
                            tokio::spawn(async move {
                                match handle_pay_invoice(&app_for_pay, &invoice, &event_id_hex).await {
                                    Ok((preimage, fees_paid_msats)) => {
                                        let resp = Response {
                                            result_type: Method::PayInvoice,
                                            error: None,
                                            result: Some(ResponseResult::PayInvoice(PayInvoiceResponse {
                                                preimage,
                                                fees_paid: Some(fees_paid_msats),
                                            })),
                                        };
                                        let _ = send_nip47_response(&client_for_pay, &keys_for_pay, &event_for_pay, resp).await;
                                    }
                                    Err(e) => {
                                        eprintln!("NWC PayInvoice error: {}", e);
                                        let _ = send_nip47_error(&client_for_pay, &keys_for_pay, &event_for_pay, Method::PayInvoice, "PAYMENT_FAILED", &e.to_string()).await;
                                    }
                                }
                            });
                        }
                    } else if req.method == Method::GetInfo {
                        let client_for_resp = client.clone();
                        let keys_for_resp = keys.clone();
                        let event_for_resp = event.clone();
                        tokio::spawn(async move {
                            let resp = Response {
                                result_type: Method::GetInfo,
                                error: None,
                                result: Some(ResponseResult::GetInfo(GetInfoResponse {
                                    alias: Some("BitNotes Wallet".to_string()),
                                    color: Some("#ffffff".to_string()),
                                    pubkey: Some(pubkey.to_string()),
                                    network: Some("mainnet".to_string()),
                                    block_height: None,
                                    block_hash: None,
                                    methods: vec![Method::PayInvoice, Method::GetInfo, Method::GetBalance, Method::ListTransactions],
                                    notifications: vec![],
                                })),
                            };
                            let _ = send_nip47_response(&client_for_resp, &keys_for_resp, &event_for_resp, resp).await;
                        });
                    } else if req.method == Method::GetBalance {
                        let app_for_resp = app_handle.clone();
                        let client_for_resp = client.clone();
                        let keys_for_resp = keys.clone();
                        let event_for_resp = event.clone();
                        tokio::spawn(async move {
                            let state = app_for_resp.state::<AppState>();
                            let real_balance = if let Some(snap) = state.read_wallet_snapshot() {
                                snap.balance_sats * 1000
                            } else if let Ok(wallet) = get_wallet_state(&app_for_resp).await {
                                wallet.total_balance() * 1000
                            } else {
                                0
                            };

                            let mut limit_msats = 1_000_000_000_000u64; // 1M sats default limit
                            if let Ok(store) = app_for_resp.store("settings.bin") {
                                if let Some(limit_val) = store.get("nwc_payment_limit_sats") {
                                    if let Some(limit) = limit_val.as_u64() {
                                        limit_msats = limit * 1000;
                                    }
                                }
                            }

                            let custom_resp = serde_json::json!({
                                "result_type": "get_balance",
                                "error": null,
                                "result": {
                                    "balance": real_balance,
                                    "max_amount": limit_msats,
                                    "budget_renewal": "never"
                                }
                            });
                            let _ = send_nip47_json_response(&client_for_resp, &keys_for_resp, &event_for_resp, custom_resp.to_string()).await;
                        });
                    } else if req.method == Method::ListTransactions {
                        let app_for_resp = app_handle.clone();
                        let client_for_resp = client.clone();
                        let keys_for_resp = keys.clone();
                        let event_for_resp = event.clone();
                        tokio::spawn(async move {
                            let state = app_for_resp.state::<AppState>();
                            let sorted_txs = if let Some(snap) = state.read_wallet_snapshot() {
                                snap.transactions.clone()
                            } else if let Ok(wallet) = get_wallet_state(&app_for_resp).await {
                                let mut list: Vec<_> = wallet
                                    .transactions
                                    .iter()
                                    .map(crate::commands::history::TransactionSummary::from_transaction)
                                    .collect();
                                list.sort_by(|a, b| b.timestamp.cmp(&a.timestamp));
                                list
                            } else {
                                Vec::new()
                            };

                            let mut txs = Vec::new();
                            for tx in sorted_txs.iter().take(50) { // Limit to 50
                                use crate::commands::history::TransactionTypeSummary;
                                let tx_type = match tx.tx_type {
                                    TransactionTypeSummary::Mint { .. } => "incoming",
                                    TransactionTypeSummary::ReceiveLightning { .. } => "incoming",
                                    TransactionTypeSummary::ReceiveEcash { .. } => "incoming",
                                    TransactionTypeSummary::ReceiveOnchain { .. } => "incoming",
                                    TransactionTypeSummary::Melt { .. } => "outgoing",
                                    TransactionTypeSummary::Send { .. } => "outgoing",
                                    TransactionTypeSummary::SendOnchain { .. } => "outgoing",
                                    TransactionTypeSummary::Issue { .. } => "incoming",
                                    TransactionTypeSummary::Redeem { .. } => "incoming",
                                };
                                
                                let desc = match tx.tx_type {
                                    TransactionTypeSummary::Mint { .. } => "Minted from Lightning",
                                    TransactionTypeSummary::ReceiveLightning { .. } => "Received Lightning",
                                    TransactionTypeSummary::ReceiveEcash { .. } => "Received Ecash",
                                    TransactionTypeSummary::ReceiveOnchain { .. } => "Received Bitcoin",
                                    TransactionTypeSummary::Melt { .. } => "Paid Lightning Invoice",
                                    TransactionTypeSummary::Send { .. } => "Sent Ecash",
                                    TransactionTypeSummary::SendOnchain { .. } => "Sent Bitcoin",
                                    TransactionTypeSummary::Issue { .. } => "Issued Ecash",
                                    TransactionTypeSummary::Redeem { .. } => "Redeemed Ecash",
                                };

                                let settled_at = nwc_settled_at_status(&tx.status, tx.timestamp);

                                txs.push(serde_json::json!({
                                    "type": tx_type,
                                    "invoice": null,
                                    "description": desc,
                                    "description_hash": null,
                                    "preimage": null,
                                    "payment_hash": tx.id.clone(),
                                    "amount": tx.amount * 1000,
                                    "fees_paid": tx.fee * 1000,
                                    "created_at": tx.timestamp,
                                    "expires_at": null,
                                    "settled_at": settled_at,
                                    "metadata": {}
                                }));
                            }

                            let custom_resp = serde_json::json!({
                                "result_type": "list_transactions",
                                "error": null,
                                "result": {
                                    "transactions": txs
                                }
                            });
                            let _ = send_nip47_json_response(&client_for_resp, &keys_for_resp, &event_for_resp, custom_resp.to_string()).await;
                        });
                    } else {
                        eprintln!("Unsupported NWC method: {:?}", req.method);
                        let client_for_resp = client.clone();
                        let keys_for_resp = keys.clone();
                        let event_for_resp = event.clone();
                        let method = req.method;
                        tokio::spawn(async move {
                            let _ = send_nip47_error(&client_for_resp, &keys_for_resp, &event_for_resp, method, "NOT_IMPLEMENTED", "Method not supported").await;
                        });
                    }
                }
            }
        }
    });

    Ok(())
}

fn nip47_request_from_event(keys: &Keys, event: &Event) -> Result<Request> {
    // In nip47, the request is encrypted with NIP-04 from the client's pubkey to our pubkey.
    let decrypted = nostr_sdk::nips::nip04::decrypt(keys.secret_key(), &event.pubkey, &event.content)?;
    let req: Request = serde_json::from_str(&decrypted)?;
    Ok(req)
}

async fn send_nip47_response(client: &Client, keys: &Keys, req_event: &Event, resp: Response) -> Result<()> {
    let content = serde_json::to_string(&resp)?;
    send_nip47_json_response(client, keys, req_event, content).await
}

async fn send_nip47_json_response(client: &Client, keys: &Keys, req_event: &Event, content: String) -> Result<()> {
    let encrypted = nostr_sdk::nips::nip04::encrypt(keys.secret_key(), &req_event.pubkey, content)?;
    let event = EventBuilder::new(Kind::WalletConnectResponse, encrypted)
        .tag(Tag::public_key(req_event.pubkey))
        .tag(Tag::event(req_event.id))
        .sign_with_keys(keys)?;
    
    client.send_event(&event).await?;
    Ok(())
}

async fn send_nip47_error(client: &Client, keys: &Keys, req_event: &Event, method: Method, code: &str, message: &str) -> Result<()> {
    let error_code = match code {
        "RATE_LIMITED" => nostr_sdk::nips::nip47::ErrorCode::RateLimited,
        "NOT_IMPLEMENTED" => nostr_sdk::nips::nip47::ErrorCode::NotImplemented,
        "INSUFFICIENT_BALANCE" => nostr_sdk::nips::nip47::ErrorCode::InsufficientBalance,
        "QUOTA_EXCEEDED" => nostr_sdk::nips::nip47::ErrorCode::QuotaExceeded,
        "RESTRICTED" => nostr_sdk::nips::nip47::ErrorCode::Restricted,
        "UNAUTHORIZED" => nostr_sdk::nips::nip47::ErrorCode::Unauthorized,
        "INTERNAL" => nostr_sdk::nips::nip47::ErrorCode::Internal,
        "OTHER" => nostr_sdk::nips::nip47::ErrorCode::Other,
        _ => nostr_sdk::nips::nip47::ErrorCode::PaymentFailed,
    };

    let resp = Response {
        result_type: method,
        error: Some(nostr_sdk::nips::nip47::NIP47Error {
            code: error_code,
            message: message.to_string(),
        }),
        result: None,
    };
    send_nip47_response(client, keys, req_event, resp).await
}

async fn handle_pay_invoice(app: &AppHandle, invoice: &str, event_id: &str) -> Result<(String, u64)> {
    let parsed_invoice = Invoice::from_str(invoice).map_err(|e| anyhow::anyhow!("Invalid invoice: {}", e))?;
    let amount_msats = parsed_invoice.amount_milli_satoshis().ok_or_else(|| anyhow::anyhow!("Invoice has no amount"))?;
    let amount_sats = amount_msats / 1000;
    
    // Check config
    let mut selected_mint: Option<String> = None;
    if let Ok(store) = app.store("settings.bin") {
        if let Some(limit_val) = store.get("nwc_payment_limit_sats") {
            if let Some(limit) = limit_val.as_u64() {
                if amount_sats > limit {
                    return Err(anyhow::anyhow!("Payment exceeds NWC spend limit"));
                }
            }
        }
        
        if let Some(mint_val) = store.get("nwc_mint_url") {
            if let Some(mint) = mint_val.as_str() {
                selected_mint = Some(mint.to_string());
            }
        }
        
        // If no explicit NWC mint is set, use the app's default mint
        if selected_mint.is_none() {
            if let Some(default_val) = store.get("app_default_mint") {
                if let Some(mint) = default_val.as_str() {
                    selected_mint = Some(mint.to_string());
                }
            }
        }
    }
    
    let state = app.state::<AppState>();
    let mut wallet_guard = state.wallet.lock().await;

    // 1. Try to get passphrase from memory
    let mut passphrase = state.passphrase.lock().unwrap().clone();

    // 2. If missing, try to get from store (auth.bin)
    if passphrase.is_none() {
        passphrase = crate::commands::auth::get_saved_passphrase(app);
    }

    let passphrase = passphrase.ok_or_else(|| anyhow::anyhow!("Wallet is locked and Remember Me is disabled"))?;
    let path = state.wallet_path.clone();

    if wallet_guard.is_none() {
        let loaded = WalletState::load_encrypted(&path, &passphrase)?;
        *wallet_guard = Some(loaded);
    }
    let wallet = wallet_guard.as_mut().unwrap();

    let recovery_id = format!("nwc-{}", event_id);
    // Execute payment holding the synchronized in-memory wallet lock
    let (_sats, preimage) = ecash_wallet::pay_invoice_capped(
        wallet,
        &path,
        &passphrase,
        invoice,
        selected_mint,
        None,
        Some(recovery_id.clone()),
    )
    .await?;

    let fees_paid_msats = wallet
        .transactions
        .iter()
        .find(|t| t.id == recovery_id)
        .map(|t| t.fee.saturating_mul(1000))
        .unwrap_or(0);

    Ok((preimage, fees_paid_msats))
}

async fn get_wallet_state(app: &tauri::AppHandle) -> Result<WalletState> {
    let state = app.state::<AppState>();
    let mut wallet_guard = state.wallet.lock().await;

    // Try to get passphrase from memory
    let mut passphrase = state.passphrase.lock().unwrap().clone();

    // If missing, try to get from store
    if passphrase.is_none() {
        passphrase = crate::commands::auth::get_saved_passphrase(app);
    }

    let passphrase = passphrase.ok_or_else(|| anyhow::anyhow!("Wallet is locked"))?;
    let path = state.wallet_path.clone();

    if wallet_guard.is_none() {
        let loaded = WalletState::load_encrypted(&path, &passphrase).map_err(|e| anyhow::anyhow!(e))?;
        *wallet_guard = Some(loaded);
    }
    Ok(wallet_guard.as_ref().unwrap().clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn processed_event_log_deduplicates_across_restart_and_evicts_oldest() {
        let mut log = ProcessedEventLog::default();
        assert!(log.insert("evt_1".to_string()));
        assert!(!log.insert("evt_1".to_string()));

        // Simulate restart roundtrip
        let persisted = log.to_vec();
        let mut reloaded = ProcessedEventLog::from_vec(persisted);
        assert!(!reloaded.insert("evt_1".to_string()));

        for i in 2..=(MAX_PROCESSED_NWC_EVENTS + 10) {
            assert!(reloaded.insert(format!("evt_{i}")));
        }
        assert_eq!(reloaded.to_vec().len(), MAX_PROCESSED_NWC_EVENTS);
        // Oldest event was evicted while most recent remains deduplicated
        assert!(!reloaded.insert(format!("evt_{}", MAX_PROCESSED_NWC_EVENTS + 10)));
    }

    #[test]
    fn nwc_settled_at_only_populated_for_success() {
        let make_tx = |status: ecash_core::types::TransactionStatus| ecash_core::types::Transaction {
            id: "tx_1".to_string(),
            tx_type: ecash_core::types::TransactionType::Melt(ecash_core::types::MeltTransactionData {
                quote_id: "q".to_string(),
                proofs: vec![],
                change_outputs: vec![],
                change_blinding_sessions_hex: vec![],
                invoice: None,
                recipient: None,
            }),
            amount: 100,
            fee: 1,
            status,
            timestamp: 1_700_000_000,
            mint_url: "https://mint.example".to_string(),
        };
        assert_eq!(nwc_settled_at(&make_tx(ecash_core::types::TransactionStatus::Success)), Some(1_700_000_000));
        assert_eq!(nwc_settled_at(&make_tx(ecash_core::types::TransactionStatus::Pending)), None);
        assert_eq!(nwc_settled_at(&make_tx(ecash_core::types::TransactionStatus::Failed)), None);
    }
}
