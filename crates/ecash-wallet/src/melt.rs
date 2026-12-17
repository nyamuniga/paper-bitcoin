use std::{collections::HashMap, path::PathBuf};
use anyhow::{anyhow, Context, Result};
use ecash_core::types::*;
use ecash_core::dhke::*;
use ecash_core::derivation::*;
use crate::*;
use crate::client::{MintClient, KeysetInfo};

// ─── NUT-08 Change Output Generation ────────────────────────────────────────────

/// Generate spec-compliant NUT-08 blank output denominations (`amount: 0`) to receive change.
/// Emits `ceil(log2(max_change)) + 1` blank outputs (at least 1 when `max_change > 0`) so any
/// change value in `0..=max_change` — including `max_change - 1` for powers of two — can be returned.
pub fn generate_change_denoms(max_change: u64) -> Vec<u64> {
    if max_change == 0 {
        Vec::new()
    } else {
        let count = ((max_change as f64).log2().ceil() as usize).saturating_add(1).max(1);
        vec![0u64; count]
    }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

pub fn parse_dleq(sig: &serde_json::Value) -> Option<ecash_core::types::Dleq> {
    if let Some(d) = sig.get("dleq") {
        if let (Some(e), Some(s)) = (d.get("e").and_then(|v| v.as_str()), d.get("s").and_then(|v| v.as_str())) {
            return Some(ecash_core::types::Dleq { e: e.to_string(), s: s.to_string() });
        }
    }
    None
}

pub(crate) fn serial_from_hash(hash: &str) -> String {
    let chars: Vec<char> = hash.to_uppercase().chars().take(12).collect();
    format!("{}-{}-{}", chars[..4].iter().collect::<String>(), chars[4..8].iter().collect::<String>(), chars[8..12].iter().collect::<String>())
}

pub(crate) fn match_and_remove_session(
    sessions: &mut Vec<(u64, BlindingSession, u64)>,
    amount: u64,
    mint_pk: &k256::ProjectivePoint,
    c_prime: &k256::ProjectivePoint,
    dleq: Option<&ecash_core::types::Dleq>,
) -> Result<(u64, BlindingSession, u64)> {
    if sessions.is_empty() {
        return Err(anyhow!("No sessions left to match"));
    }
    
    if let Some(d) = dleq {
        if let Some(idx) = sessions.iter().position(|(_, sess, _)| verify_dleq(mint_pk, c_prime, &sess.b_prime, d)) {
            return Ok(sessions.remove(idx));
        }
        tracing::warn!("DLEQ provided but did not match any session for amount {}. Falling back.", amount);
    }
    
    if let Some(idx) = sessions.iter().position(|(d, _, _)| *d == amount) {
        return Ok(sessions.remove(idx));
    }
    
    Ok(sessions.remove(0))
}

/// Verify a proof offline using the mint's public key and the DLEQ proof.
/// Returns `true` if the proof is cryptographically valid.
fn verify_proof_offline(proof: &Proof, mint_pubkeys: &HashMap<u64, String>) -> bool {
    if let (Some(c_prime), Some(b_prime), Some(dleq)) = (&proof.c_prime, &proof.b_prime, &proof.dleq) {
        let c_p = match point_from_hex(c_prime) {
            Ok(p) => p,
            Err(_) => return false,
        };
        let b_p = match point_from_hex(b_prime) {
            Ok(p) => p,
            Err(_) => return false,
        };
        let pk_hex = match mint_pubkeys.get(&proof.amount) {
            Some(h) => h,
            None => return false,
        };
        let mint_pk = match point_from_hex(pk_hex) {
            Ok(p) => p,
            Err(_) => return false,
        };
        verify_dleq(&mint_pk, &c_p, &b_p, dleq)
    } else {
        false
    }
}

pub async fn reconstruct_token(public_data: &ecash_core::types::PublicNoteData, master_seed_hex: &str) -> Result<CashuToken> {
    let mut entries = Vec::new();
    let note_deriv = TokenDerivation::from_hex(master_seed_hex)?;
    let validated_lock = match &public_data.p2pk_lock {
        Some(lock) => Some(lock.clone().validated().map_err(|e| anyhow!("{}", e))?),
        None => None,
    };

    for public_entry in &public_data.entries {
        let client = MintClient::new(&public_entry.mint);
        let mut keyset_cache = HashMap::new();

        let mut proofs = Vec::new();
        for p in &public_entry.proofs {
            if !keyset_cache.contains_key(&p.id) {
                let ks = client.fetch_keyset_by_id(&p.id).await?;
                keyset_cache.insert(p.id.clone(), ks);
            }
            let keyset = keyset_cache.get(&p.id).ok_or_else(|| anyhow!("Keyset missing from cache for id {}", p.id))?;

            let c_prime_str = p.c_prime.as_ref().ok_or_else(|| anyhow!("Missing C_ in public proof"))?;
            let c_prime = point_from_hex(c_prime_str).context("Invalid C_")?;
            let mint_pk_str = keyset.keys.get(&p.amount).ok_or_else(|| anyhow!("Unknown amount {} in keyset", p.amount))?;
            let mint_pk = point_from_hex(mint_pk_str).context("Invalid mint pk")?;

            let mut reconstructed_proof = if let Some(ref lock) = validated_lock {
                let sess = note_deriv.p2pk_session_at(p.derivation_index, lock);
                let proof = sess.unblind(&c_prime, &mint_pk, p.amount, &p.id, p.dleq.clone());
                let derived_y = point_to_hex(&hash_to_curve(proof.secret.as_bytes()));
                if proof.c != p.c
                    || (p.b_prime.is_some() && p.b_prime.as_deref() != Some(&sess.b_prime_hex()))
                    || (p.y.is_some() && p.y.as_deref() != Some(derived_y.as_str()))
                {
                    return Err(anyhow!(
                        "Incorrect scratch-off secret or P2PK lock mismatch! The reconstructed proof does not match the physical note."
                    ));
                }
                proof
            } else {
                let sess = note_deriv.session_at(p.derivation_index);
                let mut proof = sess.unblind(&c_prime, &mint_pk, p.amount, &p.id, p.dleq.clone());
                if proof.c != p.c
                    || (p.b_prime.is_some() && p.b_prime.as_deref() != Some(&sess.b_prime_hex()))
                {
                    let legacy_sess = note_deriv.session_at_legacy(p.derivation_index);
                    let legacy_proof = legacy_sess.unblind(&c_prime, &mint_pk, p.amount, &p.id, p.dleq.clone());
                    if legacy_proof.c == p.c
                        || p.b_prime.as_deref() == Some(&legacy_sess.b_prime_hex())
                    {
                        proof = legacy_proof;
                    }
                }
                proof
            };
            reconstructed_proof.derivation_index = p.derivation_index;
            proofs.push(reconstructed_proof);
        }
        entries.push(TokenEntry { mint: public_entry.mint.clone(), proofs });
    }

    let reconstructed_entries: Vec<_> = entries.iter().map(|e| e.to_public()).collect();
    let reconstructed_hash =
        compute_note_validation_hash(&reconstructed_entries, validated_lock.as_ref());
    if reconstructed_hash != public_data.validation_hash {
        return Err(anyhow!("Incorrect scratch-off secret! The reconstructed note does not match the physical note."));
    }

    Ok(CashuToken { token: entries, unit: "sat".into(), memo: None })
}

// ─── NUT-15 MPP Implementation ──────────────────────────────────────────────────

/// Redeem a note using NUT-15 Multi-Path Payments (MPP).
/// All mints pay the SAME invoice, using the SAME quote ID.

async fn redeem_note_mpp(
    state: &mut WalletState,
    wallet_path: &PathBuf,
    passphrase: &str,
    token: &CashuToken,
    external_invoice: &str,
    redeem_tx_id: &str,
) -> Result<u64> {
    // ── Step 1: Get required amount from the invoice (via the first mint) ──
    let first_mint = &token.token[0].mint;
    let first_client = MintClient::new(first_mint);
    let (_, _, total_required) = first_client.request_melt_quote(external_invoice).await?;
    tracing::info!("Invoice requires total: {} sats", total_required);

    // ── Step 2: Collect all proofs and calculate proportional shares ──────
    let mut deriv = TokenDerivation::from_hex(&state.seed_hex)?;
    deriv.index = state.derivation_index;

    let mut mint_data = Vec::new();
    let mut total_proofs = 0;
    for entry in &token.token {
        let unique_proofs: Vec<_> = {
            let mut unique = std::collections::HashMap::new();
            for p in &entry.proofs {
                unique.insert(p.secret.clone(), p.clone());
            }
            unique.into_values().collect()
        };
        let mint_total: u64 = unique_proofs.iter().map(|p| p.amount).sum();
        mint_data.push((entry.mint.clone(), unique_proofs, mint_total));
        total_proofs += mint_total;
    }

    if total_proofs < total_required {
        return Err(anyhow!("Insufficient total funds: have {}, need {}", total_proofs, total_required));
    }

    // ── Step 3: For each mint, fetch quote and active keyset concurrently ──
    struct MeltRequest {
        mint: String,
        proofs: Vec<Proof>,
        quote_id: String,
        change_outputs: Vec<serde_json::Value>,
        change_sessions: Vec<(u64, BlindingSession, u64)>,
        keyset: KeysetInfo,
    }

    let mut share_targets = Vec::new();
    for (mint, proofs, mint_total) in &mint_data {
        let share = if total_proofs > 0 {
            (((*mint_total as f64 / total_proofs as f64) * total_required as f64).ceil() as u64)
                .min(*mint_total)
        } else {
            0
        };

        if share == 0 {
            state.proofs.entry(mint.clone()).or_default().extend(proofs.clone());
            continue;
        }
        share_targets.push((mint.clone(), proofs.clone(), *mint_total, share));
    }

    let quote_futures = share_targets.into_iter().map(|(mint, proofs, mint_total, share)| {
        let inv = external_invoice.to_string();
        async move {
            let client = MintClient::new(&mint);
            let ((quote_id, fee_reserve, _), keyset) = tokio::try_join!(
                client.request_melt_quote_with_amount(&inv, share),
                client.fetch_keyset(),
            )?;
            Ok::<_, anyhow::Error>((mint, proofs, mint_total, share, quote_id, fee_reserve, keyset))
        }
    });

    let mut melt_requests = Vec::new();
    for res in futures::future::join_all(quote_futures).await {
        let (mint, proofs, mint_total, share, quote_id, fee_reserve, keyset) = res?;
        tracing::debug!("Mint {}: share={} sats, fee_reserve={} sats", mint, share, fee_reserve);

        // The total this mint must provide is share + fee_reserve
        let total_needed = share + fee_reserve;
        if mint_total < total_needed {
            // Not enough funds even for its share; refund and skip
            state.proofs.entry(mint).or_default().extend(proofs);
            continue;
        }

        // Generate change outputs for the surplus
        let max_change = mint_total.saturating_sub(total_needed);
        let change_denoms = generate_change_denoms(max_change);
        let mut change_sessions = Vec::new();
        let mut change_outputs = Vec::new();
        for &d in &change_denoms {
            let index = deriv.index;
            let sess = deriv.next_session();
            change_outputs.push(serde_json::json!({
                "amount": d,
                "id": keyset.id,
                "B_": sess.b_prime_hex()
            }));
            change_sessions.push((d, sess, index));
        }

        melt_requests.push(MeltRequest {
            mint,
            proofs,
            quote_id,
            change_outputs,
            change_sessions,
            keyset,
        });
    }

    if melt_requests.is_empty() {
        return Err(anyhow!("No mints have sufficient funds to contribute"));
    }

    // ── Step 4: Persist derivation index ────────────────────────────────────
    state.derivation_index = deriv.index;
    state.normalize_proofs_for_persistence();
    state.save_encrypted(wallet_path, passphrase)?;

    // ── Step 5: Execute all melts in parallel with their OWN quote_id ──────
    let mut melt_futures = Vec::new();
    for req in &melt_requests {
        let client = MintClient::new(&req.mint);
        let proofs = req.proofs.clone();
        let invoice = external_invoice.to_string();
        let quote_id = req.quote_id.clone();
        let outputs = req.change_outputs.clone();
        melt_futures.push(async move {
            client.melt_tokens(&proofs, &invoice, Some(&quote_id), Some(outputs)).await
        });
    }

    let results = futures::future::join_all(melt_futures).await;

    // ── Step 6: Check if all succeeded ──────────────────────────────────────
    let all_paid = results.iter().all(|r| matches!(r, Ok((true, _, _))));

    if !all_paid {
        if let Some(tx) = state.transactions.iter_mut().find(|t| t.id == redeem_tx_id) {
            tx.status = TransactionStatus::Failed;
        }
        // Refund the note's proofs into the user's wallet so they don't lose the money
        for (mint, proofs, _) in &mint_data {
            state.proofs.entry(mint.clone()).or_default().extend(proofs.clone());
        }
        state.normalize_proofs_for_persistence();
        state.save_encrypted(wallet_path, passphrase).ok();
        return Err(anyhow!("MPP payment failed: one or more legs did not succeed. The note's funds have been deposited into your local wallet."));
    }

    // ── Step 7: Process change from all mints ──────────────────────────────
    let mut all_change_proofs = Vec::new();
    for (req, res) in melt_requests.into_iter().zip(results.into_iter()) {
        let (_paid, _preimage, change_sigs) = match res {
            Ok(r) => r,
            Err(e) => {
                tracing::warn!("Mint {} melt leg error: {}", req.mint, e);
                continue;
            }
        };
        let client = MintClient::new(&req.mint);
        let mut keyset_cache = std::collections::HashMap::new();
        keyset_cache.insert(req.keyset.id.clone(), req.keyset.clone());
        let mut change_sessions = req.change_sessions;

        for sig in change_sigs.iter() {
            let amount = sig["amount"].as_u64().unwrap_or(0);
            if amount == 0 { continue; }
            let sig_id = sig["id"].as_str().unwrap_or(&req.keyset.id).to_string();

            let keyset = if let Some(ks) = keyset_cache.get(&sig_id) {
                ks.clone()
            } else {
                if let Ok(ks) = client.fetch_keyset_by_id(&sig_id).await {
                    keyset_cache.insert(sig_id.clone(), ks.clone());
                    ks
                } else { continue; }
            };

            let c_prime_str = match sig["C_"].as_str() { Some(c) => c, None => continue };
            let c_prime = match point_from_hex(c_prime_str) { Ok(c) => c, Err(_) => continue };
            let mint_pk_str = match keyset.keys.get(&amount) { Some(pk) => pk, None => continue };
            let mint_pk = match point_from_hex(mint_pk_str) { Ok(pk) => pk, Err(_) => continue };
            let dleq = parse_dleq(sig);

            let (_, sess, index) = match match_and_remove_session(&mut change_sessions, amount, &mint_pk, &c_prime, dleq.as_ref()) {
                Ok(s) => s,
                Err(_) => continue,
            };

            let mut proof = sess.unblind(&c_prime, &mint_pk, amount, &sig_id, dleq.clone());
            proof.derivation_index = index;
            // DLEQ was already checked during session matching when `dleq` was present.
            if dleq.is_none() && !verify_proof_offline(&proof, &keyset.keys) {
                tracing::warn!("DLEQ verification FAILED for amount {} (keyset {}). Storing anyway.", amount, sig_id);
            }
            all_change_proofs.push((req.mint.clone(), proof));
        }
    }

    for (mint, proof) in all_change_proofs {
        state.proofs.entry(mint).or_default().push(proof);
    }

    // ── Step 8: Mark transaction as success ──────────────────────────────────
    if let Some(tx) = state.transactions.iter_mut().find(|t| t.id == redeem_tx_id) {
        tx.status = TransactionStatus::Success;
    }

    state.normalize_proofs_for_persistence();
    state.save_encrypted(wallet_path, passphrase)?;
    Ok(total_required)
}
// ─── Legacy Consolidation Implementation ──────────────────────────────────────

/// Redeem a note using the legacy consolidation flow:
/// 1. Melt all child mint proofs to the Hub.
/// 2. Melt the Hub proofs to the final invoice.
async fn redeem_note_legacy(
    state: &mut WalletState,
    wallet_path: &PathBuf,
    passphrase: &str,
    token: &CashuToken,
    external_invoice: &str,
    redeem_tx_id: &str,
) -> Result<u64> {
    // Step 1: Get the required amount from the invoice and active keyset concurrently
    let hub_mint = &token.token[0].mint;
    let hub_client = MintClient::new(hub_mint);
    let (hub_keyset, (quote_id, fee_reserve, total_required)) = tokio::try_join!(
        hub_client.fetch_keyset(),
        hub_client.request_melt_quote(external_invoice),
    )?;
    let required_amt = total_required.saturating_sub(fee_reserve);
    tracing::info!("Legacy flow: invoice requires {} sats ({} + {} fee reserve)", total_required, required_amt, fee_reserve);

    let mut deriv = TokenDerivation::from_hex(&state.seed_hex)?;
    deriv.index = state.derivation_index;

    // Step 2: Consolidate all child mints to the Hub
    let mut hub_proofs = token.token[0].proofs.clone();
    // Deduplicate hub_proofs
    let mut unique = std::collections::HashMap::new();
    for p in hub_proofs {
        unique.insert(p.secret.clone(), p);
    }
    hub_proofs = unique.into_values().collect();

    let child_entries = &token.token[1..];
    if child_entries.is_empty() {
        // No child mints, use hub proofs directly
    } else {
        let mut quote_futures = Vec::new();
        let hub_mint_str = hub_mint.to_string();
        
        for entry in child_entries {
            if entry.proofs.is_empty() { continue; }
            let entry = entry.clone();
            let hub_mint_str = hub_mint_str.clone();
            quote_futures.push(async move {
                let entry_client = MintClient::new(&entry.mint);
                // Check if entry's proofs are already spent (e.g. from a prior aborted attempt)
                let ys: Vec<String> = entry.proofs.iter().map(|p| {
                    let pt = ecash_core::dhke::hash_to_curve(p.secret.as_bytes());
                    ecash_core::dhke::point_to_hex(&pt)
                }).collect();
                if let Ok(states) = entry_client.check_state(&ys).await {
                    let all_spent = !states.is_empty() && states.values().all(|s| s == "SPENT");
                    if all_spent {
                        tracing::warn!("Child mint {} proofs are already spent. Skipping consolidation.", entry.mint);
                        return Ok::<_, anyhow::Error>(None);
                    }
                }

                let amt: u64 = entry.proofs.iter().map(|p| p.amount).sum();
                let fee_estimate = estimate_routing_fee_from_info(&entry.mint, amt).await;
                let buffer = std::cmp::max(5, fee_estimate / 2);
                let max_reserve = std::cmp::max(10, amt * 5 / 100);
                let safe_fee = std::cmp::max(10, std::cmp::min(fee_estimate + buffer, max_reserve));
                let transfer_amt = amt.saturating_sub(safe_fee);

                if transfer_amt == 0 {
                    return Ok::<_, anyhow::Error>(None);
                }

                let hub_client = MintClient::new(&hub_mint_str);
                let (qid, inv) = hub_client.request_mint_quote(transfer_amt).await?;

                let entry_keyset = entry_client.fetch_keyset().await?;
                
                Ok(Some((entry, amt, safe_fee, transfer_amt, qid, inv, entry_keyset)))
            });
        }

        let prepared_transfers = futures::future::join_all(quote_futures)
            .await
            .into_iter()
            .filter_map(|res| res.transpose())
            .collect::<Result<Vec<_>>>()?;

        // Execute child melts in parallel
        let mut execution_futures = Vec::new();
        for (entry, _amt, safe_fee, transfer_amt, qid, inv, entry_keyset) in prepared_transfers {
            let change_denoms = generate_change_denoms(safe_fee);
            let mut change_sessions = Vec::new();
            let mut change_outputs = Vec::new();
            
            for &d in &change_denoms {
                let index = deriv.index;
                let sess = deriv.next_session();
                change_outputs.push(serde_json::json!({
                    "amount": d,
                    "id": entry_keyset.id,
                    "B_": sess.b_prime_hex()
                }));
                change_sessions.push((d, sess, index));
            }

            // Generate outputs for the Hub mint to receive the transfer amount
            let denoms = split_into_powers_of_2(transfer_amt);
            let mut hub_change_sessions = Vec::new();
            let mut hub_change_outputs = Vec::new();
            for &d in &denoms {
                let index = deriv.index;
                let sess = deriv.next_session();
                hub_change_outputs.push(serde_json::json!({
                    "amount": d,
                    "id": hub_keyset.id,
                    "B_": sess.b_prime_hex()
                }));
                hub_change_sessions.push((d, sess, index));
            }

            let entry_client = MintClient::new(&entry.mint);
            let hub_client = MintClient::new(&hub_mint_str);
            let entry_proofs = entry.proofs.clone();
            let inv_clone = inv.clone();
            let qid_clone = qid.clone();
            let entry_keyset_clone = entry_keyset.clone();
            let hub_keyset_clone = hub_keyset.clone();

            execution_futures.push(async move {
                // Melt child proofs to Hub invoice
                let (paid, _preimage, change_sigs) = entry_client.melt_tokens(&entry_proofs, &inv_clone, None, Some(change_outputs)).await?;
                if !paid {
                    return Err::<_, anyhow::Error>(anyhow!("Failed to melt child mint to Hub"));
                }

                // Process change from child mint defensively
                let mut reclaimed_proofs = Vec::new();
                let mut change_sessions = change_sessions;
                let mut entry_keyset_cache = std::collections::HashMap::from([(
                    entry_keyset_clone.id.clone(),
                    entry_keyset_clone.clone(),
                )]);
                for sig in change_sigs.iter() {
                    let amount = sig["amount"].as_u64().unwrap_or(0);
                    if amount == 0 { continue; }
                    let sig_id = sig["id"].as_str().unwrap_or(&entry_keyset_clone.id).to_string();
                    let keyset = if let Some(ks) = entry_keyset_cache.get(&sig_id) {
                        ks.clone()
                    } else {
                        match entry_client.fetch_keyset_by_id(&sig_id).await {
                            Ok(ks) => {
                                entry_keyset_cache.insert(sig_id.clone(), ks.clone());
                                ks
                            }
                            Err(e) => {
                                tracing::warn!("Failed to fetch keyset {} for child change sig: {}", sig_id, e);
                                continue;
                            }
                        }
                    };
                    let c_prime_str = match sig["C_"].as_str() {
                        Some(c) => c,
                        None => continue,
                    };
                    let c_prime = match point_from_hex(c_prime_str) {
                        Ok(c) => c,
                        Err(_) => continue,
                    };
                    let mint_pk_str = match keyset.keys.get(&amount) {
                        Some(pk) => pk,
                        None => continue,
                    };
                    let mint_pk = match point_from_hex(mint_pk_str) {
                        Ok(pk) => pk,
                        Err(_) => continue,
                    };
                    let dleq = parse_dleq(sig);
                    let (_, sess, index) = match match_and_remove_session(&mut change_sessions, amount, &mint_pk, &c_prime, dleq.as_ref()) {
                        Ok(s) => s,
                        Err(_) => continue,
                    };
                    let mut proof = sess.unblind(&c_prime, &mint_pk, amount, &sig_id, dleq);
                    proof.derivation_index = index;
                    reclaimed_proofs.push(proof);
                }

                // Now mint tokens on the Hub using the mint quote (retry with backoff if settlement is processing)
                let mut hub_sigs = None;
                for attempt in 0..45 {
                    match hub_client.mint_tokens(&qid_clone, hub_change_outputs.clone()).await {
                        Ok(sigs) => {
                            hub_sigs = Some(sigs);
                            break;
                        }
                        Err(e) => {
                            let err_msg = e.to_string().to_lowercase();
                            if err_msg.contains("not paid") || err_msg.contains("unpaid") || err_msg.contains("pending") {
                                tokio::time::sleep(std::time::Duration::from_millis(1000)).await;
                            } else {
                                tracing::warn!("Hub mint attempt {} failed with non-pending error: {}", attempt, e);
                                return Err(e);
                            }
                        }
                    }
                }
                let hub_sigs = hub_sigs.ok_or_else(|| anyhow!("Hub mint failed to issue proofs for quote {} (timed out waiting for Lightning settlement)", qid_clone))?;

                let mut new_hub_proofs = Vec::new();
                let mut hub_sessions = hub_change_sessions;
                let mut hub_keyset_cache = std::collections::HashMap::from([(
                    hub_keyset_clone.id.clone(),
                    hub_keyset_clone.clone(),
                )]);
                for sig in hub_sigs.iter() {
                    let amount = sig["amount"].as_u64().unwrap_or(0);
                    if amount == 0 { continue; }
                    let sig_id = sig["id"].as_str().unwrap_or(&hub_keyset_clone.id).to_string();
                    let keyset = if let Some(ks) = hub_keyset_cache.get(&sig_id) {
                        ks.clone()
                    } else {
                        match hub_client.fetch_keyset_by_id(&sig_id).await {
                            Ok(ks) => {
                                hub_keyset_cache.insert(sig_id.clone(), ks.clone());
                                ks
                            }
                            Err(e) => {
                                tracing::warn!("Failed to fetch keyset {} for hub minted proof: {}", sig_id, e);
                                continue;
                            }
                        }
                    };
                    let c_prime_str = match sig["C_"].as_str() {
                        Some(c) => c,
                        None => continue,
                    };
                    let c_prime = match point_from_hex(c_prime_str) {
                        Ok(c) => c,
                        Err(_) => continue,
                    };
                    let mint_pk_str = match keyset.keys.get(&amount) {
                        Some(pk) => pk,
                        None => continue,
                    };
                    let mint_pk = match point_from_hex(mint_pk_str) {
                        Ok(pk) => pk,
                        Err(_) => continue,
                    };
                    let dleq = parse_dleq(sig);
                    let (_, sess, index) = match match_and_remove_session(&mut hub_sessions, amount, &mint_pk, &c_prime, dleq.as_ref()) {
                        Ok(s) => s,
                        Err(_) => continue,
                    };
                    let mut proof = sess.unblind(&c_prime, &mint_pk, amount, &sig_id, dleq);
                    proof.derivation_index = index;
                    new_hub_proofs.push(proof);
                }

                Ok::<_, anyhow::Error>((entry.mint, reclaimed_proofs, new_hub_proofs))
            });
        }

        // Wait for all child melts to complete
        let results = futures::future::join_all(execution_futures).await;
        let mut first_err = None;
        for res in results {
            match res {
                Ok((mint, reclaimed, new_hub)) => {
                    if !reclaimed.is_empty() {
                        state.proofs.entry(mint).or_default().extend(reclaimed);
                    }
                    hub_proofs.extend(new_hub);
                }
                Err(e) => {
                    if first_err.is_none() {
                        first_err = Some(e);
                    }
                }
            }
        }

        // Advance derivation index after all sessions
        state.derivation_index = deriv.index;
        state.normalize_proofs_for_persistence();
        state.save_encrypted(wallet_path, passphrase)?;

        if let Some(e) = first_err {
            return Err(e);
        }
    }

    // Step 3: Now melt the consolidated Hub proofs to the final invoice
    if hub_proofs.is_empty() {
        return Err(anyhow!("No Hub proofs available after consolidation"));
    }
   
    // Deduplicate hub_proofs
    let mut unique = std::collections::HashMap::new();
    for p in hub_proofs {
        unique.insert(p.secret.clone(), p);
    }
    let hub_proofs: Vec<_> = unique.into_values().collect();

    let total_hub_sats: u64 = hub_proofs.iter().map(|p| p.amount).sum();
    tracing::info!("Consolidated Hub proofs: {} sats", total_hub_sats);

    let all_hub_keysets = hub_client.fetch_keysets().await.unwrap_or_default();
    let hub_fee_ppk = all_hub_keysets.iter()
        .find(|ks| ks.id == hub_keyset.id || (hub_keyset.id.len() < ks.id.len() && ks.id.starts_with(&hub_keyset.id)) || (ks.id.len() < hub_keyset.id.len() && hub_keyset.id.starts_with(&ks.id)))
        .map(|ks| ks.input_fee_ppk)
        .unwrap_or(0);

    let base_melt_needed = total_required;
    let mut total_melt_needed = base_melt_needed;
    let mut melt_input_fee = 0;
    if hub_fee_ppk > 0 {
        for _ in 0..3 {
            let denoms = ecash_core::types::split_into_powers_of_2(total_melt_needed);
            let fee_ppk_sum = denoms.len() as u64 * hub_fee_ppk;
            melt_input_fee = (fee_ppk_sum + 999) / 1000;
            total_melt_needed = base_melt_needed + melt_input_fee;
        }
    }

    let swap_fee = crate::client::calculate_input_fee(&hub_proofs, &all_hub_keysets);

    if total_hub_sats < total_melt_needed + swap_fee {
        return Err(anyhow!(
            "Insufficient funds on note: have {} sats, need {} sats ({} + {} fee reserve + {} mint fees)",
            total_hub_sats, total_melt_needed + swap_fee, required_amt, fee_reserve, swap_fee + melt_input_fee
        ));
    }

    // If hub_proofs total exceeds total_melt_needed + swap_fee, swap first so the excess change
    // is safely deposited directly into the user's wallet via NUT-03 swap!
    // That way, we only pass EXACTLY total_melt_needed to the melt endpoint.
    let melt_proofs = if total_hub_sats > total_melt_needed + swap_fee {
        let change_amount = total_hub_sats - total_melt_needed - swap_fee;
        let desired_amounts = ecash_core::types::split_into_powers_of_2(total_melt_needed);
        let change_amounts = ecash_core::types::split_into_powers_of_2(change_amount);

        crate::swap::swap_proofs_uncommitted_with_precomputed(
            state,
            wallet_path,
            passphrase,
            hub_mint,
            hub_proofs,
            desired_amounts,
            change_amounts,
            None,
            crate::swap::SwapPrecomputed {
                keyset: Some(hub_keyset.clone()),
                all_keysets: Some(all_hub_keysets.clone()),
                pre_reserved_derivation: None,
            },
        ).await.map_err(|e| {
            let msg = e.to_string();
            if msg.to_lowercase().contains("already spent") {
                anyhow!("This note has already been redeemed. The tokens are already spent.")
            } else {
                e
            }
        })?
    } else if total_hub_sats == total_melt_needed + swap_fee && swap_fee > 0 {
        let desired_amounts = ecash_core::types::split_into_powers_of_2(total_melt_needed);
        crate::swap::swap_proofs_uncommitted_with_precomputed(
            state,
            wallet_path,
            passphrase,
            hub_mint,
            hub_proofs,
            desired_amounts,
            vec![],
            None,
            crate::swap::SwapPrecomputed {
                keyset: Some(hub_keyset.clone()),
                all_keysets: Some(all_hub_keysets.clone()),
                pre_reserved_derivation: None,
            },
        ).await.map_err(|e| {
            let msg = e.to_string();
            if msg.to_lowercase().contains("already spent") {
                anyhow!("This note has already been redeemed. The tokens are already spent.")
            } else {
                e
            }
        })?
    } else {
        hub_proofs
    };
    
    // Synchronize deriv with state.derivation_index (which was updated by swap_proofs)
    let max_proof_idx = state
        .proofs
        .values()
        .flat_map(|ps| ps.iter().map(|p| p.derivation_index))
        .max()
        .unwrap_or(0);
    if max_proof_idx > 0 && state.derivation_index <= max_proof_idx {
        state.derivation_index = max_proof_idx + 1;
    }
    deriv.index = state.derivation_index;

    // Prepare change outputs for the final melt to receive fee reserve returns (NUT-08)
    let change_denoms = if fee_reserve > 0 {
        ecash_core::types::split_into_powers_of_2(fee_reserve)
    } else {
        Vec::new()
    };
    let mut sessions = Vec::new();
    let mut outputs = Vec::new();
    for &d in &change_denoms {
        let index = deriv.index;
        let sess = deriv.next_session();
        outputs.push(serde_json::json!({
            "amount": 0,
            "id": hub_keyset.id,
            "B_": sess.b_prime_hex()
        }));
        sessions.push((d, sess, index));
    }

    // Advance derivation index and record pending melt transaction in one atomic pre-melt save.
    state.derivation_index = deriv.index;

    let tx_id = format!("tx_melt_{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis());
    let pending_tx = Transaction {
        id: tx_id.clone(),
        tx_type: TransactionType::Melt(MeltTransactionData {
            quote_id: quote_id.clone(),
            proofs: melt_proofs.clone(),
            change_outputs: Vec::new(),
            change_blinding_sessions_hex: Vec::new(),
            invoice: Some(external_invoice.to_string()),
            recipient: None,
        }),
        amount: required_amt,
        fee: fee_reserve,
        status: TransactionStatus::Pending,
        timestamp: std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs(),
        mint_url: hub_mint.clone(),
    };
    state.transactions.push(pending_tx);
    state.normalize_proofs_for_persistence();
    state.save_encrypted(wallet_path, passphrase)?;

    // Send the final melt with retry on output collision
    let mut melt_attempts = 0;
    let (paid, _preimage, change_sigs) = loop {
        melt_attempts += 1;
        let melt_result = hub_client.melt_tokens(
            &melt_proofs,
            external_invoice,
            Some(&quote_id),
            if outputs.is_empty() { None } else { Some(outputs.clone()) },
        ).await;

        match melt_result {
            Ok(res) => break res,
            Err(e) => {
                let err_str = e.to_string();
                let err_lower = err_str.to_lowercase();
                if (err_lower.contains("already signed")
                    || err_lower.contains("already been signed")
                    || err_lower.contains("outputs already"))
                    && melt_attempts < 5
                {
                    tracing::warn!("Melt change collision detected on {}. Advancing derivation index by 25 and retrying (attempt {}/5)...", hub_mint, melt_attempts);
                    state.derivation_index += 25;
                    deriv.index = state.derivation_index;

                    outputs.clear();
                    sessions.clear();
                    for &d in &change_denoms {
                        let index = deriv.index;
                        let sess = deriv.next_session();
                        outputs.push(serde_json::json!({
                            "amount": 0,
                            "id": hub_keyset.id,
                            "B_": sess.b_prime_hex()
                        }));
                        sessions.push((d, sess, index));
                    }
                    state.derivation_index = deriv.index;
                    state.normalize_proofs_for_persistence();
                    state.save_encrypted(wallet_path, passphrase)?;
                    continue;
                }

                if err_lower.contains("already spent") {
                    if let Some(tx) = state.transactions.iter_mut().find(|t| t.id == tx_id) {
                        tx.status = TransactionStatus::Failed;
                    }
                    state.normalize_proofs_for_persistence();
                    state.save_encrypted(wallet_path, passphrase).ok();
                    return Err(anyhow!("This note has already been redeemed. The tokens are already spent."));
                }
                if err_str.contains("proofs could not be verified") {
                    if let Some(tx) = state.transactions.iter_mut().find(|t| t.id == tx_id) {
                        tx.status = TransactionStatus::FailedMintError;
                    }
                    state.normalize_proofs_for_persistence();
                    state.save_encrypted(wallet_path, passphrase).ok();
                    return Err(anyhow!("Mint rejected the proofs as invalid/corrupt. The transaction was marked as FailedMintError."));
                }
                // Verify spend state with the mint before returning proofs so spent/pending proofs aren't duplicated
                let ys: Vec<String> = melt_proofs
                    .iter()
                    .map(|p| ecash_core::dhke::point_to_hex(&ecash_core::dhke::hash_to_curve(p.secret.as_bytes())))
                    .collect();
                let total_melt_proofs = melt_proofs.len();
                let mut verified_unspent = Vec::new();
                if let Ok(states) = hub_client.check_state(&ys).await {
                    for (p, y) in melt_proofs.into_iter().zip(ys.iter()) {
                        if states.get(y).map(String::as_str) == Some("UNSPENT") {
                            verified_unspent.push(p);
                        }
                    }
                }
                let all_refunded = total_melt_proofs > 0 && verified_unspent.len() == total_melt_proofs;
                if !verified_unspent.is_empty() {
                    state.proofs.entry(hub_mint.clone()).or_default().extend(verified_unspent);
                }
                if let Some(tx) = state.transactions.iter_mut().find(|t| t.id == tx_id) {
                    tx.status = if all_refunded {
                        TransactionStatus::Failed
                    } else {
                        TransactionStatus::Pending
                    };
                }
                state.normalize_proofs_for_persistence();
                if let Err(save_err) = state.save_encrypted(wallet_path, passphrase) {
                    return Err(anyhow!(
                        "Payment failed: {}. Recovery state could not be saved: {save_err:#}",
                        e
                    ));
                }
                return Err(anyhow!("Payment failed: {}", e));
            }
        }
    };

    // Unblind final change defensively
    let mut keyset_cache: std::collections::HashMap<String, KeysetInfo> = std::collections::HashMap::new();
    keyset_cache.insert(hub_keyset.id.clone(), hub_keyset.clone());

    let mut new_proofs = Vec::new();
    for sig in change_sigs.iter() {
        let amount = sig["amount"].as_u64().unwrap_or(0);
        if amount == 0 { continue; }
        let sig_id = sig["id"].as_str().unwrap_or(&hub_keyset.id).to_string();

        let keyset = if let Some(ks) = keyset_cache.get(&sig_id) {
            ks.clone()
        } else {
            match hub_client.fetch_keyset_by_id(&sig_id).await {
                Ok(ks) => {
                    keyset_cache.insert(sig_id.clone(), ks.clone());
                    ks
                }
                Err(e) => {
                    tracing::warn!("Failed to fetch keyset {} for change sig: {}", sig_id, e);
                    continue;
                }
            }
        };

        let c_prime_str = match sig["C_"].as_str() {
            Some(c) => c,
            None => continue,
        };
        let c_prime = match point_from_hex(c_prime_str) {
            Ok(c) => c,
            Err(_) => continue,
        };
        let mint_pk_str = match keyset.keys.get(&amount) {
            Some(pk) => pk,
            None => continue,
        };
        let mint_pk = match point_from_hex(mint_pk_str) {
            Ok(pk) => pk,
            Err(_) => continue,
        };
        let dleq = parse_dleq(sig);
        let (_, sess, index) = match match_and_remove_session(&mut sessions, amount, &mint_pk, &c_prime, dleq.as_ref()) {
            Ok(s) => s,
            Err(e) => {
                tracing::warn!("Failed to match session for change signature: {}", e);
                continue;
            }
        };
        let mut proof = sess.unblind(&c_prime, &mint_pk, amount, &sig_id, dleq);
        proof.derivation_index = index;
        new_proofs.push(proof);
    }

    // Update wallet state
    if paid {
        if !new_proofs.is_empty() {
            state.proofs.entry(hub_mint.clone()).or_default().extend(new_proofs);
        }
        if let Some(tx) = state.transactions.iter_mut().find(|t| t.id == tx_id) {
            tx.status = TransactionStatus::Success;
        }
        if let Some(tx) = state.transactions.iter_mut().find(|t| t.id == redeem_tx_id) {
            tx.status = TransactionStatus::Success;
        }
    } else {
        // Refund proofs to wallet
        state.proofs.entry(hub_mint.clone()).or_default().extend(melt_proofs);
        if let Some(tx) = state.transactions.iter_mut().find(|t| t.id == tx_id) {
            tx.status = TransactionStatus::Failed;
        }
        if let Some(tx) = state.transactions.iter_mut().find(|t| t.id == redeem_tx_id) {
            tx.status = TransactionStatus::Failed;
        }
    }

    state.normalize_proofs_for_persistence();
    state.save_encrypted(wallet_path, passphrase).ok();

    if !paid {
        return Err(anyhow!("Lightning Network payment failed. Your funds have been refunded to your wallet."));
    }

    Ok(required_amt)
}

// ─── Public redeem_note entry point ────────────────────────────────────────────

/// Redeem a note – automatically chooses NUT-15 MPP or legacy consolidation.
pub async fn redeem_note(
    state: &mut WalletState,
    wallet_path: &PathBuf,
    passphrase: &str,
    public_data: &ecash_core::types::PublicNoteData,
    master_seed_hex: &str,
    external_invoice: &str,
) -> Result<u64> {
    // 0. Check idempotency
    if state.transactions.iter().any(|t| {
        if let TransactionType::Redeem(r) = &t.tx_type {
            r.public_data.validation_hash == public_data.validation_hash && t.status == TransactionStatus::Success
        } else {
            false
        }
    }) {
        return Err(anyhow!("This note has already been redeemed into your wallet."));
    }

    // 0a. Pre-flight P2PK authorization check before touching any mint or mutating wallet state
    crate::p2pk::ensure_lock_spendable(
        public_data.p2pk_lock.as_ref(),
        state.get_nostr_privkey(),
        crate::p2pk::current_unix_secs(),
    )?;

    // 0b. Pre-flight check online spend status
    if let Ok(ecash_verifier::SpentStatus::Spent) = ecash_verifier::OfflineVerifier::check_spend_state(public_data).await {
        return Err(anyhow!("This note has already been redeemed. The tokens are already spent."));
    }

    let redeem_tx_id = format!("tx_redeem_{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis());
    let pending_tx = Transaction {
        id: redeem_tx_id.clone(),
        tx_type: TransactionType::Redeem(ecash_core::types::RedeemTransactionData {
            public_data: public_data.clone(),
            master_seed_hex: master_seed_hex.to_string(),
            external_invoice: external_invoice.to_string(),
            claim_deferred: false,
            claimed_mints: Vec::new(),
            claimed_amount_sats: 0,
        }),
        amount: public_data.face_value_sats,
        fee: 0,
        status: TransactionStatus::Pending,
        timestamp: std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs(),
        mint_url: "Local Wallet".to_string(),
    };
    state.transactions.push(pending_tx);
    state.normalize_proofs_for_persistence();
    state.save_encrypted(wallet_path, passphrase)?;

    let mut token = reconstruct_token(public_data, master_seed_hex).await?;
    if token.token.is_empty() {
        if let Some(tx) = state.transactions.iter_mut().find(|t| t.id == redeem_tx_id) {
            tx.status = TransactionStatus::Failed;
        }
        state.normalize_proofs_for_persistence();
        state.save_encrypted(wallet_path, passphrase).ok();
        return Err(anyhow!("Empty token"));
    }

    // Attach NUT-11 P2PK witnesses to all note proofs before MPP or legacy melt execution
    let now_secs = crate::p2pk::current_unix_secs();
    for entry in &mut token.token {
        if let Err(e) = crate::p2pk::sign_p2pk_proofs(
            &mut entry.proofs,
            state.get_nostr_privkey(),
            now_secs,
        ) {
            if let Some(tx) = state.transactions.iter_mut().find(|t| t.id == redeem_tx_id) {
                tx.status = TransactionStatus::Failed;
            }
            state.normalize_proofs_for_persistence();
            state.save_encrypted(wallet_path, passphrase).ok();
            return Err(e);
        }
    }

    // Only consider NUT-15 MPP if there are MULTIPLE mints and all mints support it
    let mut all_support_nut15 = token.token.len() > 1;
    if all_support_nut15 {
        let nut15_checks = token.token.iter().map(|entry| {
            let mint = entry.mint.clone();
            async move {
                let client = MintClient::new(&mint);
                (mint, client.supports_nut15().await)
            }
        });
        for (mint, res) in futures::future::join_all(nut15_checks).await {
            match res {
                Ok(true) => continue,
                Ok(false) => {
                    tracing::warn!("Mint {} does NOT support NUT-15. Falling back to consolidation.", mint);
                    all_support_nut15 = false;
                }
                Err(e) => {
                    tracing::warn!("Failed to check NUT-15 support for {}: {}. Falling back to consolidation.", mint, e);
                    all_support_nut15 = false;
                }
            }
        }
    }

    let result = if all_support_nut15 {
        tracing::info!("All mints support NUT-15. Using Multi-Path Payment (MPP).");
        redeem_note_mpp(state, wallet_path, passphrase, &token, external_invoice, &redeem_tx_id).await
    } else {
        tracing::info!("Using direct / legacy consolidation flow.");
        redeem_note_legacy(state, wallet_path, passphrase, &token, external_invoice, &redeem_tx_id).await
    };

    // Only persist terminal status if the inner MPP/legacy flow did not already update & save it.
    let target_status = if result.is_err() {
        TransactionStatus::Failed
    } else {
        TransactionStatus::Success
    };
    let status_changed = state
        .transactions
        .iter_mut()
        .find(|t| t.id == redeem_tx_id)
        .is_some_and(|tx| {
            if tx.status != target_status {
                tx.status = target_status;
                true
            } else {
                false
            }
        });
    if status_changed {
        state.normalize_proofs_for_persistence();
        if let Err(save_err) = state.save_encrypted(wallet_path, passphrase) {
            tracing::warn!("Failed to persist terminal status for redeem {redeem_tx_id}: {save_err:#}");
        }
    }

    result
}

// ─── Pay Invoice ────────────────────────────────────────────────────────────────

/// A BOLT11 melt quote pre-fetched while the user is on the Review screen.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct PrefetchedMeltQuote {
    pub quote_id: String,
    pub amount: u64,
    pub fee_reserve: u64,
}

/// Request a BOLT11 melt quote from a mint while warming its keyset/key caches in parallel.
/// Requires no wallet lock so it can run safely while the user reviews the invoice.
pub async fn prefetch_bolt11_melt_quote(mint_url: &str, invoice: &str) -> Result<PrefetchedMeltQuote> {
    let client = MintClient::new(mint_url);
    let (quote_res, _) = tokio::join!(
        async {
            let resp = client
                .http
                .post(format!("{}/v1/melt/quote/bolt11", client.url))
                .json(&serde_json::json!({ "request": invoice, "unit": "sat" }))
                .send()
                .await?;
            let qv: serde_json::Value = resp.json().await?;
            if let Some(err) = qv.get("error").or(qv.get("detail")).and_then(|v| v.as_str()) {
                return Err(anyhow!("{}: {}", client.url, err));
            }
            let quote_id = qv["quote"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or_else(|| anyhow!("{}: Missing melt quote ID", client.url))?
                .to_string();
            let amount = qv["amount"].as_u64().unwrap_or(0);
            let fee_reserve = qv["fee_reserve"].as_u64().unwrap_or(0);
            Ok(PrefetchedMeltQuote {
                quote_id,
                amount,
                fee_reserve,
            })
        },
        client.fetch_keysets_and_active_keyset(false),
    );
    quote_res
}

pub async fn pay_invoice(state: &mut WalletState, wallet_path: &PathBuf, passphrase: &str, invoice: &str, target_mint: Option<String>) -> Result<(u64, String)> {
    pay_invoice_capped(state, wallet_path, passphrase, invoice, target_mint, None, None).await
}

/// Check the reviewed debit before any proof swap, and persist a caller-supplied recovery ID.
pub async fn pay_invoice_capped(state: &mut WalletState, wallet_path: &PathBuf, passphrase: &str, invoice: &str, target_mint: Option<String>, max_total: Option<u64>, recovery_id: Option<String>) -> Result<(u64, String)> {
    pay_invoice_capped_with_recipient(state, wallet_path, passphrase, invoice, target_mint, max_total, recovery_id, None).await
}

/// Same as `pay_invoice_capped`, additionally storing an optional recipient label (e.g. Lightning Address / LNURL) on the persisted Melt record.
pub async fn pay_invoice_capped_with_recipient(state: &mut WalletState, wallet_path: &PathBuf, passphrase: &str, invoice: &str, target_mint: Option<String>, max_total: Option<u64>, recovery_id: Option<String>, recipient: Option<String>) -> Result<(u64, String)> {
    pay_invoice_with_prefetched_quote(state, wallet_path, passphrase, invoice, target_mint, max_total, recovery_id, recipient, None).await
}

/// Same as `pay_invoice_capped_with_recipient`, optionally reusing a melt quote that was
/// pre-fetched on the Review screen (and parallelizing melt quote + keyset/key fetches when not).
pub async fn pay_invoice_with_prefetched_quote(
    state: &mut WalletState,
    wallet_path: &PathBuf,
    passphrase: &str,
    invoice: &str,
    target_mint: Option<String>,
    max_total: Option<u64>,
    recovery_id: Option<String>,
    recipient: Option<String>,
    prefetched_quote: Option<PrefetchedMeltQuote>,
) -> Result<(u64, String)> {
    let mut selected_mint = None;
    let mut required_amt = 0;
    let mut fee_reserve = 0;
    let mut quote_id = String::new();
    let mut mint_errors = Vec::new();
    let mut prefetched_meta: Option<(Vec<crate::client::KeysetSummary>, crate::client::KeysetInfo)> = None;

    // Fast-path when target_mint is known (all UI sends): either reuse a pre-fetched quote
    // or run melt/quote + keysets + keys in parallel instead of 3 sequential HTTP round-trips.
    if let Some(ref m) = target_mint {
        let hub_client = MintClient::new(m);
        if let Some(pq) = prefetched_quote.filter(|q| !q.quote_id.is_empty()) {
            let balance: u64 = state.proofs.get(m).map(|v| v.iter().map(|p| p.amount).sum()).unwrap_or(0);
            if balance >= pq.amount + pq.fee_reserve {
                required_amt = pq.amount;
                fee_reserve = pq.fee_reserve;
                quote_id = pq.quote_id;
                selected_mint = Some(m.clone());
            } else {
                mint_errors.push(format!("{}: Insufficient balance (Have {}, Need {})", m, balance, pq.amount + pq.fee_reserve));
            }
        } else {
            let (quote_resp, meta_res) = tokio::join!(
                hub_client
                    .http
                    .post(format!("{}/v1/melt/quote/bolt11", hub_client.url))
                    .json(&serde_json::json!({ "request": invoice, "unit": "sat" }))
                    .send(),
                hub_client.fetch_keysets_and_active_keyset(max_total.is_some()),
            );

            if let Ok(meta) = meta_res {
                prefetched_meta = Some(meta);
            }

            if let Ok(resp) = quote_resp {
                if let Ok(qv) = resp.json::<serde_json::Value>().await {
                    if qv.get("error").is_none() && qv.get("detail").is_none() {
                        required_amt = qv["amount"].as_u64().unwrap_or(0);
                        fee_reserve = qv["fee_reserve"].as_u64().unwrap_or(0);
                        if let Some(q) = qv["quote"].as_str() {
                            quote_id = q.to_string();
                        }

                        let balance: u64 = state.proofs.get(m).map(|v| v.iter().map(|p| p.amount).sum()).unwrap_or(0);
                        if balance >= required_amt + fee_reserve {
                            selected_mint = Some(m.clone());
                        } else {
                            mint_errors.push(format!("{}: Insufficient balance (Have {}, Need {})", m, balance, required_amt + fee_reserve));
                        }
                    } else {
                        let err_msg = qv.get("error").or(qv.get("detail")).and_then(|v| v.as_str()).unwrap_or("Unknown error");
                        mint_errors.push(format!("{}: {}", m, err_msg));
                    }
                } else {
                    mint_errors.push(format!("{}: Invalid JSON response", m));
                }
            } else {
                mint_errors.push(format!("{}: Network error", m));
            }
        }
    } else {
        let invoice_sats = crate::invoice::parse_bolt11_sats(invoice)
            .ok()
            .flatten()
            .filter(|&s| s > 0);
        let mut funded: Vec<(String, u64)> = state
            .proofs
            .iter()
            .filter_map(|(mint, proofs)| {
                let bal: u64 = proofs.iter().map(|p| p.amount).sum();
                if let Some(min_sats) = invoice_sats {
                    if bal < min_sats {
                        mint_errors.push(format!(
                            "{}: Insufficient balance (Have {}, Need at least {})",
                            mint, bal, min_sats
                        ));
                        return None;
                    }
                } else if bal == 0 {
                    return None;
                }
                Some((mint.clone(), bal))
            })
            .collect();
        // Probe highest-balance mints first to avoid unnecessary quote RTTs on dust mints.
        funded.sort_by(|a, b| b.1.cmp(&a.1));
        let mints_to_check: Vec<String> = funded.into_iter().map(|(m, _)| m).collect();

        for mint in &mints_to_check {
            let client = MintClient::new(mint);
            let resp = client.http.post(format!("{}/v1/melt/quote/bolt11", client.url))
                .json(&serde_json::json!({ "request": invoice, "unit": "sat" })).send().await;

            if let Ok(resp) = resp {
                if let Ok(qv) = resp.json::<serde_json::Value>().await {
                    if qv.get("error").is_none() && qv.get("detail").is_none() {
                        required_amt = qv["amount"].as_u64().unwrap_or(0);
                        fee_reserve = qv["fee_reserve"].as_u64().unwrap_or(0);
                        if let Some(q) = qv["quote"].as_str() {
                            quote_id = q.to_string();
                        }

                        let balance: u64 = state.proofs.get(mint).map(|v| v.iter().map(|p| p.amount).sum()).unwrap_or(0);
                        if balance >= required_amt + fee_reserve {
                            selected_mint = Some(mint.clone());
                            break;
                        } else {
                            mint_errors.push(format!("{}: Insufficient balance (Have {}, Need {})", mint, balance, required_amt + fee_reserve));
                        }
                    } else {
                        let err_msg = qv.get("error").or(qv.get("detail")).and_then(|v| v.as_str()).unwrap_or("Unknown error");
                        mint_errors.push(format!("{}: {}", mint, err_msg));
                    }
                } else {
                    mint_errors.push(format!("{}: Invalid JSON response", mint));
                }
            } else {
                mint_errors.push(format!("{}: Network error", mint));
            }
        }
    }

    let hub_mint = selected_mint.ok_or_else(|| anyhow!("Payment failed.\n{}", mint_errors.join("\n")))?;
    let hub_client = MintClient::new(&hub_mint);
    let (all_hub_keysets, hub_keyset) = match prefetched_meta {
        Some(meta) => meta,
        None => hub_client.fetch_keysets_and_active_keyset(max_total.is_some()).await?,
    };

    // Determine active keyset input fee rate (ppk)
    let hub_fee_ppk = all_hub_keysets.iter()
        .find(|ks| ks.id == hub_keyset.id || (hub_keyset.id.len() < ks.id.len() && ks.id.starts_with(&hub_keyset.id)) || (ks.id.len() < hub_keyset.id.len() && hub_keyset.id.starts_with(&ks.id)))
        .map(|ks| ks.input_fee_ppk)
        .unwrap_or(0);

    // Calculate required melt proofs value including input fees for /v1/melt (NUT-05)
    let base_melt_needed = required_amt + fee_reserve;
    let mut total_melt_needed = base_melt_needed;
    let mut melt_input_fee = 0;
    if hub_fee_ppk > 0 {
        for _ in 0..3 {
            let denoms = ecash_core::types::split_into_powers_of_2(total_melt_needed);
            let fee_ppk_sum = denoms.len() as u64 * hub_fee_ppk;
            melt_input_fee = (fee_ppk_sum + 999) / 1000;
            total_melt_needed = base_melt_needed + melt_input_fee;
        }
    }

    // 1. Coin selection & pre-melt swap:
    // Only select proofs needed to cover total_melt_needed + swap input fees.
    // If an input proof fails verification (NUT-00/NUT-03 "Token not verified"),
    // swap_proofs automatically isolates and purges it, and we retry coin selection.
    let mut melt_proofs = Vec::new();
    for swap_attempt in 0..3 {
        let all_mint_proofs = state.proofs.get(&hub_mint)
            .ok_or_else(|| anyhow!("No proofs for mint {}", hub_mint))?
            .clone();

        if all_mint_proofs.is_empty() {
            return Err(anyhow!("No proofs found for mint {}", hub_mint));
        }

        let mut sorted_proofs: Vec<&Proof> = all_mint_proofs.iter().collect();
        sorted_proofs.sort_by_key(|p| p.amount);

        let mut selected_for_melt = Vec::new();
        let mut selected_total = 0u64;
        let mut fee_ppk_sum = 0u64;
        for p in sorted_proofs {
            fee_ppk_sum += crate::client::proof_input_fee_ppk(&p.id, &all_hub_keysets);
            selected_total += p.amount;
            selected_for_melt.push(p.clone());
            let swap_fee = if fee_ppk_sum > 0 { (fee_ppk_sum + 999) / 1000 } else { 0 };
            if selected_total >= total_melt_needed + swap_fee {
                break;
            }
        }

        let swap_fee = if fee_ppk_sum > 0 { (fee_ppk_sum + 999) / 1000 } else { 0 };
        let max_exact_fee = if all_hub_keysets.iter().all(|ks| ks.input_fee_ppk == 0) {
            0
        } else {
            melt_input_fee.saturating_add(2)
        };
        let direct_exact = select_exact_melt_proofs(
            &all_mint_proofs,
            base_melt_needed,
            &all_hub_keysets,
            max_exact_fee,
        )
        .filter(|(_, exact_fee)| {
            let exact_total = base_melt_needed.saturating_add(*exact_fee);
            let within_cap = max_total.map_or(true, |cap| exact_total <= cap);
            let not_more_expensive = selected_total < total_melt_needed + swap_fee
                || exact_total <= total_melt_needed.saturating_add(swap_fee);
            within_cap && not_more_expensive
        });

        // Fast-path: if an exact proof subset covers `base_melt_needed + input_fee(subset)` directly
        // without exceeding the cap or the swap path's cost, skip `/v1/swap` and its pre-swap save.
        if let Some((mut exact_proofs, exact_fee)) = direct_exact {
            enforce_melt_cap(base_melt_needed.saturating_add(exact_fee), 0, max_total)?;
            crate::p2pk::sign_p2pk_proofs(
                &mut exact_proofs,
                state.get_nostr_privkey(),
                crate::p2pk::current_unix_secs(),
            )?;
            let selected_secrets: std::collections::HashSet<String> =
                exact_proofs.iter().map(|p| p.secret.clone()).collect();
            if let Some(mint_proofs) = state.proofs.get_mut(&hub_mint) {
                mint_proofs.retain(|p| !selected_secrets.contains(&p.secret));
            }
            melt_proofs = exact_proofs;
            break;
        }

        if selected_total < total_melt_needed + swap_fee {
            return Err(anyhow!(
                "Insufficient balance on {}. Need {} sats (including {} sats mint fees), have {} sats",
                hub_mint, total_melt_needed + swap_fee, swap_fee + melt_input_fee, selected_total
            ));
        }

        enforce_melt_cap(total_melt_needed, swap_fee, max_total)?;

        // 2. If selected proofs exceed total_melt_needed + swap_fee, or if swap_fee > 0, swap to exact amounts and change.
        // This keeps the user's change safely in state.proofs, completely avoiding reliance
        // on NUT-08 melt change for the entire surplus (as many mints do not support NUT-08).
        let swap_res = if selected_total > total_melt_needed + swap_fee {
            let change_amount = selected_total - total_melt_needed - swap_fee;
            let desired_amounts = ecash_core::types::split_into_powers_of_2(total_melt_needed);
            let change_amounts = ecash_core::types::split_into_powers_of_2(change_amount);

            crate::swap::swap_proofs_uncommitted_with_precomputed(
                state,
                wallet_path,
                passphrase,
                &hub_mint,
                selected_for_melt,
                desired_amounts,
                change_amounts,
                None,
                crate::swap::SwapPrecomputed {
                    keyset: Some(hub_keyset.clone()),
                    all_keysets: Some(all_hub_keysets.clone()),
                    pre_reserved_derivation: None,
                },
            ).await
        } else if selected_total == total_melt_needed + swap_fee && swap_fee > 0 {
            let desired_amounts = ecash_core::types::split_into_powers_of_2(total_melt_needed);
            crate::swap::swap_proofs_uncommitted_with_precomputed(
                state,
                wallet_path,
                passphrase,
                &hub_mint,
                selected_for_melt,
                desired_amounts,
                vec![],
                None,
                crate::swap::SwapPrecomputed {
                    keyset: Some(hub_keyset.clone()),
                    all_keysets: Some(all_hub_keysets.clone()),
                    pre_reserved_derivation: None,
                },
            ).await
        } else {
            // Exact match with zero swap fee: sign any P2PK proofs before melting and remove
            // selected_for_melt in memory; persisted atomically with the Pending Melt tx below.
            crate::p2pk::sign_p2pk_proofs(
                &mut selected_for_melt,
                state.get_nostr_privkey(),
                crate::p2pk::current_unix_secs(),
            )?;
            let selected_secrets: std::collections::HashSet<String> =
                selected_for_melt.iter().map(|p| p.secret.clone()).collect();
            if let Some(mint_proofs) = state.proofs.get_mut(&hub_mint) {
                mint_proofs.retain(|p| !selected_secrets.contains(&p.secret));
            }
            Ok(selected_for_melt)
        };

        match swap_res {
            Ok(proofs) => {
                melt_proofs = proofs;
                break;
            }
            Err(e) => {
                let err_lower = e.to_string().to_lowercase();
                if (err_lower.contains("token not verified")
                    || err_lower.contains("not verified")
                    || err_lower.contains("already spent")
                    || err_lower.contains("purged"))
                    && swap_attempt < 2
                {
                    println!("[pay_invoice] Invalid/spent proof detected and purged. Retrying coin selection with remaining proofs (attempt {}/3)...", swap_attempt + 1);
                    continue;
                }
                return Err(e);
            }
        }
    }

    let max_proof_idx = state
        .proofs
        .values()
        .flat_map(|ps| ps.iter().map(|p| p.derivation_index))
        .max()
        .unwrap_or(0);
    if max_proof_idx > 0 && state.derivation_index <= max_proof_idx {
        state.derivation_index = max_proof_idx + 1;
    }

    let mut deriv = TokenDerivation::from_hex(&state.seed_hex)?;
    deriv.index = state.derivation_index;

    // 3. Prepare change outputs strictly for unused fee_reserve (if any)
    let max_change = fee_reserve;
    let change_denoms = generate_change_denoms(max_change);

    let mut sessions = Vec::new();
    let mut outputs = Vec::new();
    for &d in &change_denoms {
        let index = deriv.index;
        let sess = deriv.next_session();
        outputs.push(serde_json::json!({"amount": d, "id": hub_keyset.id, "B_": sess.b_prime_hex()}));
        sessions.push((d, sess, index));
    }

    state.derivation_index = deriv.index;

    let change_sessions_hex: Vec<String> = sessions
        .iter()
        .map(|(_, s, _)| s.secret.clone())
        .collect();

    let tx_id = recovery_id.unwrap_or_else(|| format!("tx_{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis()));
    let normalized_recipient = recipient
        .map(|r| r.trim().to_string())
        .filter(|r| !r.is_empty());
    let pending_tx = Transaction {
        id: tx_id.clone(),
        tx_type: TransactionType::Melt(MeltTransactionData {
            quote_id: quote_id.clone(),
            proofs: melt_proofs.clone(),
            change_outputs: outputs.clone(),
            change_blinding_sessions_hex: change_sessions_hex,
            invoice: (!invoice.trim().is_empty()).then(|| invoice.trim().to_string()),
            recipient: normalized_recipient,
        }),
        amount: required_amt,
        fee: fee_reserve,
        status: TransactionStatus::Pending,
        timestamp: std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs(),
        mint_url: hub_mint.clone(),
    };
    state.transactions.push(pending_tx);
    // Single atomic save commits removed inputs, swap change, updated derivation_index, and Pending Melt tx.
    state.normalize_proofs_for_persistence();
    state.save_encrypted(wallet_path, passphrase)?;

    let melt_result = hub_client.melt_tokens(
        &melt_proofs,
        invoice,
        Some(&quote_id),
        if outputs.is_empty() { None } else { Some(outputs) },
    ).await;

    let (paid, preimage, change_sigs) = match melt_result {
        Ok(res) => res,
        Err(e) => {
            let err_lower = e.to_string().to_lowercase();
            if err_lower.contains("already signed")
                || err_lower.contains("already been signed")
                || err_lower.contains("outputs already")
            {
                tracing::warn!("Melt change collision detected. Advancing derivation index.");
                state.derivation_index += 25;
            }

            let ys: Vec<String> = melt_proofs.iter().map(|p| {
                ecash_core::dhke::point_to_hex(&ecash_core::dhke::hash_to_curve(p.secret.as_bytes()))
            }).collect();
            
            let mut valid_proofs = Vec::new();
            let mut is_pending_at_mint = false;
            let mut check_state_succeeded = false;

            for attempt in 1..=4 {
                if attempt > 1 {
                    tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
                }
                if let Ok(states) = hub_client.check_state(&ys).await {
                    check_state_succeeded = true;
                    let mut unspent_found = Vec::new();
                    let mut any_pending = false;
                    for (p, y) in melt_proofs.iter().zip(ys.iter()) {
                        match states.get(y).map(|s| s.as_str()) {
                            Some("UNSPENT") => unspent_found.push(p.clone()),
                            Some("PENDING") => any_pending = true,
                            _ => {}
                        }
                    }
                    if unspent_found.len() == melt_proofs.len() {
                        valid_proofs = unspent_found;
                        is_pending_at_mint = false;
                        break;
                    }
                    if any_pending {
                        is_pending_at_mint = true;
                    } else if !unspent_found.is_empty() {
                        valid_proofs = unspent_found;
                        is_pending_at_mint = false;
                        break;
                    }
                }
            }

            let err_lower = e.to_string().to_lowercase();
            let rejected_unverified =
                err_lower.contains("token not verified") || err_lower.contains("not verified");
            let all_refunded = check_state_succeeded && valid_proofs.len() == melt_proofs.len();

            if rejected_unverified {
                println!("[pay_invoice] Melt rejected with 'Token not verified'. Purging unverified proofs instead of returning to wallet balance.");
            } else if !valid_proofs.is_empty() {
                println!("[pay_invoice] Safely returning {} verified UNSPENT proof(s) back to wallet.", valid_proofs.len());
                state.proofs.entry(hub_mint.clone()).or_default().extend(valid_proofs);
            } else if is_pending_at_mint {
                println!("[pay_invoice] Proofs are still PENDING at {}. Not re-adding locked proofs to spendable balance.", hub_mint);
            } else {
                println!("[pay_invoice] Proofs were reported as SPENT or unreachable at {}. Keeping transaction pending for reconciliation.", hub_mint);
            }

            // Always deduplicate to ensure no duplicate ghost proofs exist
            for (_, proofs) in state.proofs.iter_mut() {
                let mut seen = std::collections::HashSet::new();
                proofs.retain(|p| seen.insert(p.secret.clone()));
            }
            if let Some(tx) = state.transactions.iter_mut().find(|t| t.id == tx_id) {
                if rejected_unverified || all_refunded {
                    tx.status = TransactionStatus::Failed;
                } else {
                    // Proofs may still be PENDING, SPENT, or unreachable: keep Pending so reconciliation can settle/refund.
                    tx.status = TransactionStatus::Pending;
                }
            }
            state.normalize_proofs_for_persistence();
            if let Err(save_err) = state.save_encrypted(wallet_path, passphrase) {
                return Err(anyhow!(
                    "Payment failed: {}. Recovery state could not be saved: {save_err:#}",
                    e
                ));
            }
            return Err(anyhow!("Payment failed: {}", e));
        }
    };

    let mut keyset_cache: std::collections::HashMap<String, KeysetInfo> = std::collections::HashMap::new();
    keyset_cache.insert(hub_keyset.id.clone(), hub_keyset.clone());

    let mut new_proofs = Vec::new();
    for sig in change_sigs.iter() {
        if let (Some(amount), Some(c_prime_str)) = (sig["amount"].as_u64(), sig["C_"].as_str()) {
            let sig_id = sig["id"].as_str().unwrap_or(&hub_keyset.id).to_string();

            let keyset = if let Some(ks) = keyset_cache.get(&sig_id) {
                ks.clone()
            } else if let Ok(ks) = hub_client.fetch_keyset_by_id(&sig_id).await {
                keyset_cache.insert(sig_id.clone(), ks.clone());
                ks
            } else {
                continue;
            };

            if let (Ok(c_prime), Some(mint_pk_str)) = (point_from_hex(c_prime_str), keyset.keys.get(&amount)) {
                if let Ok(mint_pk) = point_from_hex(mint_pk_str) {
                    let dleq = parse_dleq(sig);
                    if let Ok((_, sess, index)) = match_and_remove_session(&mut sessions, amount, &mint_pk, &c_prime, dleq.as_ref()) {
                        let mut proof = sess.unblind(&c_prime, &mint_pk, amount, &sig_id, dleq);
                        proof.derivation_index = index;
                        new_proofs.push(proof);
                    }
                }
            }
        }
    }

    let change_total: u64 = new_proofs.iter().map(|p| p.amount).sum();
    let mut all_unpaid_refunded = false;
    if paid {
        if !new_proofs.is_empty() {
            state.proofs.entry(hub_mint.clone()).or_default().extend(new_proofs);
        }
    } else {
        let ys: Vec<String> = melt_proofs.iter().map(|p| {
            ecash_core::dhke::point_to_hex(&ecash_core::dhke::hash_to_curve(p.secret.as_bytes()))
        }).collect();
        let total_melt_proofs = melt_proofs.len();
        let mut unspent_proofs = Vec::new();
        if let Ok(states) = hub_client.check_state(&ys).await {
            for (p, y) in melt_proofs.into_iter().zip(ys.iter()) {
                if states.get(y).map(|s| s.as_str()) == Some("UNSPENT") {
                    unspent_proofs.push(p);
                }
            }
        }
        all_unpaid_refunded = total_melt_proofs > 0 && unspent_proofs.len() == total_melt_proofs;
        if !unspent_proofs.is_empty() {
            println!("[pay_invoice] Safely returning {} verified UNSPENT proof(s) back to wallet.", unspent_proofs.len());
            state.proofs.entry(hub_mint.clone()).or_default().extend(unspent_proofs);
        } else {
            println!("[pay_invoice] Proofs were reported as SPENT, PENDING, or unreachable by {}. Keeping transaction pending for reconciliation.", hub_mint);
        }
    }

    if let Some(tx) = state.transactions.iter_mut().find(|t| t.id == tx_id) {
        if paid {
            tx.fee = fee_reserve.saturating_sub(change_total);
            tx.status = TransactionStatus::Success;
        } else if all_unpaid_refunded {
            tx.status = TransactionStatus::Failed;
        } else {
            tx.status = TransactionStatus::Pending;
        }
    }

    state.normalize_proofs_for_persistence();
    let save_res = state.save_encrypted(wallet_path, passphrase);

    if !paid {
        let base_msg = if all_unpaid_refunded {
            "Lightning Network payment failed. The mint could not find a route or the invoice expired. Your funds have been refunded."
        } else {
            "Lightning Network payment is still pending or unconfirmed at the mint. Check History shortly; do not pay the invoice again."
        };
        if let Err(save_err) = save_res {
            return Err(anyhow!("{base_msg} Recovery state could not be saved: {save_err:#}"));
        }
        return Err(anyhow!("{base_msg}"));
    }
    save_res?;

    Ok((required_amt, preimage.unwrap_or_default()))
}
fn select_exact_melt_proofs(
    proofs: &[Proof],
    base_melt_needed: u64,
    all_keysets: &[crate::client::KeysetSummary],
    max_fee_search: u64,
) -> Option<(Vec<Proof>, u64)> {
    for extra_fee in 0..=max_fee_search {
        let Some(target) = base_melt_needed.checked_add(extra_fee) else {
            break;
        };
        if let Some(candidate) = crate::proof_selection::select_exact_proofs(proofs, target) {
            let input_fee = crate::client::calculate_input_fee(&candidate, all_keysets);
            if input_fee == extra_fee {
                return Some((candidate, input_fee));
            }
        }
    }
    None
}

fn enforce_melt_cap(amount: u64, swap_fee: u64, cap: Option<u64>) -> Result<()> {
    let total = amount.checked_add(swap_fee).ok_or_else(|| anyhow!("Melt total overflow"))?;
    if cap.is_some_and(|max| total > max) {
        return Err(anyhow!("Mint fees changed: {} sats exceeds the approved maximum. Request a new quote.", total));
    }
    Ok(())
}
#[cfg(test)]
mod capped_payment_tests {
    #[test]
    fn fees_cannot_exceed_reviewed_total() {
        assert!(super::enforce_melt_cap(100, 2, Some(102)).is_ok());
        assert!(super::enforce_melt_cap(100, 3, Some(102)).is_err());
        assert!(super::enforce_melt_cap(u64::MAX, 1, Some(u64::MAX)).is_err());
    }

    #[test]
    fn nut08_blank_change_outputs_cover_powers_of_two() {
        assert!(super::generate_change_denoms(0).is_empty());
        assert_eq!(super::generate_change_denoms(1), vec![0]);
        // 16 sats reserve needs 5 blank outputs (1+2+4+8 = 15 or 16)
        assert_eq!(super::generate_change_denoms(16), vec![0; 5]);
        // 1024 sats reserve needs 11 blank outputs (covers 1023 = 1+2+...+512 or 1024)
        assert_eq!(super::generate_change_denoms(1024), vec![0; 11]);
    }

    #[test]
    fn exact_melt_proof_selection_avoids_swap_for_zero_and_fee_mints() {
        let mk = |amount: u64, id: &str, idx: u64| ecash_core::types::Proof {
            amount,
            id: id.to_string(),
            secret: format!("sec-{amount}-{idx}"),
            c: format!("02{}", "11".repeat(32)),
            c_prime: None,
            b_prime: None,
            witness: None,
            dleq: None,
            derivation_index: idx,
        };
        let zero_ks = vec![crate::client::KeysetSummary {
            id: "00zero0000000000".into(),
            unit: "sat".into(),
            active: true,
            input_fee_ppk: 0,
        }];
        let proofs = vec![
            mk(1, "00zero0000000000", 1),
            mk(2, "00zero0000000000", 2),
            mk(4, "00zero0000000000", 3),
            mk(8, "00zero0000000000", 4),
            mk(64, "00zero0000000000", 5),
            mk(128, "00zero0000000000", 6),
        ];
        // Greedy smallest-first would select all 6 proofs (207 sats) and force a swap;
        // exact selection picks just [128] with 0 fee.
        let (picked, fee) = super::select_exact_melt_proofs(&proofs, 128, &zero_ks, 0).unwrap();
        assert_eq!(fee, 0);
        assert_eq!(picked.len(), 1);
        assert_eq!(picked[0].amount, 128);

        // Fee-bearing mint (100 ppk): 2 proofs -> 1 sat fee -> 128 + 1 = 129 covered by [128, 1].
        let fee_ks = vec![crate::client::KeysetSummary {
            id: "00fee00000000000".into(),
            unit: "sat".into(),
            active: true,
            input_fee_ppk: 100,
        }];
        let fee_proofs = vec![
            mk(1, "00fee00000000000", 1),
            mk(64, "00fee00000000000", 2),
            mk(128, "00fee00000000000", 3),
        ];
        let (picked_fee, fee) =
            super::select_exact_melt_proofs(&fee_proofs, 128, &fee_ks, 3).unwrap();
        assert_eq!(fee, 1);
        let sum: u64 = picked_fee.iter().map(|p| p.amount).sum();
        assert_eq!(sum, 129);

        // No exact subset -> returns None so swap fallback runs.
        assert!(super::select_exact_melt_proofs(&fee_proofs, 100, &fee_ks, 3).is_none());
    }
}
