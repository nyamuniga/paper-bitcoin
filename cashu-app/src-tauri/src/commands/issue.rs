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

    let result = tokio::task::spawn_blocking(move || render_svg_to_pdf_bytes(&svg_string))
        .await
        .map_err(|e| anyhow::anyhow!("Task panic: {}", e))?;

    let bytes = result.map_err(|e| anyhow::anyhow!("Failed to generate PDF: {}", e))?;
    Ok(bytes)
}

fn render_svg_to_pdf_bytes(svg_string: &str) -> anyhow::Result<Vec<u8>> {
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

    let tree = svg2pdf::usvg::Tree::from_str(svg_string, &opt)
        .map_err(|e| anyhow::anyhow!("SVG parse error: {}", e))?;

    svg2pdf::to_pdf(
        &tree,
        svg2pdf::ConversionOptions::default(),
        svg2pdf::PageOptions::default(),
    )
    .map_err(|e| anyhow::anyhow!("PDF generation failed: {:?}", e))
}

#[tauri::command]
pub async fn get_batch_sheet_pdfs(
    bins_b64: Vec<String>,
    sheet_format: String,
) -> CommandResult<Vec<Vec<u8>>> {
    use base64::Engine;
    if bins_b64.is_empty() {
        return Err(crate::error::CommandError(
            "No notes provided for print sheet.".to_string(),
        ));
    }

    let mut notes = Vec::with_capacity(bins_b64.len());
    for bin_b64 in bins_b64 {
        let bin_data = base64::engine::general_purpose::STANDARD
            .decode(bin_b64)
            .map_err(|e| anyhow::anyhow!("Base64 decode error: {}", e))?;
        let note = ecash_core::compact::decode_full_note(&bin_data)
            .map_err(|e| anyhow::anyhow!("Decode error: {}", e))?;
        notes.push(note);
    }

    let format = ecash_encoder::sheet::SheetFormat::from_str_lossy(&sheet_format);
    let sheet_svgs = ecash_encoder::sheet::generate_cut_sheet_svgs(&notes, format)
        .map_err(|e| anyhow::anyhow!(e.to_string()))?;

    let result = tokio::task::spawn_blocking(move || -> anyhow::Result<Vec<Vec<u8>>> {
        let mut pdfs = Vec::with_capacity(sheet_svgs.len());
        for svg in &sheet_svgs {
            pdfs.push(render_svg_to_pdf_bytes(svg)?);
        }
        Ok(pdfs)
    })
    .await
    .map_err(|e| anyhow::anyhow!("Task panic: {}", e))?;

    let pdfs = result.map_err(|e| anyhow::anyhow!("Failed to generate sheet PDFs: {}", e))?;
    Ok(pdfs)
}

#[tauri::command]
pub async fn issue_note_direct_batch(
    state: State<'_, AppState>,
    sats: u64,
    mint_urls: Vec<String>,
    quantity: usize,
    p2pk_lock: Option<ecash_core::p2pk::P2pkLock>,
    sign_as_issuer: Option<bool>,
) -> CommandResult<Vec<IssuedNote>> {
    use base64::Engine;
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

    let notes = {
        let (mut wallet_guard, path, passphrase) = state.lock_and_get_wallet().await?;
        let w_state = wallet_guard.as_mut().unwrap();
        ecash_wallet::batch_issue::issue_direct_note_batch_with_options(
            w_state,
            &path,
            &passphrase,
            &allocs_refs,
            quantity,
            p2pk_lock,
            sign_as_issuer.unwrap_or(false),
        )
        .await?
    };

    let mut out = Vec::with_capacity(notes.len());
    for note in notes {
        let bin = ecash_core::compact::encode_full_note(&note)
            .map_err(|e| anyhow::anyhow!(e.to_string()))?;
        let svg = ecash_encoder::generate_note_svg(&note)
            .map_err(|e| anyhow::anyhow!(e.to_string()))?;
        out.push(IssuedNote {
            serial: note.serial,
            bin_b64: base64::engine::general_purpose::STANDARD.encode(&bin),
            svg_b64: base64::engine::general_purpose::STANDARD.encode(svg.as_bytes()),
            face_value: note.amount_sats,
        });
    }
    Ok(out)
}

#[tauri::command]
pub async fn issue_note_direct(
    state: State<'_, AppState>,
    sats: u64,
    mint_urls: Vec<String>,
    p2pk_lock: Option<ecash_core::p2pk::P2pkLock>,
    sign_as_issuer: Option<bool>,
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
        ecash_wallet::direct::issue_direct_note_with_options(
            w_state,
            &path,
            &passphrase,
            &allocs_refs,
            p2pk_lock,
            sign_as_issuer.unwrap_or(false),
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

#[cfg(test)]
mod tests {
    use super::*;
    use ecash_core::types::{
        Dleq, PhysicalNote, PrivateNoteData, PublicNoteData, PublicProof, PublicTokenEntry,
    };

    fn fixture_note(serial: &str, byte: &str) -> PhysicalNote {
        let entries = vec![PublicTokenEntry {
            mint: "https://mint.example".to_string(),
            proofs: vec![PublicProof {
                amount: 1000,
                id: "009a1f293253e41e".to_string(),
                c: "02".to_string() + &byte.repeat(32),
                c_prime: Some("02".to_string() + &"22".repeat(32)),
                b_prime: Some("02".to_string() + &"33".repeat(32)),
                witness: None,
                dleq: Some(Dleq {
                    e: "44".repeat(32),
                    s: "55".repeat(32),
                }),
                y: Some("02".to_string() + &"66".repeat(32)),
                derivation_index: 0,
            }],
        }];
        let validation_hash = ecash_core::dhke::compute_note_validation_hash(&entries, None);
        PhysicalNote {
            amount_sats: 1000,
            mint_urls: vec!["https://mint.example".to_string()],
            serial: serial.to_string(),
            validation_hash: validation_hash.clone(),
            block_height: 978915,
            fee_strategy: "direct".to_string(),
            public_data: PublicNoteData {
                entries,
                validation_hash,
                face_value_sats: 1000,
                p2pk_lock: None,
                issuer_attestation: None,
            },
            private_data: PrivateNoteData {
                master_seed_hex: byte.repeat(32),
            },
        }
    }

    #[test]
    fn cut_sheet_pdf_embeds_jpeg_backgrounds_for_all_notes() {
        let notes = vec![
            fixture_note("AAAA-1111", "11"),
            fixture_note("BBBB-2222", "22"),
        ];
        let single_svg = ecash_encoder::generate_note_svg(&notes[0]).expect("single svg");
        let single_pdf = render_svg_to_pdf_bytes(&single_svg).expect("single pdf");

        let sheet_svgs = ecash_encoder::sheet::generate_cut_sheet_svgs(
            &notes,
            ecash_encoder::sheet::SheetFormat::A4,
        )
        .expect("sheet svgs");
        assert_eq!(sheet_svgs.len(), 1);

        let sheet_pdf = render_svg_to_pdf_bytes(&sheet_svgs[0]).expect("sheet pdf");
        assert!(sheet_pdf.starts_with(b"%PDF-"));
        // Verify embedded JPEG banknote background streams are present in the PDF.
        let dct_count = sheet_pdf
            .windows(b"/DCTDecode".len())
            .filter(|w| *w == b"/DCTDecode")
            .count();
        assert!(
            dct_count >= 2,
            "expected JPEG /DCTDecode stream for each note in cut-sheet PDF, found {dct_count}"
        );
        // Verify all 4 QR Form XObjects (2 notes × public + private) are present.
        let form_count = sheet_pdf
            .windows(b"/Subtype /Form".len())
            .filter(|w| *w == b"/Subtype /Form")
            .count();
        assert_eq!(
            form_count, 4,
            "expected 4 QR Form XObjects for 2 notes, found {form_count}"
        );
        assert!(
            sheet_pdf.len() >= single_pdf.len(),
            "expected 2-note sheet PDF ({} bytes) to be at least as large as 1-note PDF ({} bytes)",
            sheet_pdf.len(),
            single_pdf.len()
        );
    }
}
