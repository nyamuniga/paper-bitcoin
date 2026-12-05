//! Multi-note A4 and US Letter print cut-sheet SVG generator.
//!
//! Lays out up to 4 full-width physical notes (`1920 × 540`) per portrait page
//! with corner crop marks and a serial-number footer for circular-economy issuers.

use ecash_core::compact::EncodeError;
use ecash_core::types::PhysicalNote;

pub const NOTES_PER_SHEET: usize = 4;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SheetFormat {
    A4,
    Letter,
}

impl SheetFormat {
    pub fn from_str_lossy(input: &str) -> Self {
        match input.trim().to_ascii_lowercase().as_str() {
            "letter" | "us-letter" | "us_letter" => Self::Letter,
            _ => Self::A4,
        }
    }

    fn dimensions(self) -> (u32, u32, &'static str) {
        match self {
            // 10 SVG units = 1 mm
            Self::A4 => (2100, 2970, "A4"),
            Self::Letter => (2159, 2794, "US Letter"),
        }
    }
}

/// Extract the inner markup of a standalone `<svg ...>...</svg>` note document
/// and namespace internal IDs so multiple notes can be nested directly inside one sheet
/// (ensuring `usvg` / `svg2pdf` renders the embedded JPEG background and QR images).
fn extract_nested_note_inner(note_svg: &str, slot: usize) -> String {
    let after_svg_open = note_svg
        .find("<svg")
        .and_then(|start| note_svg[start..].find('>').map(|end| start + end + 1))
        .unwrap_or(0);
    let before_svg_close = note_svg.rfind("</svg>").unwrap_or(note_svg.len());
    let inner = &note_svg[after_svg_open..before_svg_close];

    let prefix = format!("n{slot}_");
    inner
        .replace(
            r#"id="rightCirclePath""#,
            &format!(r#"id="{prefix}rightCirclePath""#),
        )
        .replace(
            r##"href="#rightCirclePath""##,
            &format!(r##"href="#{prefix}rightCirclePath""##),
        )
}

/// Generate one print-ready cut-sheet SVG per 4 notes.
pub fn generate_cut_sheet_svgs(
    notes: &[PhysicalNote],
    format: SheetFormat,
) -> Result<Vec<String>, EncodeError> {
    if notes.is_empty() {
        return Ok(Vec::new());
    }

    let (page_w, page_h, format_label) = format.dimensions();
    let total_pages = notes.len().div_ceil(NOTES_PER_SHEET);
    let note_w: u32 = 1900;
    let note_h: u32 = 534; // preserves 1920:540 aspect ratio
    let margin_x: u32 = (page_w - note_w) / 2;
    let gap_y: u32 = if format == SheetFormat::A4 { 105 } else { 72 };
    let header_h: u32 = 140;

    let mut pages = Vec::with_capacity(total_pages);

    for (page_idx, chunk) in notes.chunks(NOTES_PER_SHEET).enumerate() {
        let mut body = String::new();
        let mut serials = Vec::with_capacity(chunk.len());

        for (slot, note) in chunk.iter().enumerate() {
            let note_svg = crate::generate_note_svg(note)?;
            let nested_inner = extract_nested_note_inner(&note_svg, slot);
            let y = header_h + (slot as u32) * (note_h + gap_y);
            serials.push(note.serial.clone());

            // Corner crop marks (outside note bounds for clean trimming)
            let crop = 28u32;
            let offset = 10u32;
            let x1 = margin_x;
            let x2 = margin_x + note_w;
            let y1 = y;
            let y2 = y + note_h;

            body.push_str(&format!(
                r##"<g stroke="#6b7280" stroke-width="2">
  <line x1="{lx1}" y1="{y1}" x2="{lx2}" y2="{y1}"/>
  <line x1="{x1}" y1="{ty1}" x2="{x1}" y2="{ty2}"/>
  <line x1="{rx1}" y1="{y1}" x2="{rx2}" y2="{y1}"/>
  <line x1="{x2}" y1="{ty1}" x2="{x2}" y2="{ty2}"/>
  <line x1="{lx1}" y1="{y2}" x2="{lx2}" y2="{y2}"/>
  <line x1="{x1}" y1="{by1}" x2="{x1}" y2="{by2}"/>
  <line x1="{rx1}" y1="{y2}" x2="{rx2}" y2="{y2}"/>
  <line x1="{x2}" y1="{by1}" x2="{x2}" y2="{by2}"/>
</g>
<svg x="{x1}" y="{y1}" width="{note_w}" height="{note_h}" viewBox="0 0 1920 540" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">
{nested_inner}
</svg>
"##,
                lx1 = x1.saturating_sub(crop + offset),
                lx2 = x1.saturating_sub(offset),
                rx1 = x2 + offset,
                rx2 = x2 + crop + offset,
                ty1 = y1.saturating_sub(crop + offset),
                ty2 = y1.saturating_sub(offset),
                by1 = y2 + offset,
                by2 = y2 + crop + offset,
            ));
        }

        let face_value = chunk.first().map(|n| n.amount_sats).unwrap_or(0);
        let serial_list = serials.join("  |  ");
        let footer_y = page_h.saturating_sub(56);

        let page_svg = format!(
            r##"<?xml version="1.0" encoding="UTF-8"?>
<svg width="{page_w}" height="{page_h}" viewBox="0 0 {page_w} {page_h}" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">
  <rect width="{page_w}" height="{page_h}" fill="#ffffff"/>
  <text x="{margin_x}" y="72" font-family="Roboto, sans-serif" font-size="30" font-weight="700" fill="#0c1b14">BitNotes Print Sheet ({format_label})</text>
  <text x="{right_x}" y="72" text-anchor="end" font-family="Roboto, sans-serif" font-size="24" fill="#4d6356">Page {page_num} of {total_pages} · {count} × {face_value} sats</text>
  <line x1="{margin_x}" y1="96" x2="{right_x}" y2="96" stroke="#d6dccf" stroke-width="2"/>
  {body}
  <text x="{margin_x}" y="{footer_y}" font-family="Roboto, monospace" font-size="20" fill="#4d6356">Serials: {serial_list}</text>
</svg>"##,
            right_x = margin_x + note_w,
            page_num = page_idx + 1,
            count = chunk.len(),
        );

        pages.push(page_svg);
    }

    Ok(pages)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ecash_core::types::{PrivateNoteData, PublicNoteData, PublicProof, PublicTokenEntry};

    fn fixture_note(serial: &str) -> PhysicalNote {
        let entries = vec![PublicTokenEntry {
            mint: "https://mint.example".to_string(),
            proofs: vec![PublicProof {
                amount: 1000,
                id: "009a1f293253e41e".to_string(),
                c: "02".to_string() + &"11".repeat(32),
                c_prime: Some("02".to_string() + &"22".repeat(32)),
                b_prime: Some("02".to_string() + &"33".repeat(32)),
                witness: None,
                dleq: Some(ecash_core::types::Dleq {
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
            block_height: 900_000,
            fee_strategy: "direct".to_string(),
            public_data: PublicNoteData {
                entries,
                validation_hash,
                face_value_sats: 1000,
                p2pk_lock: None,
                issuer_attestation: None,
            },
            private_data: PrivateNoteData {
                master_seed_hex: "aa".repeat(32),
            },
        }
    }

    #[test]
    fn cut_sheet_chunks_four_notes_per_page_and_inlines_background_and_qrs() {
        let notes = vec![
            fixture_note("AAAA-1111-0001"),
            fixture_note("AAAA-1111-0002"),
            fixture_note("AAAA-1111-0003"),
            fixture_note("AAAA-1111-0004"),
            fixture_note("AAAA-1111-0005"),
        ];
        let pages = generate_cut_sheet_svgs(&notes, SheetFormat::A4).expect("sheet svgs");
        assert_eq!(pages.len(), 2);
        assert!(pages[0].contains("Page 1 of 2"));
        assert!(pages[0].contains("AAAA-1111-0004"));
        assert!(pages[0].contains("data:image/jpeg;base64,"));
        assert!(pages[0].contains("id=\"n0_rightCirclePath\""));
        assert!(pages[0].contains("id=\"n3_rightCirclePath\""));
        assert!(pages[1].contains("Page 2 of 2"));
        assert!(pages[1].contains("AAAA-1111-0005"));
    }
}
