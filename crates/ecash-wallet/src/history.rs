use std::path::PathBuf;
use anyhow::{anyhow, Context, Result};
use ecash_core::{dhke::{point_from_hex, BlindingSession}, types::{TransactionType, TransactionStatus}};

use crate::*;
use crate::client::MintClient;
use crate::melt::parse_dleq;

// ─── Transaction History API ──────────────────────────────────────────────────

pub async fn retry_mint(state: &mut WalletState, wallet_path: &PathBuf, passphrase: &str, tx_id: &str) -> Result<()> {
    let tx = state.transactions.iter().find(|t| t.id == tx_id)
        .ok_or_else(|| anyhow!("Transaction not found"))?.clone();

    if tx.status != TransactionStatus::Pending {
        return Err(anyhow!("Transaction is not pending"));
    }

    let (quote_id, outputs, blinding_sessions_hex) = match tx.tx_type {
        TransactionType::Mint(data) => (data.quote_id, data.outputs, data.blinding_sessions_hex),
        TransactionType::ReceiveLightning(data) => (data.quote_id, data.outputs, data.blinding_sessions_hex),
        TransactionType::ReceiveOnchain(data) => {
            if let Some(qid) = data.quote_id {
                (qid, data.outputs, data.blinding_sessions_hex)
            } else {
                return Err(anyhow!("Not a mint transaction"));
            }
        }
        _ => return Err(anyhow!("Not a mint transaction")),
    };

    let client = MintClient::new(&tx.mint_url);
    let keyset = client.fetch_keyset().await?;
    
    let sigs = client.mint_tokens(&quote_id, outputs.clone()).await?;

    let mut sessions = Vec::new();
    for (secret_hex, out) in blinding_sessions_hex.iter().zip(outputs.iter()) {
        let amount = out["amount"].as_u64().ok_or_else(|| anyhow!("Missing amount in outputs"))?;
        sessions.push((amount, secret_hex.clone()));
    }

    let mut keyset_cache: std::collections::HashMap<String, crate::client::KeysetInfo> = std::collections::HashMap::new();
    keyset_cache.insert(keyset.id.clone(), keyset.clone());

    let mut new_proofs = Vec::new();
    for sig in sigs.iter() {
        let amount = sig["amount"].as_u64().ok_or_else(|| anyhow!("Missing amount in signature"))?;
        
        let session_idx = sessions.iter().position(|(d, _)| *d == amount)
            .ok_or_else(|| anyhow!("Mint returned signature for unknown amount {}", amount))?;
        let (_, secret_hex) = sessions.remove(session_idx);

        let sig_id = sig["id"].as_str().unwrap_or(&keyset.id).to_string();
        let actual_keyset = if let Some(ks) = keyset_cache.get(&sig_id) {
            ks.clone()
        } else {
            let ks = client.fetch_keyset_by_id(&sig_id).await?;
            keyset_cache.insert(sig_id.clone(), ks.clone());
            ks
        };

        let c_prime_str = sig["C_"].as_str().ok_or_else(|| anyhow!("Missing C_ in signature"))?;
        let c_prime = point_from_hex(c_prime_str).context("Invalid C_")?;
        let mint_pk_str = actual_keyset.keys.get(&amount).ok_or_else(|| anyhow!("Unknown amount {} in keyset", amount))?;
        let mint_pk = point_from_hex(mint_pk_str).context("Invalid mint pk")?;
        let dleq = parse_dleq(sig);
        
        let sess = BlindingSession::new(&secret_hex);
        let mut proof = sess.unblind(&c_prime, &mint_pk, amount, &sig_id, dleq);
        proof.derivation_index = 0; // Salvaged proofs go directly into wallet with index 0
        new_proofs.push(proof);
    }

    state.proofs.entry(tx.mint_url.clone()).or_default().extend(new_proofs);
    
    if let Some(t) = state.transactions.iter_mut().find(|t| t.id == tx_id) {
        t.status = TransactionStatus::Success;
    }
    
    state.normalize_proofs_for_persistence();
    state.save_encrypted(wallet_path, passphrase)?;
    
    Ok(())
}

pub enum TransactionDiff {
    NoChange,
    StatusOnly(TransactionStatus),
    MeltSuccessWithChange(Vec<ecash_core::types::Proof>),
    MeltFailed(Vec<ecash_core::types::Proof>),
    SendFailedRestore(Vec<String>, std::collections::HashSet<String>), // mint_urls, spent_secrets
    ReceiveEcashSuccessRestore(String), // mint_url
    ReceiveEcashRetrySwap(Vec<ecash_core::types::Proof>),
    IssueFailedSweepAndRestore {
        mints: Vec<String>,
        master_seed_hex: String,
        spent_secrets: std::collections::HashSet<String>,
    },
    ReceiveLightningSuccess(Vec<ecash_core::types::Proof>),
    ReceiveLightningRestore(String), // mint_url
    RedeemSuccessRestore(Vec<String>), // mint_urls
    RedeemResumeDirect,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MintQuoteCheck {
    Paid,
    Issued,
    Pending,
    Expired,
}

fn normalize_expiry_secs(raw: u64) -> u64 {
    if raw > 10_000_000_000 {
        raw / 1000
    } else {
        raw
    }
}

fn json_mentions_missing_or_expired_quote(qv: &serde_json::Value) -> bool {
    for key in ["detail", "error", "message"] {
        if let Some(text) = qv.get(key).and_then(|v| v.as_str()) {
            let lower = text.to_lowercase();
            if lower.contains("not found")
                || lower.contains("expired")
                || lower.contains("unknown quote")
                || lower.contains("does not exist")
            {
                return true;
            }
        }
    }
    false
}

async fn check_bolt11_mint_quote_state(
    client: &MintClient,
    quote_id: &str,
    tx_timestamp: u64,
) -> MintQuoteCheck {
    let now_secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let age_secs = now_secs.saturating_sub(tx_timestamp);

    let qv_res = client
        .http
        .get(format!("{}/v1/mint/quote/bolt11/{}", client.url, quote_id))
        .send()
        .await;
    match qv_res {
        Ok(resp) => {
            let status = resp.status();
            if status == reqwest::StatusCode::TOO_MANY_REQUESTS || status.is_server_error() {
                return MintQuoteCheck::Pending;
            }
            if status == reqwest::StatusCode::NOT_FOUND {
                // The mint purged this quote because it expired.
                return if age_secs > 120 {
                    MintQuoteCheck::Expired
                } else {
                    MintQuoteCheck::Pending
                };
            }
            if let Ok(qv) = resp.json::<serde_json::Value>().await {
                let state_str = qv["state"].as_str().unwrap_or("").to_uppercase();
                if state_str == "ISSUED" {
                    return MintQuoteCheck::Issued;
                }
                if state_str == "PAID" || qv["paid"].as_bool() == Some(true) {
                    return MintQuoteCheck::Paid;
                }
                if state_str == "EXPIRED" {
                    return MintQuoteCheck::Expired;
                }
                if status.is_client_error() {
                    return if json_mentions_missing_or_expired_quote(&qv) && age_secs > 120 {
                        MintQuoteCheck::Expired
                    } else if age_secs > 3600 {
                        MintQuoteCheck::Expired
                    } else {
                        MintQuoteCheck::Pending
                    };
                }
                let expiry_secs = qv
                    .get("expiry")
                    .and_then(|v| {
                        v.as_u64()
                            .or_else(|| v.as_str().and_then(|s| s.parse().ok()))
                    })
                    .map(normalize_expiry_secs)
                    .unwrap_or(0);
                if expiry_secs > 0 && now_secs > expiry_secs {
                    return MintQuoteCheck::Expired;
                }
                if expiry_secs == 0 && age_secs > 3600 {
                    return MintQuoteCheck::Expired;
                }
                return MintQuoteCheck::Pending;
            }
            if age_secs > 3600 {
                MintQuoteCheck::Expired
            } else {
                MintQuoteCheck::Pending
            }
        }
        Err(e) => {
            tracing::warn!("Failed to query mint quote {}: {}", quote_id, e);
            // Never mark a quote expired solely because the device is offline.
            MintQuoteCheck::Pending
        }
    }
}

pub async fn check_bolt11_mint_quote(
    client: &MintClient,
    quote_id: &str,
    tx_timestamp: u64,
) -> (bool, bool) {
    match check_bolt11_mint_quote_state(client, quote_id, tx_timestamp).await {
        MintQuoteCheck::Paid | MintQuoteCheck::Issued => (true, false),
        MintQuoteCheck::Expired => (false, true),
        MintQuoteCheck::Pending => (false, false),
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
    keyset_cache: &mut std::collections::HashMap<String, std::collections::HashMap<u64, String>>,
) -> Result<std::collections::HashMap<u64, String>> {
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

async fn unblind_quote_signatures(
    client: &MintClient,
    outputs: &[serde_json::Value],
    blinding_sessions_hex: &[String],
    sigs: &[serde_json::Value],
    restored_outputs: Option<&[serde_json::Value]>,
    trusted_keys: Option<&std::collections::HashMap<String, std::collections::HashMap<u64, String>>>,
) -> Result<Vec<ecash_core::types::Proof>> {
    if sigs.is_empty() {
        return Err(anyhow!("Mint returned no signatures"));
    }

    let mut keyset_cache: std::collections::HashMap<String, std::collections::HashMap<u64, String>> =
        trusted_keys.cloned().unwrap_or_default();

    let mut sessions: Vec<(u64, Option<String>, String)> = Vec::new();
    for (out_idx, out_val) in outputs.iter().enumerate() {
        if let (Some(amt), Some(sess_hex)) = (
            out_val["amount"].as_u64(),
            blinding_sessions_hex.get(out_idx),
        ) {
            let b_hex = out_val["B_"].as_str().map(str::to_string);
            sessions.push((amt, b_hex, sess_hex.clone()));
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
                .position(|(d, b, _)| (*d == amt || *d == 0) && b.as_deref() == Some(b_hex))
        });

        if let (Some(idx), Some(ref dleq_val)) = (matched_idx, &dleq) {
            let cand = BlindingSession::new(&sessions[idx].2);
            if !ecash_core::dhke::verify_dleq(&mint_pk, &c_prime, &cand.b_prime, dleq_val) {
                matched_idx = None;
            }
        }

        if matched_idx.is_none() {
            if let Some(ref dleq_val) = dleq {
                matched_idx = sessions.iter().position(|(d, _, sess_hex)| {
                    if *d != amt && *d != 0 {
                        return false;
                    }
                    let cand = BlindingSession::new(sess_hex);
                    ecash_core::dhke::verify_dleq(&mint_pk, &c_prime, &cand.b_prime, dleq_val)
                });
            }
        }

        if matched_idx.is_none() {
            matched_idx = sessions
                .iter()
                .position(|(d, _, _)| *d == amt)
                .or_else(|| sessions.iter().position(|(d, _, _)| *d == 0));
        }

        let idx = matched_idx
            .ok_or_else(|| anyhow!("No matching blinding session for amount {}", amt))?;
        let (_, _, sess_hex) = sessions.remove(idx);

        let sess = BlindingSession::new(&sess_hex);
        let mut proof = sess.unblind(&c_prime, &mint_pk, amt, sig_id, dleq);
        proof.derivation_index = 0;
        new_proofs.push(proof);
    }

    if new_proofs.len() != sigs.len() {
        return Err(anyhow!(
            "Unblinded {} of {} mint signatures",
            new_proofs.len(),
            sigs.len()
        ));
    }
    Ok(new_proofs)
}

async fn mint_or_restore_quote_outputs(
    client: &MintClient,
    mint_url: &str,
    quote_id: &str,
    tx_timestamp: u64,
    outputs: &[serde_json::Value],
    blinding_sessions_hex: &[String],
    trusted_keys: Option<&std::collections::HashMap<String, std::collections::HashMap<u64, String>>>,
) -> Result<TransactionDiff> {
    let quote_state = check_bolt11_mint_quote_state(client, quote_id, tx_timestamp).await;
    let is_issued = quote_state == MintQuoteCheck::Issued;
    let paid = matches!(quote_state, MintQuoteCheck::Paid | MintQuoteCheck::Issued);
    let expired = quote_state == MintQuoteCheck::Expired;

    if paid {
        if outputs.is_empty() {
            return Ok(TransactionDiff::ReceiveLightningRestore(mint_url.to_string()));
        }

        match client.mint_tokens(quote_id, outputs.to_vec()).await {
            Ok(sigs) => {
                let new_proofs = unblind_quote_signatures(
                    client,
                    outputs,
                    blinding_sessions_hex,
                    &sigs,
                    None,
                    trusted_keys,
                )
                .await?;
                return Ok(TransactionDiff::ReceiveLightningSuccess(new_proofs));
            }
            Err(e) => {
                let err_str = e.to_string();
                let err_lower = err_str.to_lowercase();
                if is_issued || is_already_minted_error(&err_lower) {
                    let (out_arr, sig_arr) = client
                        .restore_tokens(outputs.to_vec())
                        .await
                        .with_context(|| {
                            format!("Mint quote {} already issued, restore failed", quote_id)
                        })?;
                    if !sig_arr.is_empty() {
                        let new_proofs = unblind_quote_signatures(
                            client,
                            outputs,
                            blinding_sessions_hex,
                            &sig_arr,
                            Some(&out_arr),
                            trusted_keys,
                        )
                        .await?;
                        return Ok(TransactionDiff::ReceiveLightningSuccess(new_proofs));
                    }
                    return Ok(TransactionDiff::ReceiveLightningRestore(mint_url.to_string()));
                }
                return Err(anyhow!("Mint tokens failed: {}", err_str));
            }
        }
    }

    if expired {
        return Ok(TransactionDiff::StatusOnly(TransactionStatus::Failed));
    }

    Ok(TransactionDiff::NoChange)
}

pub async fn check_transaction_network(
    tx: &ecash_core::types::Transaction,
    trusted_keys: Option<&std::collections::HashMap<String, std::collections::HashMap<u64, String>>>
) -> Result<TransactionDiff> {
    if tx.status != TransactionStatus::Pending {
        return Ok(TransactionDiff::NoChange);
    }

    let client = MintClient::new(&tx.mint_url);

    match &tx.tx_type {
        TransactionType::Melt(melt_data) => {
            // 1. Query the authoritative melt quote first so a PAID invoice is always
            // recognized immediately even if proof states lag or proofs are empty.
            let mut quote_state = String::new();
            let mut quote_not_found = false;

            if !melt_data.quote_id.is_empty() {
                if let Ok(resp) = client
                    .http
                    .get(format!("{}/v1/melt/quote/bolt11/{}", client.url, melt_data.quote_id))
                    .send()
                    .await
                {
                    let http_status = resp.status();
                    if http_status == reqwest::StatusCode::NOT_FOUND {
                        quote_not_found = true;
                    } else if http_status.is_success() {
                        if let Ok(qv) = resp.json::<serde_json::Value>().await {
                            let state_str = qv["state"].as_str().unwrap_or("").to_uppercase();
                            let has_preimage = qv["payment_preimage"]
                                .as_str()
                                .is_some_and(|s| !s.is_empty());
                            let actually_paid = state_str == "PAID"
                                || qv["paid"].as_bool() == Some(true)
                                || has_preimage;

                            if actually_paid {
                                if !melt_data.change_outputs.is_empty()
                                    && !melt_data.change_blinding_sessions_hex.is_empty()
                                {
                                    let direct_change = qv
                                        .get("change")
                                        .and_then(|v| v.as_array())
                                        .filter(|arr| !arr.is_empty());
                                    let recovered = if let Some(sigs) = direct_change {
                                        unblind_quote_signatures(
                                            &client,
                                            &melt_data.change_outputs,
                                            &melt_data.change_blinding_sessions_hex,
                                            sigs,
                                            None,
                                            trusted_keys,
                                        )
                                        .await
                                        .ok()
                                    } else if let Ok((restored_outs, restored_sigs)) =
                                        client.restore_tokens(melt_data.change_outputs.clone()).await
                                    {
                                        if !restored_sigs.is_empty() {
                                            unblind_quote_signatures(
                                                &client,
                                                &melt_data.change_outputs,
                                                &melt_data.change_blinding_sessions_hex,
                                                &restored_sigs,
                                                Some(&restored_outs),
                                                trusted_keys,
                                            )
                                            .await
                                            .ok()
                                        } else {
                                            None
                                        }
                                    } else {
                                        None
                                    };
                                    if let Some(change_proofs) = recovered.filter(|p| !p.is_empty()) {
                                        return Ok(TransactionDiff::MeltSuccessWithChange(change_proofs));
                                    }
                                }
                                return Ok(TransactionDiff::StatusOnly(TransactionStatus::Success));
                            }
                            quote_state = state_str;
                        }
                    }
                }
            }

            // 2. Quote is not yet confirmed PAID; inspect input proof states at the mint.
            let ys: Vec<String> = melt_data
                .proofs
                .iter()
                .map(|p| ecash_core::dhke::point_to_hex(&ecash_core::dhke::hash_to_curve(p.secret.as_bytes())))
                .collect();

            if ys.is_empty() {
                return Ok(TransactionDiff::NoChange);
            }

            let states = client.check_state(&ys).await?;
            let any_pending = ys.iter().any(|y| {
                states
                    .get(y)
                    .is_some_and(|s| s.eq_ignore_ascii_case("PENDING"))
            });
            let any_spent = ys.iter().any(|y| {
                states
                    .get(y)
                    .is_some_and(|s| s.eq_ignore_ascii_case("SPENT"))
            });
            let all_spent = ys.iter().all(|y| {
                states
                    .get(y)
                    .is_some_and(|s| s.eq_ignore_ascii_case("SPENT"))
            });
            let all_unspent = ys.iter().all(|y| {
                states
                    .get(y)
                    .is_some_and(|s| s.eq_ignore_ascii_case("UNSPENT"))
            });

            if all_unspent && quote_state != "PENDING" {
                Ok(TransactionDiff::MeltFailed(melt_data.proofs.clone()))
            } else if any_pending || quote_state == "PENDING" {
                Ok(TransactionDiff::NoChange)
            } else if all_spent && quote_not_found {
                // Mint purged the completed melt quote after settling the invoice.
                Ok(TransactionDiff::StatusOnly(TransactionStatus::Success))
            } else if any_spent && (quote_state == "UNPAID" || quote_state == "FAILED") {
                Ok(TransactionDiff::StatusOnly(TransactionStatus::FailedMintError))
            } else {
                Ok(TransactionDiff::NoChange)
            }
        },
        TransactionType::Send(send_data) => {
            let mut ys = Vec::new();
            for p in &send_data.proofs {
                let y = ecash_core::dhke::point_to_hex(&ecash_core::dhke::hash_to_curve(p.secret.as_bytes()));
                ys.push(y);
            }
            if ys.is_empty() {
                return Ok(TransactionDiff::NoChange);
            }
            let states = client.check_state(&ys).await?;
            let all_spent = ys
                .iter()
                .all(|y| states.get(y).map(String::as_str) == Some("SPENT"));
            let all_unspent = ys
                .iter()
                .all(|y| states.get(y).map(String::as_str) == Some("UNSPENT"));

            if send_data.token_string.is_empty() {
                // Pending send crashed before an outgoing token was encoded.
                // Never mark an empty-token send as Success.
                if all_unspent {
                    Ok(TransactionDiff::StatusOnly(TransactionStatus::Failed))
                } else if all_spent {
                    let spent_secrets = send_data
                        .proofs
                        .iter()
                        .map(|p| p.secret.clone())
                        .collect();
                    Ok(TransactionDiff::SendFailedRestore(
                        vec![tx.mint_url.clone()],
                        spent_secrets,
                    ))
                } else {
                    Ok(TransactionDiff::NoChange)
                }
            } else if all_spent {
                // The recipient has redeemed all proofs: transaction is completed successfully!
                Ok(TransactionDiff::StatusOnly(TransactionStatus::Success))
            } else {
                // Proofs are still unspent or pending: keep as Pending
                Ok(TransactionDiff::NoChange)
            }
        },
        TransactionType::ReceiveEcash(recv_data) => {
            if recv_data.claim_deferred { return Ok(TransactionDiff::NoChange); }
            let (mint_url, input_proofs, _) = crate::token::decode_token_string(&recv_data.token_string)
                .map_err(|e| anyhow!("Failed to decode token: {}", e))?;
            if input_proofs.is_empty() {
                return Ok(TransactionDiff::StatusOnly(TransactionStatus::Failed));
            }

            let mut ys = Vec::new();
            for p in &input_proofs {
                let y = ecash_core::dhke::point_to_hex(&ecash_core::dhke::hash_to_curve(p.secret.as_bytes()));
                ys.push(y);
            }

            let states = client.check_state(&ys).await?;
            let any_pending = ys
                .iter()
                .any(|y| states.get(y).map(String::as_str) == Some("PENDING"));
            if any_pending {
                return Ok(TransactionDiff::NoChange);
            }
            let all_spent = ys
                .iter()
                .all(|y| states.get(y).map(String::as_str) == Some("SPENT"));
            let any_unspent = ys
                .iter()
                .any(|y| states.get(y).map(String::as_str) == Some("UNSPENT"));

            if all_spent {
                Ok(TransactionDiff::ReceiveEcashSuccessRestore(mint_url))
            } else if any_unspent {
                Ok(TransactionDiff::ReceiveEcashRetrySwap(input_proofs))
            } else {
                Ok(TransactionDiff::NoChange)
            }
        },
        TransactionType::Issue(_) => {
            return Err(anyhow!("Network check for Issue not supported lock-free yet"));
        },
        TransactionType::ReceiveLightning(recv_data) => {
            mint_or_restore_quote_outputs(
                &client,
                &tx.mint_url,
                &recv_data.quote_id,
                tx.timestamp,
                &recv_data.outputs,
                &recv_data.blinding_sessions_hex,
                trusted_keys,
            )
            .await
        },
        TransactionType::SendOnchain(_) => {
            Ok(TransactionDiff::NoChange)
        },
        TransactionType::ReceiveOnchain(recv_data) => {
            if let Some(quote_id) = &recv_data.quote_id {
                return mint_or_restore_quote_outputs(
                    &client,
                    &tx.mint_url,
                    quote_id,
                    tx.timestamp,
                    &recv_data.outputs,
                    &recv_data.blinding_sessions_hex,
                    trusted_keys,
                )
                .await;
            }
            Ok(TransactionDiff::NoChange)
        },
        TransactionType::Redeem(redeem_data) => {
            if redeem_data.claim_deferred {
                return Ok(TransactionDiff::NoChange);
            }
            let is_direct = redeem_data.external_invoice.is_empty()
                || redeem_data.external_invoice == "Direct Wallet Redeem";
            if is_direct {
                let has_unclaimed_mints = redeem_data
                    .public_data
                    .entries
                    .iter()
                    .any(|e| !e.proofs.is_empty() && !redeem_data.claimed_mints.contains(&e.mint));
                if has_unclaimed_mints {
                    return Ok(TransactionDiff::RedeemResumeDirect);
                }
            }
            let mut mint_urls: Vec<String> = redeem_data
                .public_data
                .entries
                .iter()
                .map(|e| e.mint.clone())
                .collect();
            mint_urls.sort();
            mint_urls.dedup();

            match ecash_verifier::OfflineVerifier::check_spend_state(&redeem_data.public_data).await {
                Ok(ecash_verifier::SpentStatus::Spent) => {
                    let is_direct = redeem_data.external_invoice.is_empty() 
                        || redeem_data.external_invoice == "Direct Wallet Redeem";
                    if is_direct {
                        Ok(TransactionDiff::RedeemSuccessRestore(mint_urls))
                    } else {
                        Ok(TransactionDiff::StatusOnly(TransactionStatus::Success))
                    }
                }
                Ok(ecash_verifier::SpentStatus::PartiallySpent) => {
                    let is_direct = redeem_data.external_invoice.is_empty() 
                        || redeem_data.external_invoice == "Direct Wallet Redeem";
                    if is_direct {
                        Ok(TransactionDiff::RedeemSuccessRestore(mint_urls))
                    } else {
                        Ok(TransactionDiff::StatusOnly(TransactionStatus::Success))
                    }
                }
                Ok(ecash_verifier::SpentStatus::Unspent) => {
                    Ok(TransactionDiff::StatusOnly(TransactionStatus::Failed))
                }
                Err(e) => {
                    tracing::warn!("Could not check spend state of redeemed note: {}", e);
                    Ok(TransactionDiff::NoChange)
                }
            }
        },
        TransactionType::Mint(mint_data) => {
            let (paid, expired) = check_bolt11_mint_quote(&client, &mint_data.quote_id, tx.timestamp).await;
            if paid {
                return Ok(TransactionDiff::StatusOnly(TransactionStatus::Success));
            }
            if expired {
                return Ok(TransactionDiff::StatusOnly(TransactionStatus::Failed));
            }
            Ok(TransactionDiff::NoChange)
        },
    }
}

pub async fn apply_transaction_diff(
    state: &mut WalletState, 
    wallet_path: &PathBuf, 
    passphrase: &str, 
    tx_id: &str, 
    diff: TransactionDiff
) -> Result<TransactionStatus> {
    let (tx_mint, tx_amount) = {
        let t = state.transactions.iter().find(|t| t.id == tx_id).ok_or_else(|| anyhow!("Transaction not found"))?;
        // Another checker may have settled this receipt while network I/O was in flight.
        // Terminal receipts are authoritative; never regress or credit their proofs twice.
        if t.status != TransactionStatus::Pending {
            return Ok(t.status.clone());
        }
        (t.mint_url.clone(), t.amount)
    };

    let new_status = match diff {
        TransactionDiff::NoChange => {
            return Ok(TransactionStatus::Pending);
        },
        TransactionDiff::StatusOnly(s) => {
            if let Some(t) = state.transactions.iter_mut().find(|t| t.id == tx_id) {
                t.status = s.clone();
            }
            s
        },
        TransactionDiff::MeltSuccessWithChange(proofs) => {
            let change_total: u64 = proofs.iter().map(|p| p.amount).sum();
            state.proofs.entry(tx_mint.clone()).or_default().extend(proofs);
            if let Some(t) = state.transactions.iter_mut().find(|t| t.id == tx_id) {
                t.fee = t.fee.saturating_sub(change_total);
                t.status = TransactionStatus::Success;
            }
            TransactionStatus::Success
        },
        TransactionDiff::MeltFailed(proofs) => {
            state.proofs.entry(tx_mint.clone()).or_default().extend(proofs);
            if let Some(t) = state.transactions.iter_mut().find(|t| t.id == tx_id) {
                t.status = TransactionStatus::Failed;
            }
            TransactionStatus::Failed
        },
        TransactionDiff::SendFailedRestore(mints, spent_secrets) => {
            if let Some(mint_proofs) = state.proofs.get_mut(&tx_mint) {
                mint_proofs.retain(|p| !spent_secrets.contains(&p.secret));
            }
            let start_idx = state.derivation_index.saturating_sub(30);
            let end_idx = state.derivation_index + 10;
            let _ = crate::restore::restore_from_mints_range(state, wallet_path, passphrase, mints, start_idx, end_idx, None).await;
            if let Some(t) = state.transactions.iter_mut().find(|t| t.id == tx_id) {
                t.status = TransactionStatus::Failed;
            }
            TransactionStatus::Failed
        },
        TransactionDiff::ReceiveEcashRetrySwap(input_proofs) => {
            let desired_amounts = ecash_core::types::split_into_powers_of_2(tx_amount);
            let swap_res = crate::swap::swap_proofs(
                state,
                wallet_path,
                passphrase,
                &tx_mint,
                input_proofs,
                desired_amounts,
                vec![],
                None,
            ).await;

            match swap_res {
                Ok(new_proofs) => {
                    let rec_amt: u64 = new_proofs.iter().map(|p| p.amount).sum();
                    state.proofs.entry(tx_mint.clone()).or_default().extend(new_proofs);
                    if !state.mints.contains(&tx_mint) {
                        state.mints.push(tx_mint.clone());
                    }
                    if let Some(t) = state.transactions.iter_mut().find(|t| t.id == tx_id) {
                        t.amount = rec_amt;
                        t.status = TransactionStatus::Success;
                    }
                    TransactionStatus::Success
                }
                Err(e) => {
                    tracing::error!("[check_status] ReceiveEcash retry swap failed: {}", e);
                    let err_str = e.to_string().to_lowercase();
                    if err_str.contains("already spent") || err_str.contains("token already spent") {
                        let start_idx = state.derivation_index.saturating_sub(30);
                        let end_idx = state.derivation_index + 10;
                        let total_restored = crate::restore::restore_from_mints_range(state, wallet_path, passphrase, vec![tx_mint.clone()], start_idx, end_idx, None).await?;
                        if total_restored > 0 {
                            if let Some(t) = state.transactions.iter_mut().find(|t| t.id == tx_id) {
                                t.status = TransactionStatus::Success;
                            }
                            TransactionStatus::Success
                        } else {
                            if let Some(t) = state.transactions.iter_mut().find(|t| t.id == tx_id) {
                                t.status = TransactionStatus::Failed;
                            }
                            TransactionStatus::Failed
                        }
                    } else {
                        // Keep pending so user can retry again
                        TransactionStatus::Pending
                    }
                }
            }
        },
        TransactionDiff::ReceiveEcashSuccessRestore(mint_url) => {
            let start_idx = state.derivation_index.saturating_sub(30);
            let end_idx = state.derivation_index + 10;
            let total_restored = crate::restore::restore_from_mints_range(state, wallet_path, passphrase, vec![mint_url], start_idx, end_idx, None).await?;
            if total_restored > 0 {
                if let Some(t) = state.transactions.iter_mut().find(|t| t.id == tx_id) {
                    t.status = TransactionStatus::Success;
                }
                TransactionStatus::Success
            } else {
                if let Some(t) = state.transactions.iter_mut().find(|t| t.id == tx_id) {
                    t.status = TransactionStatus::Failed;
                }
                TransactionStatus::Failed
            }
        },
        TransactionDiff::ReceiveLightningSuccess(new_proofs) => {
            if new_proofs.is_empty() {
                return Err(anyhow!("Refusing to mark ReceiveLightning Success with 0 proofs"));
            }
            state.proofs.entry(tx_mint.clone()).or_default().extend(new_proofs);
            if let Some(t) = state.transactions.iter_mut().find(|t| t.id == tx_id) {
                t.status = TransactionStatus::Success;
            }
            TransactionStatus::Success
        },
        TransactionDiff::ReceiveLightningRestore(mint_url) => {
            let start_idx = state.derivation_index.saturating_sub(30);
            let end_idx = state.derivation_index + 10;
            let total_restored = crate::restore::restore_from_mints_range(state, wallet_path, passphrase, vec![mint_url], start_idx, end_idx, None).await?;
            if total_restored > 0 {
                if let Some(t) = state.transactions.iter_mut().find(|t| t.id == tx_id) {
                    t.status = TransactionStatus::Success;
                }
                TransactionStatus::Success
            } else {
                TransactionStatus::Pending
            }
        },
        TransactionDiff::IssueFailedSweepAndRestore { .. } => {
            // Not implemented in diff path
            TransactionStatus::Failed
        },
        TransactionDiff::RedeemSuccessRestore(mints) => {
            let start_idx = state.derivation_index.saturating_sub(30);
            let end_idx = state.derivation_index + 10;
            let _ = crate::restore::restore_from_mints_range(state, wallet_path, passphrase, mints, start_idx, end_idx, None).await;
            if let Some(t) = state.transactions.iter_mut().find(|t| t.id == tx_id) {
                t.status = TransactionStatus::Success;
            }
            TransactionStatus::Success
        }
        TransactionDiff::RedeemResumeDirect => {
            match crate::direct::claim_saved_note(state, wallet_path, passphrase, tx_id).await {
                Ok(outcome) => {
                    if outcome.status == "complete" {
                        return Ok(TransactionStatus::Success);
                    }
                    return Ok(TransactionStatus::Pending);
                }
                Err(_) => {
                    let current_status = state
                        .transactions
                        .iter()
                        .find(|t| t.id == tx_id)
                        .map(|t| t.status.clone())
                        .unwrap_or(TransactionStatus::Pending);
                    return Ok(current_status);
                }
            }
        }
    };

    state.normalize_proofs_for_persistence();
    state.save_encrypted(wallet_path, passphrase)?;
    Ok(new_status)
}

pub async fn check_transaction_status_legacy(state: &mut WalletState, wallet_path: &PathBuf, passphrase: &str, tx_id: &str) -> Result<TransactionStatus> {
    // This is kept for Issue transactions which need full state access during network I/O
    let tx = state.transactions.iter().find(|t| t.id == tx_id)
        .ok_or_else(|| anyhow!("Transaction not found"))?.clone();

    if tx.status != TransactionStatus::Pending {
        return Ok(tx.status);
    }

    if let TransactionType::Issue(issue_data) = &tx.tx_type {
        let mut any_spent = false;
        let mut spent_secrets = std::collections::HashSet::new();
        
        for (mint_url, amt) in &issue_data.allocations {
            if let Some(proofs) = state.proofs.get(mint_url) {
                let mut sorted = proofs.clone();
                sorted.sort_by_key(|p| p.amount);
                let mut selected = Vec::new();
                let mut sum = 0;
                for p in sorted {
                    if sum >= *amt { break; }
                    sum += p.amount;
                    selected.push(p);
                }
                
                let mut ys = Vec::new();
                for p in &selected {
                    ys.push(ecash_core::dhke::point_to_hex(&ecash_core::dhke::hash_to_curve(p.secret.as_bytes())));
                }
                
                let mc = MintClient::new(mint_url);
                let states = mc.check_state(&ys).await.unwrap_or_default();
                if states.values().any(|s| s == "SPENT" || s == "PENDING") {
                    any_spent = true;
                    for p in selected { spent_secrets.insert(p.secret.clone()); }
                }
            }
        }

        if any_spent {
            for (_, proofs) in state.proofs.iter_mut() {
                proofs.retain(|p| !spent_secrets.contains(&p.secret));
            }
        }

        // Always attempt wallet-change and in-memory note-seed restore for pending direct issues
        // (even if Mint #1's inputs were already removed before a crash on Mint #2 or block height).
        let mints: Vec<String> = issue_data.allocations.iter().map(|a| a.0.clone()).collect();
        let start_idx = state.derivation_index.saturating_sub(30);
        let end_idx = state.derivation_index + 10;
        let _ = crate::restore::restore_from_mints_range(
            state,
            wallet_path,
            passphrase,
            mints.clone(),
            start_idx,
            end_idx,
            None,
        )
        .await;

        if !issue_data.master_seed_hex.is_empty() {
            let can_spend_recovered_note = crate::p2pk::ensure_lock_spendable(
                issue_data.p2pk_lock.as_ref(),
                state.get_nostr_privkey(),
                crate::p2pk::current_unix_secs(),
            )
            .is_ok();
            // Never pass wallet_path with a mutated seed_hex — restore strictly in memory!
            // Only credit P2PK-locked note proofs back to spendable balance if this wallet can spend them.
            if let Ok(note_proofs_by_mint) = crate::restore::restore_proofs_for_seed_in_memory_with_lock(
                &issue_data.master_seed_hex,
                mints,
                0,
                100,
                issue_data.p2pk_lock.as_ref(),
            )
            .await
            {
                for (mint, proofs) in note_proofs_by_mint {
                    let spendable: Vec<_> = proofs
                        .into_iter()
                        .filter(|p| !crate::p2pk::is_p2pk_secret(&p.secret) || can_spend_recovered_note)
                        .collect();
                    if !spendable.is_empty() {
                        state.proofs.entry(mint).or_default().extend(spendable);
                    }
                }
            }
        }

        let new_status = TransactionStatus::Failed;
        if let Some(t) = state.transactions.iter_mut().find(|t| t.id == tx_id) {
            t.status = new_status.clone();
        }
        state.normalize_proofs_for_persistence();
        state.save_encrypted(wallet_path, passphrase)?;
        return Ok(new_status);
    }

    let trusted_keys = state.trusted_keys.get(&tx.mint_url).cloned();
    let diff = check_transaction_network(&tx, trusted_keys.as_ref()).await?;
    apply_transaction_diff(state, wallet_path, passphrase, tx_id, diff).await
}

pub use check_transaction_status_legacy as check_transaction_status;

#[cfg(test)]
mod receipt_tests {
    use super::*;
    use ecash_core::types::{ReceiveLightningTransactionData, Transaction};

    fn wallet(status: TransactionStatus) -> WalletState {
        let mut state = WalletState::new("00".into(), None);
        state.transactions.push(Transaction {
            id: "return-quote".into(),
            tx_type: TransactionType::ReceiveLightning(ReceiveLightningTransactionData {
                quote_id: "return-quote".into(), outputs: vec![], blinding_sessions_hex: vec![], invoice: None,
            }),
            amount: 980, fee: 0, status, timestamp: 0, mint_url: "https://mint.invalid".into(),
        });
        state
    }

    #[tokio::test]
    async fn unchanged_receipts_keep_their_actual_status() {
        for status in [TransactionStatus::Success, TransactionStatus::Failed, TransactionStatus::Pending] {
            let mut state = wallet(status.clone());
            // Pending needs a real mint; exercise its no-change result directly.
            let diff = if status == TransactionStatus::Pending { TransactionDiff::NoChange } else {
                check_transaction_network(&state.transactions[0], None).await.unwrap()
            };
            let actual = apply_transaction_diff(&mut state, &PathBuf::new(), "unused", "return-quote", diff).await.unwrap();
            assert_eq!(actual, status);
        }
    }

    #[tokio::test]
    async fn late_network_result_cannot_regress_a_completed_receipt() {
        let mut state = wallet(TransactionStatus::Success);
        let result = apply_transaction_diff(&mut state, &PathBuf::new(), "unused", "return-quote",
            TransactionDiff::StatusOnly(TransactionStatus::Failed)).await.unwrap();
        assert_eq!(result, TransactionStatus::Success);
        assert_eq!(state.transactions[0].status, TransactionStatus::Success);
    }
}

