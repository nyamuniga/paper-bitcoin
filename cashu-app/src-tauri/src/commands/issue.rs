use crate::error::CommandResult;
use serde::{Deserialize, Serialize};

#[derive(Debug, Serialize, Deserialize)]
pub struct IssuedNote {
    pub serial: String,
    pub bin_b64: String,
    pub svg_b64: String, // Note: generation of SVG can be done in frontend or backend later
    pub face_value: u64,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct PendingIssue {
    pub tx_id: String,
    pub hub_mint: String,
    pub invoice: String,
    pub total_sats: u64,
}

use crate::commands::auth::AppState;
use tauri::State;

#[tauri::command]
pub async fn check_mints_nut11(
    mint_urls: Vec<String>,
) -> CommandResult<std::collections::HashMap<String, bool>> {
    Ok(ecash_wallet::client::check_mints_nut11(&mint_urls).await)
}

#[tauri::command]
pub async fn issue_note(
    state: State<'_, AppState>,
    sats: u64,
    mint_urls: Vec<String>,
    strategy: String,
    p2pk_lock: Option<ecash_core::p2pk::P2pkLock>,
) -> CommandResult<PendingIssue> {
    if mint_urls.is_empty() {
        return Err(crate::error::CommandError("No mints selected".to_string()));
    }

    let mut actual_allocs = Vec::new();
    let per_mint = sats / mint_urls.len() as u64;
    let remainder = sats % mint_urls.len() as u64;
    for (i, url) in mint_urls.iter().enumerate() {
        let amt = if i == 0 {
            per_mint + remainder
        } else {
            per_mint
        };
        actual_allocs.push((url.as_str(), amt));
    }

    let reserve_strat = match strategy.as_str() {
        "dynamic" => ecash_wallet::ReserveStrategy::Dynamic,
        _ => ecash_wallet::ReserveStrategy::Static,
    };

    let (mut wallet_guard, path, passphrase) = state.lock_and_get_wallet().await?;
    let w_state = wallet_guard.as_mut().unwrap();

    let (tx_id, hub_mint, invoice, total_sats) =
        ecash_wallet::prepare_issue_multimint_note_with_lock(
            w_state,
            &path,
            &passphrase,
            &actual_allocs,
            reserve_strat,
            p2pk_lock,
        )
        .await?;

    Ok(PendingIssue {
        tx_id,
        hub_mint,
        invoice,
        total_sats,
    })
}

#[tauri::command]
pub async fn get_pdf_from_bin(bin_b64: String) -> CommandResult<Vec<u8>> {
    use base64::Engine;
    let bin_data = base64::engine::general_purpose::STANDARD
        .decode(bin_b64)
        .map_err(|e| anyhow::anyhow!("Base64 decode error: {}", e))?;
    let note = ecash_core::compact::decode_full_note(&bin_data)
        .map_err(|e| anyhow::anyhow!("Decode error: {}", e))?;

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

    let bytes = result.map_err(|e| anyhow::anyhow!("Failed to generate PDF: {}", e))?;
    Ok(bytes)
}

#[tauri::command]
pub async fn issue_note_direct(
    state: State<'_, AppState>,
    sats: u64,
    mint_urls: Vec<String>,
    p2pk_lock: Option<ecash_core::p2pk::P2pkLock>,
) -> CommandResult<IssuedNote> {
    if mint_urls.is_empty() {
        return Err(crate::error::CommandError("No mints selected".to_string()));
    }

    let mut actual_allocs = Vec::new();
    let per_mint = sats / mint_urls.len() as u64;
    let remainder = sats % mint_urls.len() as u64;
    for (i, url) in mint_urls.iter().enumerate() {
        let amt = if i == 0 {
            per_mint + remainder
        } else {
            per_mint
        };
        actual_allocs.push((url.clone(), amt));
    }

    let allocs_refs: Vec<(&str, u64)> = actual_allocs
        .iter()
        .map(|(u, a)| (u.as_str(), *a))
        .collect();

    let note = {
        let (mut wallet_guard, path, passphrase) = state.lock_and_get_wallet().await?;
        let w_state = wallet_guard.as_mut().unwrap();
        ecash_wallet::direct::issue_direct_note_with_lock(
            w_state,
            &path,
            &passphrase,
            &allocs_refs,
            p2pk_lock,
        )
        .await
        .map_err(|e| crate::error::CommandError(e.to_string()))?
    };

    let bin = ecash_core::compact::encode_full_note(&note)
        .map_err(|e| crate::error::CommandError(format!("Failed to encode note: {:?}", e)))?;
    use base64::Engine;
    let bin_b64 = base64::engine::general_purpose::STANDARD.encode(&bin);

    let svg_string = ecash_encoder::generate_note_svg(&note).unwrap_or_default();
    let svg_b64 = base64::engine::general_purpose::STANDARD.encode(svg_string.as_bytes());

    Ok(IssuedNote {
        serial: note.serial,
        bin_b64,
        svg_b64,
        face_value: note.amount_sats,
    })
}
