//! Recover and inspect Cashu mint or melt transactions by Quote ID.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{anyhow, Context, Result};
use ecash_core::derivation::TokenDerivation;
use ecash_core::dhke::{hash_to_curve, point_from_hex, point_to_hex, verify_dleq, BlindingSession};
use ecash_core::types::{
    Proof, ReceiveLightningTransactionData, Transaction, TransactionStatus, TransactionType,
};
use serde::{Deserialize, Serialize};

use crate::client::{KeysetInfo, MeltQuoteDetails, MintClient, MintQuoteDetails};
use crate::history::{apply_transaction_diff, check_transaction_network};
use crate::melt::parse_dleq;
use crate::proof_selection::split_for_pocket_change;
use crate::restore::restore_from_mints_adaptive;
use crate::state::{normalize_mint_url, WalletState};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum QuoteKind {
    Mint,
    Melt,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum QuoteKindHint {
    #[default]
    Auto,
    Mint,
    Melt,
}

impl QuoteKindHint {
    pub fn from_optional_str(raw: Option<&str>) -> Result<Self> {
        match raw.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
            None | Some("") | Some("auto") => Ok(Self::Auto),
            Some("mint") => Ok(Self::Mint),
            Some("melt") => Ok(Self::Melt),
            Some(other) => Err(anyhow!("Unsupported quote type hint '{}'", other)),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum QuoteState {
    Unpaid,
    Paid,
    Issued,
    Pending,
    Expired,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct QuoteInspection {
    pub mint_url: String,
    pub quote_id: String,
    pub kind: QuoteKind,
    pub state: QuoteState,
    pub amount_sats: u64,
    pub fee_reserve_sats: Option<u64>,
    pub unit: String,
    pub invoice: Option<String>,
    pub expiry: Option<u64>,
    pub payment_preimage: Option<String>,
    pub has_local_transaction: bool,
    pub local_tx_status: Option<TransactionStatus>,
    pub can_claim: bool,
    pub requires_nut20_signature: bool,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct QuoteRestoreOutcome {
    pub mint_url: String,
    pub quote_id: String,
    pub kind: QuoteKind,
    pub state: QuoteState,
    pub status: String,
    pub recovered_sats: u64,
    pub tx_id: Option<String>,
    pub payment_preimage: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone)]
pub enum FetchedQuote {
    Mint(MintQuoteDetails),
    Melt(MeltQuoteDetails),
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

pub fn validate_quote_id(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(anyhow!("Quote ID cannot be empty"));
    }
    if trimmed.len() > 512 {
        return Err(anyhow!("Quote ID is too long"));
    }
    if trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
        || trimmed.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(anyhow!("Quote ID contains invalid characters"));
    }
    Ok(trimmed.to_string())
}

pub fn validate_mint_url(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(anyhow!("Mint URL cannot be empty"));
    }
    let normalized = normalize_mint_url(trimmed);
    let parsed = reqwest::Url::parse(&normalized).map_err(|_| anyhow!("Invalid mint URL"))?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err(anyhow!("Invalid mint URL"));
    }
    Ok(normalized)
}

pub fn find_local_tx_by_quote_id<'a>(
    transactions: &'a [Transaction],
    quote_id: &str,
) -> Option<&'a Transaction> {
    transactions.iter().find(|tx| {
        tx.id == quote_id
            || match &tx.tx_type {
                TransactionType::Mint(d) => d.quote_id == quote_id,
                TransactionType::ReceiveLightning(d) => d.quote_id == quote_id,
                TransactionType::ReceiveOnchain(d) => d.quote_id.as_deref() == Some(quote_id),
                TransactionType::Melt(d) => d.quote_id == quote_id,
                TransactionType::Issue(d) => d.quote_id == quote_id,
                _ => false,
            }
    })
}

fn classify_mint_state(details: &MintQuoteDetails, now: u64) -> QuoteState {
    match details.state.as_str() {
        "ISSUED" => QuoteState::Issued,
        "PAID" => QuoteState::Paid,
        "PENDING" => QuoteState::Pending,
        "EXPIRED" => QuoteState::Expired,
        _ => {
            if details.expiry.is_some_and(|exp| exp > 0 && now > exp) {
                QuoteState::Expired
            } else {
                QuoteState::Unpaid
            }
        }
    }
}

fn classify_melt_state(details: &MeltQuoteDetails, now: u64) -> QuoteState {
    match details.state.as_str() {
        "PAID" => QuoteState::Paid,
        "PENDING" => QuoteState::Pending,
        "EXPIRED" => QuoteState::Expired,
        _ => {
            if details.payment_preimage.is_some() {
                QuoteState::Paid
            } else if details.expiry.is_some_and(|exp| exp > 0 && now > exp) {
                QuoteState::Expired
            } else {
                QuoteState::Unpaid
            }
        }
    }
}

/// Lock-free network lookup of a quote on a mint.
pub async fn fetch_quote_from_mint(
    mint_url: &str,
    quote_id: &str,
    hint: QuoteKindHint,
) -> Result<(String, String, FetchedQuote)> {
    let normalized_mint = validate_mint_url(mint_url)?;
    let clean_quote_id = validate_quote_id(quote_id)?;
    let client = MintClient::new(&normalized_mint);

    let fetched = match hint {
        QuoteKindHint::Mint => client
            .fetch_mint_quote_details(&clean_quote_id)
            .await?
            .map(FetchedQuote::Mint)
            .ok_or_else(|| anyhow!("Mint quote '{}' was not found on this mint", clean_quote_id))?,
        QuoteKindHint::Melt => client
            .fetch_melt_quote_details(&clean_quote_id)
            .await?
            .map(FetchedQuote::Melt)
            .ok_or_else(|| anyhow!("Melt quote '{}' was not found on this mint", clean_quote_id))?,
        QuoteKindHint::Auto => {
            if let Some(mint_quote) = client.fetch_mint_quote_details(&clean_quote_id).await? {
                FetchedQuote::Mint(mint_quote)
            } else if let Some(melt_quote) =
                client.fetch_melt_quote_details(&clean_quote_id).await?
            {
                FetchedQuote::Melt(melt_quote)
            } else {
                return Err(anyhow!(
                    "Quote '{}' was not found as a mint or melt quote on this mint",
                    clean_quote_id
                ));
            }
        }
    };

    Ok((normalized_mint, clean_quote_id, fetched))
}

pub fn build_inspection(
    mint_url: String,
    fetched: &FetchedQuote,
    local_tx: Option<&Transaction>,
) -> QuoteInspection {
    let now = now_secs();
    let has_local_transaction = local_tx.is_some();
    let local_tx_status = local_tx.map(|t| t.status.clone());

    match fetched {
        FetchedQuote::Mint(details) => {
            let state = classify_mint_state(details, now);
            let requires_nut20_signature = details
                .pubkey
                .as_deref()
                .is_some_and(|p| !p.trim().is_empty());
            let unit_ok = details.unit.eq_ignore_ascii_case("sat");
            let can_claim = unit_ok
                && !requires_nut20_signature
                && matches!(state, QuoteState::Paid | QuoteState::Issued);
            let summary = if !unit_ok {
                format!(
                    "Quote unit '{}' is not supported; only sat quotes can be restored.",
                    details.unit
                )
            } else if requires_nut20_signature && state == QuoteState::Paid {
                "This paid quote is locked with a NUT-20 signature key and cannot be claimed automatically.".to_string()
            } else {
                match state {
                    QuoteState::Paid => format!(
                        "Lightning invoice paid ({} sats). Ready to mint and credit ecash to your wallet.",
                        details.amount
                    ),
                    QuoteState::Issued => {
                        "This quote was already issued by the mint. Restore will scan for any unspent ecash proofs.".to_string()
                    }
                    QuoteState::Unpaid => {
                        "Lightning invoice has not been paid yet. You can save it to History to auto-claim once paid.".to_string()
                    }
                    QuoteState::Pending => {
                        "Payment is still pending confirmation at the mint.".to_string()
                    }
                    QuoteState::Expired => "This mint quote has expired.".to_string(),
                }
            };
            QuoteInspection {
                mint_url,
                quote_id: details.quote_id.clone(),
                kind: QuoteKind::Mint,
                state,
                amount_sats: details.amount,
                fee_reserve_sats: None,
                unit: details.unit.clone(),
                invoice: details.request.clone(),
                expiry: details.expiry,
                payment_preimage: None,
                has_local_transaction,
                local_tx_status,
                can_claim,
                requires_nut20_signature,
                summary,
            }
        }
        FetchedQuote::Melt(details) => {
            let state = classify_melt_state(details, now);
            let can_claim = (has_local_transaction
                && local_tx_status == Some(TransactionStatus::Pending))
                || (state == QuoteState::Paid && details.has_change);
            let summary = match state {
                QuoteState::Paid => {
                    if has_local_transaction && local_tx_status == Some(TransactionStatus::Pending)
                    {
                        "Lightning payment succeeded. Restore will reconcile the pending transaction and recover any change.".to_string()
                    } else if details.has_change {
                        "Lightning payment succeeded with fee change available. Restore will scan for unspent change proofs.".to_string()
                    } else {
                        "Lightning payment succeeded. Preimage is available below as proof of payment.".to_string()
                    }
                }
                QuoteState::Pending => {
                    "Lightning payment is still in flight at the mint.".to_string()
                }
                QuoteState::Unpaid => {
                    if has_local_transaction && local_tx_status == Some(TransactionStatus::Pending)
                    {
                        "Melt quote is unpaid. Restore will verify proof state and refund unspent proofs if safe.".to_string()
                    } else {
                        "Melt quote is unpaid and no funds were settled.".to_string()
                    }
                }
                QuoteState::Expired => "This melt quote has expired.".to_string(),
                QuoteState::Issued => "Melt quote settled.".to_string(),
            };
            QuoteInspection {
                mint_url,
                quote_id: details.quote_id.clone(),
                kind: QuoteKind::Melt,
                state,
                amount_sats: details.amount,
                fee_reserve_sats: Some(details.fee_reserve),
                unit: details.unit.clone(),
                invoice: None,
                expiry: details.expiry,
                payment_preimage: details.payment_preimage.clone(),
                has_local_transaction,
                local_tx_status,
                can_claim,
                requires_nut20_signature: false,
                summary,
            }
        }
    }
}

fn is_already_minted_error(err_lower: &str) -> bool {
    err_lower.contains("already signed")
        || err_lower.contains("already issued")
        || err_lower.contains("already minted")
        || err_lower.contains("already paid")
        || err_lower.contains("outputs already")
        || err_lower.contains("blinded message already")
}

async fn resolve_keyset_keys(
    client: &MintClient,
    sig_id: &str,
    keyset_cache: &mut HashMap<String, HashMap<u64, String>>,
) -> Result<HashMap<u64, String>> {
    if let Some(keys) = keyset_cache.get(sig_id) {
        return Ok(keys.clone());
    }
    let ks = client
        .fetch_keyset_by_id(sig_id)
        .await
        .with_context(|| format!("Failed to fetch keyset {} during unblinding", sig_id))?;
    keyset_cache.insert(sig_id.to_string(), ks.keys.clone());
    Ok(ks.keys)
}

async fn unblind_signatures_for_outputs(
    client: &MintClient,
    outputs: &[serde_json::Value],
    blinding_sessions_hex: &[String],
    derivation_indices: Option<&[u64]>,
    sigs: &[serde_json::Value],
    restored_outputs: Option<&[serde_json::Value]>,
    trusted_keys: Option<&HashMap<String, HashMap<u64, String>>>,
) -> Result<Vec<Proof>> {
    if sigs.is_empty() {
        return Err(anyhow!("Mint returned no signatures"));
    }

    let mut keyset_cache: HashMap<String, HashMap<u64, String>> =
        trusted_keys.cloned().unwrap_or_default();

    let mut sessions: Vec<(u64, Option<String>, String, u64)> = Vec::new();
    for (out_idx, out_val) in outputs.iter().enumerate() {
        if let (Some(amt), Some(sess_hex)) = (
            out_val["amount"].as_u64(),
            blinding_sessions_hex.get(out_idx),
        ) {
            let b_hex = out_val["B_"].as_str().map(str::to_string);
            let deriv_idx = derivation_indices
                .and_then(|arr| arr.get(out_idx).copied())
                .unwrap_or(0);
            sessions.push((amt, b_hex, sess_hex.clone(), deriv_idx));
        }
    }

    let mut new_proofs = Vec::with_capacity(sigs.len());
    for (sig_idx, sig_val) in sigs.iter().enumerate() {
        let amt = sig_val
            .get("amount")
            .and_then(|a| a.as_u64())
            .ok_or_else(|| anyhow!("Mint signature missing amount"))?;
        let sig_id = sig_val
            .get("id")
            .and_then(|i| i.as_str())
            .ok_or_else(|| anyhow!("Mint signature missing keyset id"))?;
        let c_str = sig_val
            .get("C_")
            .and_then(|c| c.as_str())
            .ok_or_else(|| anyhow!("Mint signature missing C_"))?;

        let keys = resolve_keyset_keys(client, sig_id, &mut keyset_cache).await?;
        let mint_pk_str = keys
            .get(&amt)
            .ok_or_else(|| anyhow!("Keyset {} missing key for amount {}", sig_id, amt))?;
        let c_prime = point_from_hex(c_str).context("Invalid C_ in signature")?;
        let mint_pk = point_from_hex(mint_pk_str).context("Invalid mint pubkey")?;
        let dleq = parse_dleq(sig_val);

        let restored_b_hex = restored_outputs
            .and_then(|arr| arr.get(sig_idx))
            .and_then(|out| out.get("B_"))
            .and_then(|b| b.as_str());

        let mut matched_idx = restored_b_hex.and_then(|b_hex| {
            sessions
                .iter()
                .position(|(d, b, _, _)| (*d == amt || *d == 0) && b.as_deref() == Some(b_hex))
        });

        if let (Some(idx), Some(ref dleq_val)) = (matched_idx, &dleq) {
            let cand = BlindingSession::new(&sessions[idx].2);
            if !verify_dleq(&mint_pk, &c_prime, &cand.b_prime, dleq_val) {
                matched_idx = None;
            }
        }

        if matched_idx.is_none() {
            if let Some(ref dleq_val) = dleq {
                matched_idx = sessions.iter().position(|(d, _, sess_hex, _)| {
                    if *d != amt && *d != 0 {
                        return false;
                    }
                    let cand = BlindingSession::new(sess_hex);
                    verify_dleq(&mint_pk, &c_prime, &cand.b_prime, dleq_val)
                });
            }
        }

        if matched_idx.is_none() {
            matched_idx = sessions
                .iter()
                .position(|(d, _, _, _)| *d == amt)
                .or_else(|| sessions.iter().position(|(d, _, _, _)| *d == 0));
        }

        let idx = matched_idx
            .ok_or_else(|| anyhow!("No matching blinding session for amount {}", amt))?;
        let (_, _, sess_hex, deriv_idx) = sessions.remove(idx);

        let sess = BlindingSession::new(&sess_hex);
        let mut proof = sess.unblind(&c_prime, &mint_pk, amt, sig_id, dleq);
        proof.derivation_index = deriv_idx;
        new_proofs.push(proof);
    }

    Ok(new_proofs)
}

fn filter_new_proofs(existing: &[Proof], candidates: Vec<Proof>) -> Vec<Proof> {
    let existing_secrets: HashSet<&str> = existing.iter().map(|p| p.secret.as_str()).collect();
    let mut seen = HashSet::new();
    candidates
        .into_iter()
        .filter(|p| !existing_secrets.contains(p.secret.as_str()) && seen.insert(p.secret.clone()))
        .collect()
}

fn extract_local_mint_outputs(
    tx: &Transaction,
) -> Option<(String, Vec<serde_json::Value>, Vec<String>)> {
    match &tx.tx_type {
        TransactionType::Mint(d)
            if !d.outputs.is_empty() && !d.blinding_sessions_hex.is_empty() =>
        {
            Some((
                tx.id.clone(),
                d.outputs.clone(),
                d.blinding_sessions_hex.clone(),
            ))
        }
        TransactionType::ReceiveLightning(d)
            if !d.outputs.is_empty() && !d.blinding_sessions_hex.is_empty() =>
        {
            Some((
                tx.id.clone(),
                d.outputs.clone(),
                d.blinding_sessions_hex.clone(),
            ))
        }
        TransactionType::ReceiveOnchain(d)
            if !d.outputs.is_empty() && !d.blinding_sessions_hex.is_empty() =>
        {
            Some((
                tx.id.clone(),
                d.outputs.clone(),
                d.blinding_sessions_hex.clone(),
            ))
        }
        _ => None,
    }
}

fn derive_mint_outputs(
    state: &mut WalletState,
    mint_url: &str,
    amount_sats: u64,
    keyset: &KeysetInfo,
) -> Result<(Vec<serde_json::Value>, Vec<String>, Vec<u64>)> {
    state.cache_mint_keys(
        mint_url,
        HashMap::from([(keyset.id.clone(), keyset.keys.clone())]),
    );
    state.ensure_mint(mint_url);
    state.advance_derivation_index_past_proofs();

    let desired_amounts = split_for_pocket_change(
        amount_sats,
        state.proofs.get(mint_url).map(Vec::as_slice).unwrap_or(&[]),
    );
    let mut deriv = TokenDerivation::from_hex(&state.seed_hex)
        .map_err(|e| anyhow!("Invalid wallet seed: {}", e))?;
    deriv.index = state.derivation_index;

    let mut outputs = Vec::with_capacity(desired_amounts.len());
    let mut sessions_hex = Vec::with_capacity(desired_amounts.len());
    let mut indices = Vec::with_capacity(desired_amounts.len());

    for &amt in &desired_amounts {
        let idx = deriv.index;
        let sess = deriv.next_session();
        outputs.push(serde_json::json!({
            "amount": amt,
            "id": keyset.id,
            "B_": sess.b_prime_hex()
        }));
        sessions_hex.push(sess.to_session_hex());
        indices.push(idx);
    }

    state.derivation_index = deriv.index;
    Ok((outputs, sessions_hex, indices))
}

fn persist_wallet(state: &mut WalletState, wallet_path: &PathBuf, passphrase: &str) -> Result<()> {
    state.normalize_proofs_for_persistence();
    state.save_encrypted(wallet_path, passphrase)
}

/// Restore or reconcile a Cashu transaction from a fetched mint/melt quote.
pub async fn restore_fetched_quote(
    state: &mut WalletState,
    wallet_path: &PathBuf,
    passphrase: &str,
    mint_url: &str,
    fetched: FetchedQuote,
    track_if_unpaid: bool,
) -> Result<QuoteRestoreOutcome> {
    let normalized_mint = validate_mint_url(mint_url)?;
    let client = MintClient::new(&normalized_mint);
    let now = now_secs();

    match fetched {
        FetchedQuote::Mint(details) => {
            let quote_id = details.quote_id.clone();
            let qstate = classify_mint_state(&details, now);

            if !details.unit.eq_ignore_ascii_case("sat") {
                return Err(anyhow!(
                    "Only sat-denominated Cashu quotes are supported (quote unit is '{}')",
                    details.unit
                ));
            }

            match qstate {
                QuoteState::Paid => {
                    if details
                        .pubkey
                        .as_deref()
                        .is_some_and(|p| !p.trim().is_empty())
                    {
                        return Err(anyhow!(
                            "This mint quote requires a NUT-20 quote signature and cannot be claimed automatically"
                        ));
                    }

                    let local_existing =
                        find_local_tx_by_quote_id(&state.transactions, &quote_id).cloned();
                    let (tx_id, outputs, sessions_hex, deriv_indices) =
                        if let Some((existing_id, existing_outputs, existing_sessions)) =
                            local_existing.as_ref().and_then(extract_local_mint_outputs)
                        {
                            (existing_id, existing_outputs, existing_sessions, None)
                        } else {
                            if details.amount == 0 {
                                return Err(anyhow!(
                                    "Mint quote did not specify an amount and has no local record"
                                ));
                            }
                            let keyset = client.fetch_keyset().await.with_context(|| {
                                format!("Failed to fetch keyset from {}", normalized_mint)
                            })?;
                            let previous_index = state.derivation_index;
                            let (outputs, sessions_hex, indices) = derive_mint_outputs(
                                state,
                                &normalized_mint,
                                details.amount,
                                &keyset,
                            )?;

                            let tx_id = if let Some(ref existing) = local_existing {
                                existing.id.clone()
                            } else {
                                let pending_tx = Transaction {
                                    id: quote_id.clone(),
                                    tx_type: TransactionType::ReceiveLightning(
                                        ReceiveLightningTransactionData {
                                            quote_id: quote_id.clone(),
                                            outputs: outputs.clone(),
                                            blinding_sessions_hex: sessions_hex.clone(),
                                            invoice: details.request.clone(),
                                        },
                                    ),
                                    amount: details.amount,
                                    fee: 0,
                                    status: TransactionStatus::Pending,
                                    timestamp: now,
                                    mint_url: normalized_mint.clone(),
                                };
                                state.record_transaction(pending_tx);
                                quote_id.clone()
                            };

                            if let Err(err) = persist_wallet(state, wallet_path, passphrase) {
                                if local_existing.is_none() {
                                    state.transactions.retain(|t| t.id != tx_id);
                                }
                                state.derivation_index = previous_index;
                                return Err(err.context(
                                    "Failed to save recovery checkpoint before minting quote",
                                ));
                            }
                            (tx_id, outputs, sessions_hex, Some(indices))
                        };

                    let trusted_keys = state.trusted_keys.get(&normalized_mint).cloned();
                    let (proofs, used_restore) = match client
                        .mint_tokens(&quote_id, outputs.clone())
                        .await
                    {
                        Ok(sigs) => {
                            let unblinded = unblind_signatures_for_outputs(
                                &client,
                                &outputs,
                                &sessions_hex,
                                deriv_indices.as_deref(),
                                &sigs,
                                None,
                                trusted_keys.as_ref(),
                            )
                            .await?;
                            (unblinded, false)
                        }
                        Err(mint_err) => {
                            let err_lower = mint_err.to_string().to_lowercase();
                            if !is_already_minted_error(&err_lower) {
                                return Err(anyhow!(
                                    "Failed to mint tokens for quote {}: {}",
                                    quote_id,
                                    mint_err
                                ));
                            }
                            let (out_arr, sig_arr) = client
                                .restore_tokens(outputs.clone())
                                .await
                                .with_context(|| {
                                format!("Quote {} was already issued and restore failed", quote_id)
                            })?;
                            if sig_arr.is_empty() {
                                return Err(anyhow!(
                                    "Quote {} was already issued, and the mint returned no matching signatures",
                                    quote_id
                                ));
                            }
                            let unblinded = unblind_signatures_for_outputs(
                                &client,
                                &outputs,
                                &sessions_hex,
                                deriv_indices.as_deref(),
                                &sig_arr,
                                Some(&out_arr),
                                trusted_keys.as_ref(),
                            )
                            .await?;
                            (unblinded, true)
                        }
                    };

                    let candidate_proofs = if used_restore {
                        let ys: Vec<String> = proofs
                            .iter()
                            .map(|p| point_to_hex(&hash_to_curve(p.secret.as_bytes())))
                            .collect();
                        let states = client.check_state(&ys).await?;
                        proofs
                            .into_iter()
                            .filter(|p| {
                                let y = point_to_hex(&hash_to_curve(p.secret.as_bytes()));
                                states.get(&y).map(String::as_str) == Some("UNSPENT")
                            })
                            .collect()
                    } else {
                        proofs
                    };

                    let existing_for_mint = state
                        .proofs
                        .get(&normalized_mint)
                        .map(Vec::as_slice)
                        .unwrap_or(&[]);
                    let new_proofs = filter_new_proofs(existing_for_mint, candidate_proofs);
                    let recovered_sats: u64 = new_proofs.iter().map(|p| p.amount).sum();

                    if !new_proofs.is_empty() {
                        state.credit_proofs(&normalized_mint, new_proofs);
                    } else {
                        state.ensure_mint(&normalized_mint);
                    }
                    if let Some(tx) = state.find_transaction_mut(&tx_id) {
                        tx.status = TransactionStatus::Success;
                        if tx.amount == 0 && recovered_sats > 0 {
                            tx.amount = recovered_sats;
                        }
                    }
                    persist_wallet(state, wallet_path, passphrase).with_context(|| {
                        format!(
                            "Tokens were minted ({} sats) for quote {}, but saving the encrypted wallet failed",
                            recovered_sats, quote_id
                        )
                    })?;

                    let status = if used_restore {
                        if recovered_sats > 0 {
                            "restored"
                        } else {
                            "already_claimed"
                        }
                    } else {
                        "minted"
                    };
                    let message = if recovered_sats > 0 {
                        format!(
                            "Successfully claimed {} sats from quote {}.",
                            recovered_sats, quote_id
                        )
                    } else {
                        "Quote was already claimed into your wallet.".to_string()
                    };

                    Ok(QuoteRestoreOutcome {
                        mint_url: normalized_mint,
                        quote_id,
                        kind: QuoteKind::Mint,
                        state: QuoteState::Issued,
                        status: status.to_string(),
                        recovered_sats,
                        tx_id: Some(tx_id),
                        payment_preimage: None,
                        message,
                    })
                }
                QuoteState::Issued => {
                    let local_existing =
                        find_local_tx_by_quote_id(&state.transactions, &quote_id).cloned();
                    if let Some((tx_id, outputs, sessions_hex)) =
                        local_existing.as_ref().and_then(extract_local_mint_outputs)
                    {
                        let trusted_keys = state.trusted_keys.get(&normalized_mint).cloned();
                        let (out_arr, sig_arr) = client
                            .restore_tokens(outputs.clone())
                            .await
                            .with_context(|| {
                                format!("Failed to query /v1/restore for quote {}", quote_id)
                            })?;
                        let mut recovered_sats = 0_u64;
                        if !sig_arr.is_empty() {
                            let unblinded = unblind_signatures_for_outputs(
                                &client,
                                &outputs,
                                &sessions_hex,
                                None,
                                &sig_arr,
                                Some(&out_arr),
                                trusted_keys.as_ref(),
                            )
                            .await?;
                            let ys: Vec<String> = unblinded
                                .iter()
                                .map(|p| point_to_hex(&hash_to_curve(p.secret.as_bytes())))
                                .collect();
                            let states = client.check_state(&ys).await?;
                            let unspent: Vec<Proof> = unblinded
                                .into_iter()
                                .filter(|p| {
                                    let y = point_to_hex(&hash_to_curve(p.secret.as_bytes()));
                                    states.get(&y).map(String::as_str) == Some("UNSPENT")
                                })
                                .collect();
                            let existing_for_mint = state
                                .proofs
                                .get(&normalized_mint)
                                .map(Vec::as_slice)
                                .unwrap_or(&[]);
                            let new_proofs = filter_new_proofs(existing_for_mint, unspent);
                            recovered_sats = new_proofs.iter().map(|p| p.amount).sum();
                            if !new_proofs.is_empty() {
                                state.credit_proofs(&normalized_mint, new_proofs);
                            }
                        }
                        if let Some(tx) = state.find_transaction_mut(&tx_id) {
                            tx.status = TransactionStatus::Success;
                        }
                        persist_wallet(state, wallet_path, passphrase)?;
                        let (status, message) = if recovered_sats > 0 {
                            (
                                "restored",
                                format!(
                                    "Recovered {} unspent sats from already-issued quote {}.",
                                    recovered_sats, quote_id
                                ),
                            )
                        } else {
                            (
                                "already_claimed",
                                "Quote was already issued. All proofs are either already in your wallet or spent.".to_string(),
                            )
                        };
                        return Ok(QuoteRestoreOutcome {
                            mint_url: normalized_mint,
                            quote_id,
                            kind: QuoteKind::Mint,
                            state: QuoteState::Issued,
                            status: status.to_string(),
                            recovered_sats,
                            tx_id: Some(tx_id),
                            payment_preimage: None,
                            message,
                        });
                    }

                    state.ensure_mint(&normalized_mint);
                    let recovered_sats = restore_from_mints_adaptive(
                        state,
                        wallet_path,
                        passphrase,
                        vec![normalized_mint.clone()],
                        None,
                    )
                    .await?;
                    persist_wallet(state, wallet_path, passphrase)?;

                    let (status, message) = if recovered_sats > 0 {
                        (
                            "restored",
                            format!(
                                "Recovered {} unspent sats from {} via deterministic seed scan.",
                                recovered_sats, normalized_mint
                            ),
                        )
                    } else {
                        (
                            "already_claimed",
                            "Quote was already issued, and no new unspent proofs were found for this wallet seed.".to_string(),
                        )
                    };

                    Ok(QuoteRestoreOutcome {
                        mint_url: normalized_mint,
                        quote_id,
                        kind: QuoteKind::Mint,
                        state: QuoteState::Issued,
                        status: status.to_string(),
                        recovered_sats,
                        tx_id: local_existing.map(|t| t.id),
                        payment_preimage: None,
                        message,
                    })
                }
                QuoteState::Unpaid => {
                    let local_existing =
                        find_local_tx_by_quote_id(&state.transactions, &quote_id).cloned();
                    if track_if_unpaid && local_existing.is_none() && details.amount > 0 {
                        let keyset = client.fetch_keyset().await.with_context(|| {
                            format!("Failed to fetch keyset from {}", normalized_mint)
                        })?;
                        let previous_index = state.derivation_index;
                        let (outputs, sessions_hex, _) =
                            derive_mint_outputs(state, &normalized_mint, details.amount, &keyset)?;
                        let pending_tx = Transaction {
                            id: quote_id.clone(),
                            tx_type: TransactionType::ReceiveLightning(
                                ReceiveLightningTransactionData {
                                    quote_id: quote_id.clone(),
                                    outputs,
                                    blinding_sessions_hex: sessions_hex,
                                    invoice: details.request.clone(),
                                },
                            ),
                            amount: details.amount,
                            fee: 0,
                            status: TransactionStatus::Pending,
                            timestamp: now,
                            mint_url: normalized_mint.clone(),
                        };
                        state.record_transaction(pending_tx);
                        if let Err(err) = persist_wallet(state, wallet_path, passphrase) {
                            state.transactions.retain(|t| t.id != quote_id);
                            state.derivation_index = previous_index;
                            return Err(err);
                        }
                        return Ok(QuoteRestoreOutcome {
                            mint_url: normalized_mint,
                            quote_id: quote_id.clone(),
                            kind: QuoteKind::Mint,
                            state: QuoteState::Unpaid,
                            status: "tracked".to_string(),
                            recovered_sats: 0,
                            tx_id: Some(quote_id),
                            payment_preimage: None,
                            message: "Saved unpaid quote to History. It will auto-claim once the Lightning invoice is paid.".to_string(),
                        });
                    }
                    Ok(QuoteRestoreOutcome {
                        mint_url: normalized_mint,
                        quote_id,
                        kind: QuoteKind::Mint,
                        state: QuoteState::Unpaid,
                        status: "unpaid".to_string(),
                        recovered_sats: 0,
                        tx_id: local_existing.map(|t| t.id),
                        payment_preimage: None,
                        message: "Quote is unpaid at the mint.".to_string(),
                    })
                }
                QuoteState::Pending => Ok(QuoteRestoreOutcome {
                    mint_url: normalized_mint,
                    quote_id,
                    kind: QuoteKind::Mint,
                    state: QuoteState::Pending,
                    status: "pending".to_string(),
                    recovered_sats: 0,
                    tx_id: find_local_tx_by_quote_id(&state.transactions, &details.quote_id)
                        .map(|t| t.id.clone()),
                    payment_preimage: None,
                    message: "Quote is still pending at the mint. Try again shortly.".to_string(),
                }),
                QuoteState::Expired => {
                    let local_id = find_local_tx_by_quote_id(&state.transactions, &quote_id)
                        .map(|t| t.id.clone());
                    if let Some(ref id) = local_id {
                        if let Some(tx) = state.find_transaction_mut(id) {
                            if tx.status == TransactionStatus::Pending {
                                tx.status = TransactionStatus::Failed;
                                persist_wallet(state, wallet_path, passphrase)?;
                            }
                        }
                    }
                    Ok(QuoteRestoreOutcome {
                        mint_url: normalized_mint,
                        quote_id,
                        kind: QuoteKind::Mint,
                        state: QuoteState::Expired,
                        status: "expired".to_string(),
                        recovered_sats: 0,
                        tx_id: local_id,
                        payment_preimage: None,
                        message: "This mint quote has expired.".to_string(),
                    })
                }
            }
        }
        FetchedQuote::Melt(details) => {
            let quote_id = details.quote_id.clone();
            let qstate = classify_melt_state(&details, now);
            let local_tx = find_local_tx_by_quote_id(&state.transactions, &quote_id).cloned();

            if let Some(tx) = local_tx.as_ref() {
                if tx.status == TransactionStatus::Pending {
                    let balance_before = state.total_balance();
                    let trusted_keys = state.trusted_keys.get(&tx.mint_url).cloned();
                    let diff = check_transaction_network(tx, trusted_keys.as_ref()).await?;
                    let final_status =
                        apply_transaction_diff(state, wallet_path, passphrase, &tx.id, diff)
                            .await?;
                    let balance_after = state.total_balance();
                    let recovered_sats = balance_after.saturating_sub(balance_before);
                    let message = match final_status {
                        TransactionStatus::Success => {
                            if recovered_sats > 0 {
                                format!(
                                    "Melt payment confirmed and {} sats in fee change were recovered.",
                                    recovered_sats
                                )
                            } else {
                                "Melt payment confirmed as paid.".to_string()
                            }
                        }
                        TransactionStatus::Failed => {
                            if recovered_sats > 0 {
                                format!(
                                    "Melt payment failed safely and {} sats were refunded to your wallet.",
                                    recovered_sats
                                )
                            } else {
                                "Melt payment failed safely.".to_string()
                            }
                        }
                        TransactionStatus::FailedMintError => {
                            "Mint spent input proofs without confirming payment. Share this Quote ID with the mint operator.".to_string()
                        }
                        TransactionStatus::Pending => {
                            "Melt payment is still pending at the mint.".to_string()
                        }
                    };
                    return Ok(QuoteRestoreOutcome {
                        mint_url: normalized_mint,
                        quote_id,
                        kind: QuoteKind::Melt,
                        state: qstate,
                        status: if final_status == TransactionStatus::Pending {
                            "pending".to_string()
                        } else {
                            "reconciled".to_string()
                        },
                        recovered_sats,
                        tx_id: Some(tx.id.clone()),
                        payment_preimage: details.payment_preimage,
                        message,
                    });
                }
            }

            if qstate == QuoteState::Paid && details.has_change {
                state.ensure_mint(&normalized_mint);
                let recovered_sats = restore_from_mints_adaptive(
                    state,
                    wallet_path,
                    passphrase,
                    vec![normalized_mint.clone()],
                    None,
                )
                .await?;
                persist_wallet(state, wallet_path, passphrase)?;
                let message = if recovered_sats > 0 {
                    format!(
                        "Melt payment confirmed and {} unspent change sats were recovered.",
                        recovered_sats
                    )
                } else {
                    "Melt payment confirmed. No additional unspent change proofs were found."
                        .to_string()
                };
                return Ok(QuoteRestoreOutcome {
                    mint_url: normalized_mint,
                    quote_id,
                    kind: QuoteKind::Melt,
                    state: qstate,
                    status: if recovered_sats > 0 {
                        "restored".to_string()
                    } else {
                        "reconciled".to_string()
                    },
                    recovered_sats,
                    tx_id: local_tx.map(|t| t.id),
                    payment_preimage: details.payment_preimage,
                    message,
                });
            }

            let (status, message) = match qstate {
                QuoteState::Paid => (
                    "reconciled",
                    "Melt quote is confirmed as paid by the mint.".to_string(),
                ),
                QuoteState::Pending => (
                    "pending",
                    "Melt quote is still pending at the mint.".to_string(),
                ),
                QuoteState::Expired => ("expired", "Melt quote has expired.".to_string()),
                QuoteState::Unpaid | QuoteState::Issued => {
                    ("unpaid", "Melt quote is unpaid at the mint.".to_string())
                }
            };

            Ok(QuoteRestoreOutcome {
                mint_url: normalized_mint,
                quote_id,
                kind: QuoteKind::Melt,
                state: qstate,
                status: status.to_string(),
                recovered_sats: 0,
                tx_id: local_tx.map(|t| t.id),
                payment_preimage: details.payment_preimage,
                message,
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex};

    use ecash_core::dhke::point_to_hex;
    use k256::{ProjectivePoint, Scalar};

    fn unique_temp_wallet_path(label: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "bitnotes-quote-recovery-{}-{}.json",
            label,
            uuid::Uuid::new_v4()
        ))
    }

    fn mock_mint_server(
        handler: impl Fn(&str, &str, &str) -> (u16, String) + Send + Sync + 'static,
    ) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let handler = Arc::new(handler);
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let mut stream = stream;
                let h = handler.clone();
                std::thread::spawn(move || {
                    let mut buf = vec![0u8; 65536];
                    let n = stream.read(&mut buf).unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]).to_string();
                    let first_line = req.lines().next().unwrap_or("");
                    let mut parts = first_line.split_whitespace();
                    let method = parts.next().unwrap_or("GET");
                    let path = parts.next().unwrap_or("/");
                    let body = req.split("\r\n\r\n").nth(1).unwrap_or("");
                    let (code, resp_body) = h(method, path, body);
                    let status_text = match code {
                        200 => "OK",
                        400 => "Bad Request",
                        404 => "Not Found",
                        _ => "Error",
                    };
                    let resp = format!(
                        "HTTP/1.1 {} {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        code,
                        status_text,
                        resp_body.len(),
                        resp_body
                    );
                    let _ = stream.write_all(resp.as_bytes());
                });
            }
        });
        format!("http://{}", addr)
    }

    fn test_mint_keys() -> (String, HashMap<u64, Scalar>, serde_json::Value) {
        let ks_id = "009a1f293252f338".to_string();
        let mut scalars = HashMap::new();
        let mut keys_json = serde_json::Map::new();
        for exp in 0..16u32 {
            let amt = 1u64 << exp;
            let k = Scalar::from(amt + 7);
            let pk = ProjectivePoint::GENERATOR * k;
            scalars.insert(amt, k);
            keys_json.insert(amt.to_string(), serde_json::json!(point_to_hex(&pk)));
        }
        let body = serde_json::json!({
            "keysets": [{
                "id": ks_id,
                "unit": "sat",
                "active": true,
                "keys": keys_json
            }]
        });
        (ks_id, scalars, body)
    }

    fn sign_outputs(
        body: &str,
        ks_id: &str,
        scalars: &HashMap<u64, Scalar>,
    ) -> Vec<serde_json::Value> {
        let v: serde_json::Value = serde_json::from_str(body).unwrap();
        v["outputs"]
            .as_array()
            .unwrap()
            .iter()
            .map(|o| {
                let amt = o["amount"].as_u64().unwrap();
                let b_hex = o["B_"].as_str().unwrap();
                let b_pt = point_from_hex(b_hex).unwrap();
                let k = scalars[&amt];
                let c_prime = b_pt * k;
                serde_json::json!({
                    "amount": amt,
                    "id": ks_id,
                    "C_": point_to_hex(&c_prime)
                })
            })
            .collect()
    }

    #[test]
    fn validate_quote_id_rejects_path_traversal_and_whitespace() {
        assert!(validate_quote_id("").is_err());
        assert!(validate_quote_id("   ").is_err());
        assert!(validate_quote_id("../secret").is_err());
        assert!(validate_quote_id("abc/def").is_err());
        assert!(validate_quote_id("abc def").is_err());
        assert_eq!(validate_quote_id("  q_123-abc  ").unwrap(), "q_123-abc");
    }

    #[tokio::test]
    async fn restore_paid_mint_quote_without_local_tx_mints_and_persists() {
        let (ks_id, scalars, keys_body) = test_mint_keys();
        let mint_calls = Arc::new(Mutex::new(0usize));
        let mint_calls_clone = mint_calls.clone();
        let ks_id_clone = ks_id.clone();

        let url = mock_mint_server(move |method, path, body| match (method, path) {
            ("GET", "/v1/keys") => (200, keys_body.to_string()),
            ("GET", "/v1/mint/quote/bolt11/q_paid_1") => (
                200,
                serde_json::json!({
                    "quote": "q_paid_1",
                    "request": "lnbc210n1mockinvoice",
                    "amount": 21,
                    "unit": "sat",
                    "state": "PAID",
                    "expiry": 4_102_444_800u64
                })
                .to_string(),
            ),
            ("POST", "/v1/mint/bolt11") => {
                *mint_calls_clone.lock().unwrap() += 1;
                let sigs = sign_outputs(body, &ks_id_clone, &scalars);
                (200, serde_json::json!({ "signatures": sigs }).to_string())
            }
            _ => (404, serde_json::json!({"detail": "not found"}).to_string()),
        });

        let wallet_path = unique_temp_wallet_path("paid");
        let (_, seed_hex) = crate::generate_mnemonic().unwrap();
        let mut wallet = WalletState::new(seed_hex, None);
        wallet.save_encrypted(&wallet_path, "testpass").unwrap();

        let (norm_mint, _, fetched) = fetch_quote_from_mint(&url, "q_paid_1", QuoteKindHint::Auto)
            .await
            .unwrap();
        let inspection = build_inspection(norm_mint.clone(), &fetched, None);
        assert_eq!(inspection.kind, QuoteKind::Mint);
        assert_eq!(inspection.state, QuoteState::Paid);
        assert_eq!(inspection.amount_sats, 21);
        assert!(inspection.can_claim);

        let outcome = restore_fetched_quote(
            &mut wallet,
            &wallet_path,
            "testpass",
            &norm_mint,
            fetched,
            false,
        )
        .await
        .unwrap();

        assert_eq!(outcome.status, "minted");
        assert_eq!(outcome.recovered_sats, 21);
        assert_eq!(wallet.total_balance(), 21);
        assert_eq!(*mint_calls.lock().unwrap(), 1);
        assert!(wallet.mints.contains(&norm_mint));
        let saved_tx = find_local_tx_by_quote_id(&wallet.transactions, "q_paid_1").unwrap();
        assert_eq!(saved_tx.status, TransactionStatus::Success);

        let reloaded = WalletState::load_encrypted(&wallet_path, "testpass").unwrap();
        assert_eq!(reloaded.total_balance(), 21);
        let _ = std::fs::remove_file(&wallet_path);
    }

    #[tokio::test]
    async fn restore_issued_mint_quote_with_local_outputs_recovers_unspent_only() {
        let (ks_id, scalars, keys_body) = test_mint_keys();
        let ks_id_clone = ks_id.clone();
        let scalars_clone = scalars.clone();

        let url = mock_mint_server(move |method, path, body| match (method, path) {
            ("GET", p) if p == "/v1/keys" || p.starts_with("/v1/keys/") => {
                (200, keys_body.to_string())
            }
            ("GET", "/v1/mint/quote/bolt11/q_issued_1") => (
                200,
                serde_json::json!({
                    "quote": "q_issued_1",
                    "amount": 16,
                    "unit": "sat",
                    "state": "ISSUED"
                })
                .to_string(),
            ),
            ("POST", "/v1/restore") => {
                let v: serde_json::Value = serde_json::from_str(body).unwrap();
                let outputs = v["outputs"].as_array().unwrap().clone();
                let sigs = sign_outputs(body, &ks_id_clone, &scalars_clone);
                (
                    200,
                    serde_json::json!({ "outputs": outputs, "signatures": sigs }).to_string(),
                )
            }
            ("POST", "/v1/checkstate") => {
                let v: serde_json::Value = serde_json::from_str(body).unwrap();
                let states: Vec<_> = v["Ys"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|y| serde_json::json!({ "Y": y, "state": "UNSPENT" }))
                    .collect();
                (200, serde_json::json!({ "states": states }).to_string())
            }
            _ => (404, serde_json::json!({"detail": "not found"}).to_string()),
        });

        let wallet_path = unique_temp_wallet_path("issued");
        let (_, seed_hex) = crate::generate_mnemonic().unwrap();
        let mut wallet = WalletState::new(seed_hex.clone(), None);
        let deriv = TokenDerivation::from_hex(&seed_hex).unwrap();
        let sess = deriv.session_at(0);
        wallet.transactions.push(Transaction {
            id: "q_issued_1".to_string(),
            tx_type: TransactionType::ReceiveLightning(ReceiveLightningTransactionData {
                quote_id: "q_issued_1".to_string(),
                outputs: vec![serde_json::json!({
                    "amount": 16,
                    "id": ks_id,
                    "B_": sess.b_prime_hex()
                })],
                blinding_sessions_hex: vec![sess.to_session_hex()],
                invoice: None,
            }),
            amount: 16,
            fee: 0,
            status: TransactionStatus::Pending,
            timestamp: 1_700_000_000,
            mint_url: url.clone(),
        });
        wallet.save_encrypted(&wallet_path, "testpass").unwrap();

        let (norm_mint, _, fetched) =
            fetch_quote_from_mint(&url, "q_issued_1", QuoteKindHint::Mint)
                .await
                .unwrap();
        let outcome = restore_fetched_quote(
            &mut wallet,
            &wallet_path,
            "testpass",
            &norm_mint,
            fetched,
            false,
        )
        .await
        .unwrap();

        assert_eq!(outcome.status, "restored");
        assert_eq!(outcome.recovered_sats, 16);
        assert_eq!(wallet.total_balance(), 16);
        let _ = std::fs::remove_file(&wallet_path);
    }

    #[tokio::test]
    async fn auto_hint_falls_back_to_melt_quote_and_returns_preimage() {
        let url = mock_mint_server(move |method, path, _body| match (method, path) {
            ("GET", "/v1/mint/quote/bolt11/q_melt_1") => (
                404,
                serde_json::json!({"detail": "quote not found"}).to_string(),
            ),
            ("GET", "/v1/melt/quote/bolt11/q_melt_1") => (
                200,
                serde_json::json!({
                    "quote": "q_melt_1",
                    "amount": 500,
                    "fee_reserve": 5,
                    "unit": "sat",
                    "state": "PAID",
                    "payment_preimage": "deadbeefpreimage"
                })
                .to_string(),
            ),
            _ => (404, serde_json::json!({"detail": "not found"}).to_string()),
        });

        let (norm_mint, _, fetched) = fetch_quote_from_mint(&url, "q_melt_1", QuoteKindHint::Auto)
            .await
            .unwrap();
        let inspection = build_inspection(norm_mint, &fetched, None);
        assert_eq!(inspection.kind, QuoteKind::Melt);
        assert_eq!(inspection.state, QuoteState::Paid);
        assert_eq!(inspection.amount_sats, 500);
        assert_eq!(inspection.fee_reserve_sats, Some(5));
        assert_eq!(
            inspection.payment_preimage.as_deref(),
            Some("deadbeefpreimage")
        );
    }
}
