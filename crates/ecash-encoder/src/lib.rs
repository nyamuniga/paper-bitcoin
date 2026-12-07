//! Physical note encoder: `PhysicalNote` → printable SVG.
//!
//! Produces a 1024 × 518 px SVG with:
//!  • Front face: amount, mint info, serial, public QR (scan to verify)
//!  • Scratch area: private QR hidden under a tamper-evident sticker
//!
//! Open the generated `.svg` in any browser to view/print at full quality.

use base64::Engine;
use ecash_core::types::PhysicalNote;
use qrcode::render::svg;
use qrcode::QrCode;

pub mod sheet;

const BLANK_NOTE_JPG: &[u8] = include_bytes!("../assets/blank-note.jpg");
//legacy large notes
// const BLANK_NOTE_LARGE_JPG: &[u8] = include_bytes!("../assets/blank-note-large.jpg");

/// Generate a printable SVG for `note`.
///
/// The **public QR** encodes a compact binary payload (see `ecash_core::compact`).
/// The **private QR** encodes the JSON private seed (unchanged).
pub fn generate_note_svg(note: &PhysicalNote) -> Result<String, ecash_core::compact::EncodeError> {
    let public_bin = ecash_core::compact::encode_public_data(&note.public_data, note.amount_sats, note.block_height)?;
    let full_note_bin = ecash_core::compact::encode_full_note(note)?;

    let pub_qr = qr_bin(&public_bin)?;
    let priv_qr = qr_bin(&full_note_bin)?;

    let bg_b64 = base64::engine::general_purpose::STANDARD.encode(BLANK_NOTE_JPG);
    //legacy large notes
    //let bg_b64_large = base64::engine::general_purpose::STANDARD.encode(BLANK_NOTE_LARGE_JPG);

    let issued = note.block_height.to_string();
    let (amount_num, amount_unit) = fmt_amount(note.amount_sats);
    let full_hash = &note.validation_hash;

    let mint_display = if note.mint_urls.len() > 1 {
        format!("MULTIPLE MINTS ({})", note.mint_urls.len())
    } else if let Some(first) = note.mint_urls.first() {
        truncate(first, 45)
    } else {
        "UNKNOWN".to_string()
    };

    let keyset_display = if note.mint_urls.len() > 1 {
        "MULTIPLE".to_string()
    } else if let Some(entry) = note.public_data.entries.first() {
        if let Some(proof) = entry.proofs.first() {
            proof.id.clone()
        } else {
            "UNKNOWN".to_string()
        }
    } else {
        "UNKNOWN".to_string()
    };

    let strategy = note.fee_strategy.to_lowercase();
    let amt_color = if strategy == "static" {
        "#793D1B" // RGB(121,61,27) for Static strategy
    } else {
        "#33691E" // Green for Dynamic strategy
    };

    let (subtitle_text, priv_warn_text, mut lock_svg_block, issuer_y_base) =
        if let Some(ref lock) = note.public_data.p2pk_lock {
            let short_pk = format_short_npub(&lock.pubkey);
            let lock_target = if lock.is_multisig() {
                format!(
                    "{}-OF-{} MULTISIG ({})",
                    lock.n_sigs,
                    1 + lock.extra_pubkeys.len(),
                    short_pk
                )
            } else {
                short_pk
            };
            let refund_line = lock
                .locktime
                .map(|lt| {
                    format!(
                        r#"<text x="640" y="458" class="lbl">REFUND AFTER</text>
<text x="760" y="458" class="val">{}</text>"#,
                        format_utc_date(lt)
                    )
                })
                .unwrap_or_default();
            let block = format!(
                r#"<text x="640" y="422" class="lbl">P2PK LOCKED TO</text>
<text x="640" y="438" class="val">{lock_target}</text>
{refund_line}"#
            );
            let next_y = if lock.locktime.is_some() { 478 } else { 458 };
            (
                "P2PK LOCKED NOTE • KEY-GATED REDEMPTION",
                "SEALED SEED • REQUIRES AUTHORIZED KEY TO REDEEM",
                block,
                next_y,
            )
        } else {
            (
                "BEARER TOKEN • REDEEMABLE FOR BITCOIN",
                "DO NOT SHARE THIS CODE. IT CONTROLS THE FUNDS",
                String::new(),
                422,
            )
        };

    if let Some(ref att) = note.public_data.issuer_attestation {
        let short_npub = format_short_npub(&att.issuer_pubkey);
        let issuer_val_y = issuer_y_base + 16;
        if !lock_svg_block.is_empty() {
            lock_svg_block.push('\n');
        }
        lock_svg_block.push_str(&format!(
            r#"<text x="640" y="{issuer_y_base}" class="lbl">SIGNED ISSUER</text>
<text x="640" y="{issuer_val_y}" class="val">{short_npub}</text>"#
        ));
    }

    Ok(build_svg(
        &bg_b64,
        &amount_num,
        &amount_unit,
        &mint_display,
        &note.serial,
        &keyset_display,
        &issued,
        full_hash,
        &pub_qr,
        &priv_qr,
        amt_color,
        subtitle_text,
        priv_warn_text,
        &lock_svg_block,
    ))
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

use std::io::Write;
use flate2::write::ZlibEncoder;
use flate2::Compression;

fn qr_bin(data: &[u8]) -> Result<String, ecash_core::compact::EncodeError> {
    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::best());
    encoder.write_all(data).expect("compression failed");
    let compressed_data = encoder.finish().expect("compression finish failed");

    let b45 = base45::encode(&compressed_data);
    let final_payload = format!("ECASHZ:{}", b45);

    let code = QrCode::with_error_correction_level(final_payload.as_bytes(), qrcode::EcLevel::M)
        .or_else(|_| {
            QrCode::with_error_correction_level(final_payload.as_bytes(), qrcode::EcLevel::L)
        })
        .map_err(|_| ecash_core::compact::EncodeError::PayloadTooLarge)?;

    let svg_str = code
        .render::<svg::Color<'_>>()
        .quiet_zone(true)
        .min_dimensions(144, 144)
        .build();
    Ok(base64::engine::general_purpose::STANDARD.encode(svg_str.as_bytes()))
}

fn fmt_amount(sats: u64) -> (String, String) {
    if sats >= 100_000_000 {
        (format!("{:.8}", sats as f64 / 1e8), "BITCOIN".to_string())
    } else if sats >= 1_000 {
        (format!("{},{:03}", sats / 1_000, sats % 1_000), "SATOSHIS".to_string())
    } else {
        (format!("{}", sats), "SATOSHIS".to_string())
    }
}

// Timestamp formatting removed since we use block height

fn truncate(s: &str, n: usize) -> String {
    if s.len() <= n {
        s.to_string()
    } else {
        format!("{}…", &s[..n])
    }
}

/// Encode a 32-byte x-only hex pubkey (or 33-byte compressed SEC1 hex pubkey) as NIP-19 `npub1...`.
pub fn encode_npub_from_hex(pubkey_hex: &str) -> Option<String> {
    let trimmed = pubkey_hex.trim();
    let xonly_hex = match trimmed.len() {
        64 => trimmed,
        66 if trimmed.starts_with("02") || trimmed.starts_with("03") => &trimmed[2..],
        _ => return None,
    };

    let mut bytes = [0u8; 32];
    for (i, slot) in bytes.iter_mut().enumerate() {
        *slot = u8::from_str_radix(&xonly_hex[i * 2..i * 2 + 2], 16).ok()?;
    }

    // Convert 8-bit bytes -> 5-bit Bech32 data groups
    let mut data5 = Vec::with_capacity(52);
    let mut acc: u32 = 0;
    let mut bits: u32 = 0;
    for b in bytes {
        acc = (acc << 8) | u32::from(b);
        bits += 8;
        while bits >= 5 {
            bits -= 5;
            data5.push(((acc >> bits) & 31) as u8);
        }
    }
    if bits > 0 {
        data5.push(((acc << (5 - bits)) & 31) as u8);
    }

    const CHARSET: &[u8; 32] = b"qpzry9x8gf2tvdw0s3jn54khce6mua7l";
    const HRP: &str = "npub";

    fn polymod(values: &[u8]) -> u32 {
        const GEN: [u32; 5] = [0x3b6a_57b2, 0x2650_8e6d, 0x1ea1_19fa, 0x3d42_33dd, 0x2a14_62b3];
        let mut chk: u32 = 1;
        for &v in values {
            let top = chk >> 25;
            chk = ((chk & 0x01ff_ffff) << 5) ^ u32::from(v);
            for (i, g) in GEN.iter().enumerate() {
                if (top >> i) & 1 != 0 {
                    chk ^= g;
                }
            }
        }
        chk
    }

    let mut poly_input = Vec::with_capacity(HRP.len() * 2 + 1 + data5.len() + 6);
    for b in HRP.bytes() {
        poly_input.push(b >> 5);
    }
    poly_input.push(0);
    for b in HRP.bytes() {
        poly_input.push(b & 31);
    }
    poly_input.extend_from_slice(&data5);
    poly_input.extend_from_slice(&[0u8; 6]);

    let checksum = polymod(&poly_input) ^ 1;
    let mut out = String::with_capacity(HRP.len() + 1 + data5.len() + 6);
    out.push_str(HRP);
    out.push('1');
    for v in data5 {
        out.push(CHARSET[v as usize] as char);
    }
    for i in 0..6 {
        let idx = ((checksum >> (5 * (5 - i))) & 31) as usize;
        out.push(CHARSET[idx] as char);
    }
    Some(out)
}

fn format_short_npub(pubkey_hex: &str) -> String {
    let full = encode_npub_from_hex(pubkey_hex).unwrap_or_else(|| pubkey_hex.to_string());
    if full.len() > 22 {
        format!("{}…{}", &full[..12], &full[full.len() - 8..])
    } else {
        full
    }
}

/// Format a Unix timestamp (seconds) as `YYYY-MM-DD UTC` without external date crates.
fn format_utc_date(unix_secs: u64) -> String {
    let days = (unix_secs / 86_400) as i64;
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!("{:04}-{:02}-{:02} UTC", year, m, d)
}

// ─── SVG template ────────────────────────────────────────────────────────────

#[allow(clippy::too_many_arguments)]
fn build_svg(
    bg_b64: &str,
    amount_num: &str,
    amount_unit: &str,
    mint_url: &str,
    serial: &str,
    keyset_id: &str,
    issued: &str,
    full_hash: &str,
    pub_qr: &str,
    priv_qr: &str,
    amt_color: &str,
    subtitle_text: &str,
    priv_warn_text: &str,
    lock_svg_block: &str,
) -> String {
    format!(
        r##"<?xml version="1.0" encoding="UTF-8"?>
<svg viewBox="0 0 1920 540"
     xmlns="http://www.w3.org/2000/svg"
     xmlns:xlink="http://www.w3.org/1999/xlink">

<defs>

<style>
.hd{{
    font:bold 32px Georgia,serif;
    fill:#3E2723;
}}

.btc{{
font:bold 38px Georgia,serif;
fill:#3E2723;
}}

.sub{{
    font:14px Georgia,serif;
    fill:#5D4037;
    letter-spacing:1px;
}}

.amt-num{{
    font:bold 72px Georgia,serif;
    fill:{amt_color};
}}

.amt-txt{{
    font:bold 36px Georgia,serif;
    fill:{amt_color};
    letter-spacing:2px;
}}

.lbl{{
    font:bold 12px "Courier New",monospace;
    fill:#424242;
    letter-spacing:1px;
}}

.val{{
    font:bold 16px "Courier New",monospace;
    fill:#212121;
}}

.ser{{
    font:bold 22px "Courier New",monospace;
    fill:#B71C1C;
    letter-spacing:4px;
    }}

.link{{
    font:13px "Courier New",monospace;
    fill:#212121;
}}

.wlbl{{
    font:bold 16px "Courier New",monospace;
    fill:#5D4037;
}}

.wsub{{
    font:bold 10px "Courier New",monospace;
    fill:#5D4037;
}}

.warn{{
    font:bold 12px "Courier New",monospace;
    fill:#B71C1C;
    }}

.hash{{
    font:bold 14px "Courier New",monospace;
    fill:#5D4037;
    }}
</style>

</defs>

<!-- BACKGROUND NOTE -->
<image
    href="data:image/jpeg;base64,{bg_b64}"
    x="0"
    y="0"
    width="1920"
    height="540"
/>

<!-- ===================================================== -->
<!-- HEADER -->
<!-- ===================================================== -->

<text x="740" y="78" class="hd">
RESERVE BANK OF ECASH
</text>

<text x="740" y="100" class="sub">
{subtitle_text}
</text>

<!-- ===================================================== -->
<!-- AMOUNT -->
<!-- ===================================================== -->

<text x="625" y="195" class="amt-num">
{amount_num}
</text>

<text x="625" y="245" class="amt-txt">
{amount_unit}
</text>

<!-- ===================================================== -->
<!-- PUBLIC QR -->
<!-- FITS LEFT SQUARE -->
<!-- ===================================================== -->

<image
    href="data:image/svg+xml;base64,{pub_qr}"
    x="60"
    y="40"
    width="442"
    height="442"
/>

<text
    x="255"
    y="495"
    text-anchor="middle"
    class="lbl">
PUBLIC TOKEN
</text>

<!-- ===================================================== -->
<!-- CENTER INFO BOX -->
<!-- FITS RECTANGLE -->
<!-- ===================================================== -->

<text x="640" y="300" class="lbl">
SERIAL NUMBER
</text>

<text x="640" y="325" class="ser">
{serial}
</text>

<text x="640" y="345" class="lbl">
BLOCK HEIGHT
</text>

<text x="640" y="365" class="val">
{issued}
</text>

<text x="760" y="345" class="lbl">
KEYSET ID
</text>

<text x="760" y="365" class="val">
{keyset_id}
</text>

<text x="640" y="385" class="lbl">
MINT ENDPOINT
</text>

<text x="640" y="400" class="link">
{mint_url}
</text>

{lock_svg_block}

<!-- ===================================================== -->
<!-- PRIVATE QR -->
<!-- FITS RIGHT SQUARE -->
<!-- ===================================================== -->

<image
    href="data:image/svg+xml;base64,{priv_qr}"
    x="1400"
    y="40"
    width="442"
    height="442"
/>


<!-- WARNINGS -->
<text
    x="1620"
    y="495"
    text-anchor="middle"
    class="warn">
{priv_warn_text}
</text>


<!-- HASH -->
<text
    x="1900"
    y="535"
    transform="rotate(-90 1898 535)"
    class="hash">
{full_hash}
</text>

<!-- ===================================================== -->
<!-- OPTIONAL SMALL DENOMINATION SEAL -->
<!-- ===================================================== -->

<!-- Vector Overlays on Background Circles -->
<defs>
  <path id="rightCirclePath" d="M 645 106 A 24 24 0 1 1 645 58 A 24 24 0 1 1 645 106" />
</defs>

<!-- Left Circle: Diamond & RBE -->
<polygon points="665,50 693,82 665,114 635,82" fill="none" stroke="#33691E" stroke-width="1.5"/>
<g transform="translate(665, 82)">
  <!-- E -->
  <text x="14" y="8" font-size="28" font-family="'Times New Roman', Times, serif" font-weight="bold" fill="none" stroke="#33691E" stroke-width="1" text-anchor="middle" transform="scale(0.7, 1.2)">E</text>
  <!-- R -->
  <text x="-14" y="8" font-size="28" font-family="'Times New Roman', Times, serif" font-weight="bold" fill="none" stroke="#33691E" stroke-width="1" text-anchor="middle" transform="scale(0.7, 1.2)">R</text>
  <!-- B -->
  <text x="0" y="12" font-size="38" font-family="'Times New Roman', Times, serif" font-weight="bold" fill="none" stroke="#33691E" stroke-width="1.5" text-anchor="middle" transform="scale(0.75, 1.2)">B</text>
</g>


<g transform="translate(630, 0)">
  <text font-size="7" font-weight="bold" fill="#3E2723" font-family="'Courier New', monospace" letter-spacing="1">
    <textPath href="#rightCirclePath" startOffset="50%" text-anchor="middle">DECENTRALIZED &#183; SOUND &#183; MONEY</textPath>
  </text>
</g>

<!-- Right Circle: B icon & Curved Text -->
<g transform="translate(1233, 44) scale(2)">
  <path fill="#3E2723" d="M28.4,15.7c-0.2-1.3-1-2.1-2.7-2.6v-3.2h-2.5v3.1c-0.6-0.1-1.3-0.3-2-0.5v-3h-2.5v3.1 c-0.6-0.1-1.1-0.3-1.6-0.4l0-0.1h-3.4l0.7,2.8c0.4,0.1,0.7,0.2,1,0.3c0.3,0.1,0.5,0.4,0.4,0.8l-1.3,5.4c-0.1,0.1-0.2,0.1-0.4,0.1 c-0.3-0.1-0.6-0.2-1-0.3l-0.7,2.8h3.3c0.6,0.2,1.2,0.3,1.8,0.5v3.1h2.5v-3.2c0.7,0.2,1.3,0.3,2,0.5v3.1h2.5v-3.3 c2.3-0.5,3.9-1.4,4.2-3.7c0.2-1.8-0.5-2.8-1.7-3.4C28,20,28.6,18.8,28.4,15.7z M25.1,22.8c-0.3,2-2.4,1.4-3.1,1.2v-4.8 C22.7,19.3,25.4,19.9,25.1,22.8z M24.6,16c-0.3,1.8-2.1,1.3-2.6,1.1v-4.2C22.6,13,25,13.6,24.6,16z"/>
</g>


</svg>"##,
        bg_b64 = bg_b64,
        amount_num = amount_num,
        amount_unit = amount_unit,
        mint_url = mint_url,
        serial = serial,
        keyset_id = keyset_id,
        issued = issued,
        full_hash = full_hash,
        pub_qr = pub_qr,
        priv_qr = priv_qr,
        amt_color = amt_color,
        subtitle_text = subtitle_text,
        priv_warn_text = priv_warn_text,
        lock_svg_block = lock_svg_block,
    )
}


//legacy large notes


// fn build_large_svg(
//     bg_large_b64: &str,
//     amount_num: &str,
//     amount_unit: &str,
//     mint_url: &str,
//     serial: &str,
//     keyset_id: &str,
//     issued: &str,
//     full_hash: &str,
//     pub_qr: &str,
//     priv_qr: &str,
//     amt_color: &str,
// ) -> String {
//     format!(
//         r##"<?xml version="1.0" encoding="UTF-8"?>
// <svg viewBox="0 0 1024 518" width="100%" height="100%" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">
// <defs>
//   <style>
//     .hd  {{ font: bold 32px 'Georgia', serif; fill:#3E2723; }}
//     .sub {{ font: 14px 'Georgia', serif; fill:#5D4037; letter-spacing:1px; }}
//     .amt-num {{ font: bold 68px 'Georgia', serif; fill:{amt_color}; }}
//     .amt-txt {{ font: bold 36px 'Georgia', serif; fill:{amt_color}; letter-spacing:2px; }}
//     .lbl {{ font: 12px 'Courier New', monospace; fill:#424242; font-weight:bold; letter-spacing:1px; }}
//     .val {{ font: bold 16px 'Courier New', monospace; fill:#212121; }}
//     .ser {{ font: bold 22px 'Courier New', monospace; fill:#B71C1C; letter-spacing:4px; }}
//     .link{{ font: 14px 'Courier New', monospace; fill:#212121; text-decoration:none; }}
//     .wlbl{{ font: bold 18px 'Courier New', monospace; fill:#FFECB3; letter-spacing:1px; }}
//     .wsub{{ font: bold 10px 'Courier New', monospace; fill:#5D4037; }}
//     .warn{{ font: bold 12px 'Courier New', monospace; fill:#B71C1C; }}
//   </style>
// </defs>

// <image href="data:image/jpeg;base64,{bg_large_b64}" x="0" y="0" width="1024" height="518" />

// <!-- Vector Overlays on Background Circles -->
// <defs>
//   <path id="rightCirclePath" d="M 645 106 A 24 24 0 1 1 645 58 A 24 24 0 1 1 645 106" />
// </defs>

// <!-- Left Circle: Diamond & RBE -->
// <polygon points="118,50 146,82 118,114 88,82" fill="none" stroke="#33691E" stroke-width="1.5"/>
// <g transform="translate(118, 82)">
//   <!-- E -->
//   <text x="14" y="8" font-size="28" font-family="'Times New Roman', Times, serif" font-weight="bold" fill="none" stroke="#33691E" stroke-width="1" text-anchor="middle" transform="scale(0.7, 1.2)">E</text>
//   <!-- R -->
//   <text x="-14" y="8" font-size="28" font-family="'Times New Roman', Times, serif" font-weight="bold" fill="none" stroke="#33691E" stroke-width="1" text-anchor="middle" transform="scale(0.7, 1.2)">R</text>
//   <!-- B -->
//   <text x="0" y="12" font-size="38" font-family="'Times New Roman', Times, serif" font-weight="bold" fill="none" stroke="#33691E" stroke-width="1.5" text-anchor="middle" transform="scale(0.75, 1.2)">B</text>
// </g>

// <!-- Right Circle: B icon & Curved Text -->
// <g transform="translate(627, 43) scale(2)">
//   <path fill="#3E2723" d="M28.4,15.7c-0.2-1.3-1-2.1-2.7-2.6v-3.2h-2.5v3.1c-0.6-0.1-1.3-0.3-2-0.5v-3h-2.5v3.1 c-0.6-0.1-1.1-0.3-1.6-0.4l0-0.1h-3.4l0.7,2.8c0.4,0.1,0.7,0.2,1,0.3c0.3,0.1,0.5,0.4,0.4,0.8l-1.3,5.4c-0.1,0.1-0.2,0.1-0.4,0.1 c-0.3-0.1-0.6-0.2-1-0.3l-0.7,2.8h3.3c0.6,0.2,1.2,0.3,1.8,0.5v3.1h2.5v-3.2c0.7,0.2,1.3,0.3,2,0.5v3.1h2.5v-3.3 c2.3-0.5,3.9-1.4,4.2-3.7c0.2-1.8-0.5-2.8-1.7-3.4C28,20,28.6,18.8,28.4,15.7z M25.1,22.8c-0.3,2-2.4,1.4-3.1,1.2v-4.8 C22.7,19.3,25.4,19.9,25.1,22.8z M24.6,16c-0.3,1.8-2.1,1.3-2.6,1.1v-4.2C22.6,13,25,13.6,24.6,16z"/>
// </g>
// <g transform="translate(27, 0)">
//   <text font-size="7" font-weight="bold" fill="#3E2723" font-family="'Courier New', monospace" letter-spacing="1">
//     <textPath href="#rightCirclePath" startOffset="50%" text-anchor="middle">DECENTRALIZED &#183; SOUND &#183; MONEY</textPath>
//   </text>
// </g>

// <!-- Title & Header -->
// <text x="175" y="85" class="hd">RESERVE BANK OF ECASH</text>
// <text x="175" y="105" class="sub">BEARER TOKEN &#183; REDEEMABLE FOR BITCOIN</text>

// <!-- Amount Display -->
// <text x="95" y="195" class="amt-num">{amount_num}</text>
// <text x="95" y="240" class="amt-txt">{amount_unit}</text>

// <!-- Info Grid -->
// <text x="100" y="290" class="lbl">SERIAL NUMBER</text>
// <text x="100" y="310" class="ser">{serial}</text>

// <text x="100" y="340" class="lbl">BLOCK HEIGHT</text>
// <text x="100" y="355" class="val">{issued}</text>

// <text x="215" y="340" class="lbl">KEYSET ID</text>
// <text x="215" y="355" class="val">{keyset_id}</text>

// <text x="100" y="380" class="lbl">MINT ENDPOINT</text>
// <text x="100" y="395" class="link">{mint_url}</text>

// <!-- Public QR Code -->
// <image href="data:image/svg+xml;base64,{pub_qr}" x="438" y="190" width="205" height="205"/>
// <text x="550" y="420" text-anchor="middle" class="lbl">SCAN TO VERIFY</text>

// <!-- Vertical Hash -->
// <text x="695" y="555" class="lbl" font-size="7" fill="#5D4037" transform="rotate(-90 695 535)">HASH: {full_hash}</text>

// <!-- Right Stub (x > 750) -->
// <!-- Red Box for SECRETS BELOW -->
// <g transform="translate(785, 56)">
//   <path d="M 0 12 L 7 -2 L 14 12 Z" fill="none" stroke="#FFECB3" stroke-width="1.5" />
//   <text x="7" y="10" font-size="10" font-family="monospace" font-weight="bold" fill="#FFECB3" text-anchor="middle">!</text>
// </g>
// <g transform="translate(950, 56)">
//   <path d="M 0 12 L 7 -2 L 14 12 Z" fill="none" stroke="#FFECB3" stroke-width="1.5" />
//   <text x="7" y="10" font-size="10" font-family="monospace" font-weight="bold" fill="#FFECB3" text-anchor="middle">!</text>
// </g>
// <text x="875" y="67" text-anchor="middle" class="wlbl">SECRETS BELOW</text>

// <text x="875" y="87" text-anchor="middle" class="wsub">SCRATCH TO REVEAL</text>
// <text x="875" y="102" text-anchor="middle" class="wsub">REDEMPTION KEY</text>

// <!-- Private QR Code -->
// <image href="data:image/svg+xml;base64,{priv_qr}" x="780" y="185" width="205" height="205"/>

// <text x="880" y="410" text-anchor="middle" class="warn">DO NOT SHARE THIS CODE.</text>
// <text x="880" y="430" text-anchor="middle" class="warn">IT CONTROLS THE FUNDS.</text>

// </svg>"##,
//         bg_large_b64 = bg_large_b64,
//         amount_num = amount_num,
//         amount_unit = amount_unit,
//         mint_url = mint_url,
//         serial = serial,
//         keyset_id = keyset_id,
//         issued = issued,
//         full_hash = full_hash,
//         pub_qr = pub_qr,
//         priv_qr = priv_qr,
//         amt_color = amt_color,
//     )
// }

#[cfg(test)]
mod npub_tests {
    use super::*;

    #[test]
    fn encodes_xonly_and_compressed_hex_to_nip19_npub() {
        let g_xonly = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
        let expected = "npub10xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqpkge6d";
        assert_eq!(encode_npub_from_hex(g_xonly).as_deref(), Some(expected));
        assert_eq!(
            encode_npub_from_hex(&format!("02{g_xonly}")).as_deref(),
            Some(expected)
        );
        assert_eq!(format_short_npub(g_xonly), "npub10xlxvlh…vqpkge6d");
    }

    #[test]
    fn renders_both_p2pk_lock_and_signed_issuer_in_svg() {
        let g_xonly = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
        let entries = vec![ecash_core::types::PublicTokenEntry {
            mint: "https://mint.example".to_string(),
            proofs: vec![ecash_core::types::PublicProof {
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
        let lock = ecash_core::p2pk::P2pkLock {
            pubkey: format!("02{g_xonly}"),
            extra_pubkeys: vec![],
            n_sigs: 1,
            locktime: Some(1_800_000_000),
            refund_pubkeys: vec![],
        };
        let validation_hash =
            ecash_core::dhke::compute_note_validation_hash(&entries, Some(&lock));
        let note = PhysicalNote {
            amount_sats: 1000,
            mint_urls: vec!["https://mint.example".to_string()],
            serial: "TEST-1234-5678".to_string(),
            validation_hash: validation_hash.clone(),
            block_height: 900_000,
            fee_strategy: "direct".to_string(),
            public_data: ecash_core::types::PublicNoteData {
                entries,
                validation_hash,
                face_value_sats: 1000,
                p2pk_lock: Some(lock),
                issuer_attestation: Some(ecash_core::IssuerAttestation {
                    issuer_pubkey: g_xonly.to_string(),
                    signature: "aa".repeat(64),
                }),
            },
            private_data: ecash_core::types::PrivateNoteData {
                master_seed_hex: "bb".repeat(32),
            },
        };

        let svg = generate_note_svg(&note).expect("svg");
        assert!(svg.contains("P2PK LOCKED TO"));
        assert!(svg.contains("REFUND AFTER"));
        assert!(svg.contains("SIGNED ISSUER"));
        assert!(svg.contains("npub10xlxvlh…vqpkge6d"));
    }
}
