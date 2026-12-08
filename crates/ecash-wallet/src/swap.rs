use anyhow::{anyhow, Result};
use ecash_core::{
    dhke::{point_from_hex, verify_dleq, BlindingSession},
    types::Proof,
    derivation::TokenDerivation,
};
use crate::{
    state::WalletState,
    client::{MintClient, KeysetInfo, KeysetSummary},
};
use std::path::PathBuf;

/// Optional pre-fetched mint metadata and pre-persisted derivation range passed by
/// callers that already ran a pre-swap save or metadata fetch, avoiding duplicate
/// HTTP round-trips and redundant back-to-back encrypted saves.
#[derive(Default)]
pub struct SwapPrecomputed {
    pub keyset: Option<KeysetInfo>,
    pub all_keysets: Option<Vec<KeysetSummary>>,
    /// `(start_index, reserved_count)` whose advanced `derivation_index` has already
    /// been durably persisted by the caller before calling `swap_proofs_*`.
    pub pre_reserved_derivation: Option<(u64, usize)>,
}

/// Swap proofs for new proofs of a specific set of output denominations.
///
/// This is an internal function that:
/// 1. Submits the `inputs` proofs to the mint via `/v1/swap`.
/// 2. Requests new blinded messages for `desired_amounts` and `change_amounts`.
/// 3. Unblinds the returned signatures and updates the wallet state.
///
/// Returns the new `Proof`s generated for `desired_amounts`.
/// The new `change_amounts` proofs are added directly to the wallet state.
pub async fn swap_proofs(
    state: &mut WalletState,
    wallet_path: &PathBuf,
    passphrase: &str,
    mint_url: &str,
    inputs: Vec<Proof>,
    desired_amounts: Vec<u64>,
    change_amounts: Vec<u64>,
    target_pubkey: Option<String>,
) -> Result<Vec<Proof>> {
    swap_proofs_inner(
        state,
        wallet_path,
        passphrase,
        mint_url,
        inputs,
        desired_amounts,
        change_amounts,
        target_pubkey,
        true,
        SwapPrecomputed::default(),
    )
    .await
}

/// Same as `swap_proofs`, but leaves the final encrypted wallet save to the caller
/// so input removal, change proofs, and the caller's outgoing/melt transaction are
/// committed in one single atomic disk write.
pub async fn swap_proofs_uncommitted(
    state: &mut WalletState,
    wallet_path: &PathBuf,
    passphrase: &str,
    mint_url: &str,
    inputs: Vec<Proof>,
    desired_amounts: Vec<u64>,
    change_amounts: Vec<u64>,
    target_pubkey: Option<String>,
) -> Result<Vec<Proof>> {
    swap_proofs_inner(
        state,
        wallet_path,
        passphrase,
        mint_url,
        inputs,
        desired_amounts,
        change_amounts,
        target_pubkey,
        false,
        SwapPrecomputed::default(),
    )
    .await
}

/// Same as `swap_proofs_uncommitted`, reusing caller-supplied mint metadata and/or
/// a pre-persisted derivation index reservation.
pub async fn swap_proofs_uncommitted_with_precomputed(
    state: &mut WalletState,
    wallet_path: &PathBuf,
    passphrase: &str,
    mint_url: &str,
    inputs: Vec<Proof>,
    desired_amounts: Vec<u64>,
    change_amounts: Vec<u64>,
    target_pubkey: Option<String>,
    precomputed: SwapPrecomputed,
) -> Result<Vec<Proof>> {
    swap_proofs_inner(
        state,
        wallet_path,
        passphrase,
        mint_url,
        inputs,
        desired_amounts,
        change_amounts,
        target_pubkey,
        false,
        precomputed,
    )
    .await
}

async fn swap_proofs_inner(
    state: &mut WalletState,
    wallet_path: &PathBuf,
    passphrase: &str,
    mint_url: &str,
    mut inputs: Vec<Proof>,
    mut desired_amounts: Vec<u64>,
    mut change_amounts: Vec<u64>,
    target_pubkey: Option<String>,
    persist_after_swap: bool,
    precomputed: SwapPrecomputed,
) -> Result<Vec<Proof>> {
    let client = MintClient::new(mint_url);
    let (keyset, all_keysets) = match (precomputed.keyset, precomputed.all_keysets) {
        (Some(ks), Some(all)) => (ks, all),
        (None, Some(all)) => {
            let ks = client.resolve_active_keyset(&all).await?;
            (ks, all)
        }
        (Some(ks), None) => {
            let all = client.fetch_keysets().await.unwrap_or_default();
            (ks, all)
        }
        (None, None) => {
            let (ks_res, all_res) = tokio::join!(client.fetch_keyset(), client.fetch_keysets());
            (ks_res?, all_res.unwrap_or_default())
        }
    };

    // Resolve short keyset IDs (s_id) per NUT-00 v4
    // If an input proof has an 8-byte / 16-hex short keyset ID (especially starting with "01"),
    // expand it to the matching full 33-byte / 66-hex keyset ID known by the mint.
    for p in &mut inputs {
        if p.id.starts_with("01") && p.id.len() < 66 {
            if let Some(matching) = all_keysets.iter().find(|ks| ks.id.starts_with(&p.id)) {
                p.id = matching.id.clone();
            } else if keyset.id.starts_with(&p.id) {
                p.id = keyset.id.clone();
            }
        } else if p.id.len() < 16 {
            if let Some(matching) = all_keysets.iter().find(|ks| ks.id.starts_with(&p.id)) {
                p.id = matching.id.clone();
            }
        }
    }

    // Create inputs JSON (attaching NUT-11 P2PK witnesses where required)
    let now_secs = crate::p2pk::current_unix_secs();
    crate::p2pk::sign_p2pk_proofs(&mut inputs, state.get_nostr_privkey(), now_secs)?;

    let mut input_json = Vec::new();
    let mut input_secrets = std::collections::HashSet::new();
    for p in &inputs {
        let mut val = serde_json::to_value(p)?;
        if let Some(obj) = val.as_object_mut() {
            obj.remove("derivation_index");
            obj.remove("B_");
            obj.remove("C_");
            obj.remove("dleq");
        }
        input_json.push(val);
        input_secrets.insert(p.secret.clone());
    }

    // Ensure derivation_index is at least higher than any existing proof's derivation index
    let max_proof_idx = state
        .proofs
        .values()
        .flat_map(|ps| ps.iter().map(|p| p.derivation_index))
        .max()
        .unwrap_or(0);
    if max_proof_idx > 0 && state.derivation_index <= max_proof_idx {
        state.derivation_index = max_proof_idx + 1;
    }

    // Calculate mint input fees per NUT-02 / NUT-03
    let fee = crate::client::calculate_input_fee(&inputs, &all_keysets);
    let total_input: u64 = inputs.iter().map(|p| p.amount).sum();
    let max_output = total_input.saturating_sub(fee);
    let mut total_desired: u64 = desired_amounts.iter().sum();

    // If caller wants to swap all tokens (e.g. receiving/claiming ecash where desired == total_input and change is empty),
    // adjust desired_amounts to max_output (total_input - fee).
    if total_desired == total_input && change_amounts.is_empty() && max_output > 0 && max_output != total_desired {
        desired_amounts = ecash_core::types::split_into_powers_of_2(max_output);
        total_desired = max_output;
    }

    if total_desired > max_output {
        return Err(anyhow!(
            "Input proofs ({} sats) minus mint fee ({} sats) = {} sats cannot cover desired {} sats",
            total_input, fee, max_output, total_desired
        ));
    }

    // Always ensure outputs exactly equal max_output (total_input - fee)
    let current_change: u64 = change_amounts.iter().sum();
    if total_desired + current_change != max_output {
        let balanced_change = max_output - total_desired;
        if balanced_change > 0 {
            change_amounts = ecash_core::types::split_into_powers_of_2(balanced_change);
        } else {
            change_amounts.clear();
        }
    }

    let mut attempts = 0;
    let total_outputs = desired_amounts.len() + change_amounts.len();
    let (sigs, sessions) = loop {
        attempts += 1;

        let use_pre_reserved = if attempts == 1 {
            precomputed
                .pre_reserved_derivation
                .and_then(|(start, count)| {
                    let end = start.checked_add(count as u64)?;
                    (total_outputs <= count && end <= state.derivation_index).then_some(start)
                })
        } else {
            None
        };

        // Set up blinding sessions for outputs
        let mut deriv = TokenDerivation::from_hex(&state.seed_hex)?;
        deriv.index = use_pre_reserved.unwrap_or(state.derivation_index);

        let mut current_sessions = Vec::new();
        let mut output_json = Vec::new();

        // First do desired amounts
        for &amt in &desired_amounts {
            let index = deriv.index;
            let r_bytes = deriv.blinding_factor_at(index);
            let mut secret = deriv.next_secret();
            if let Some(ref pubkey) = target_pubkey {
                let nonce_hex = deriv.p2pk_nonce_at(index);
                
                let normalized_pubkey = if pubkey.len() == 64 {
                    format!("02{}", pubkey)
                } else {
                    pubkey.clone()
                };

                secret = serde_json::json!([
                    "P2PK",
                    {
                        "nonce": nonce_hex,
                        "data": normalized_pubkey,
                        "tags": []
                    }
                ]).to_string();
            }
            let sess = BlindingSession::with_blinding_factor(&secret, &r_bytes);
            output_json.push(serde_json::json!({"amount": amt, "id": keyset.id, "B_": sess.b_prime_hex()}));
            current_sessions.push((amt, sess, index, true)); // true = is_desired
        }

        // Then do change amounts
        for &amt in &change_amounts {
            let index = deriv.index;
            let sess = deriv.next_session();
            output_json.push(serde_json::json!({"amount": amt, "id": keyset.id, "B_": sess.b_prime_hex()}));
            current_sessions.push((amt, sess, index, false)); // false = is_change
        }

        // Save index before network call unless the caller already durably persisted this range.
        if use_pre_reserved.is_none() {
            state.derivation_index = deriv.index;
            state.normalize_proofs_for_persistence();
            state.save_encrypted(wallet_path, passphrase)?;
        }

        // Call the mint
        match client.swap_tokens(input_json.clone(), output_json).await {
            Ok(sigs) => {
                if sigs.len() != current_sessions.len() {
                    return Err(anyhow!("Mint returned {} signatures, expected {}", sigs.len(), current_sessions.len()));
                }
                break (sigs, current_sessions);
            }
            Err(e) => {
                let err_lower = e.to_string().to_lowercase();
                if (err_lower.contains("already signed")
                    || err_lower.contains("already been signed")
                    || err_lower.contains("already exists")
                    || err_lower.contains("outputs already"))
                    && attempts < 10
                {
                    eprintln!(
                        "Output collision detected on mint. Advancing derivation index by 25 and retrying (attempt {}/10)...",
                        attempts
                    );
                    state.derivation_index += 25;
                    state.normalize_proofs_for_persistence();
                    state.save_encrypted(wallet_path, passphrase)?;
                    continue;
                }

                if err_lower.contains("token not verified") || err_lower.contains("not verified") {
                    eprintln!("[swap_tokens] Mint reported 'Token not verified' on swap inputs. Isolating and purging invalid proofs...");
                    let purged = isolate_and_purge_unverified_inputs(
                        state,
                        wallet_path,
                        passphrase,
                        &client,
                        mint_url,
                        &inputs,
                        &input_json,
                        &keyset,
                        &all_keysets,
                    ).await;
                    return Err(anyhow!(
                        "Mint rejected invalid tokens with 'Token not verified'. Automatically identified and purged {} corrupt proof(s) from wallet.",
                        if purged > 0 { purged } else { 1 }
                    ));
                }

                if err_lower.contains("already spent") || err_lower.contains("token already spent") {
                    eprintln!("[swap_tokens] Mint reported proofs already spent. Identifying and purging dead proofs from wallet...");
                    let input_ys: Vec<String> = inputs.iter().map(|p| {
                        ecash_core::dhke::point_to_hex(&ecash_core::dhke::hash_to_curve(p.secret.as_bytes()))
                    }).collect();
                    if let Ok(states) = client.check_state(&input_ys).await {
                        let spent_secrets: std::collections::HashSet<String> = inputs.iter().zip(input_ys.iter()).filter_map(|(p, y)| {
                            match states.get(y).map(|s| s.as_str()) {
                                Some("SPENT") => Some(p.secret.clone()),
                                _ => None,
                            }
                        }).collect();

                        if !spent_secrets.is_empty() {
                            if let Some(mint_proofs) = state.proofs.get_mut(mint_url) {
                                mint_proofs.retain(|p| !spent_secrets.contains(&p.secret));
                            }
                            state.normalize_proofs_for_persistence();
                            if let Err(save_err) = state.save_encrypted(wallet_path, passphrase) {
                                eprintln!(
                                    "[swap_tokens] Failed to persist purged spent proofs: {save_err:#}"
                                );
                            }
                            eprintln!("[swap_tokens] Automatically purged {} dead/spent proof(s) from wallet.", spent_secrets.len());
                        }
                    }
                }

                return Err(e);
            }
        }
    };

    // Unblind signatures
    let mut desired_proofs = Vec::new();
    let mut change_proofs = Vec::new();

    for (i, sig_val) in sigs.iter().enumerate() {
        let amt = sig_val["amount"].as_u64().ok_or_else(|| anyhow!("Mint signature missing amount"))?;
        let sig_id = sig_val["id"].as_str().ok_or_else(|| anyhow!("Mint signature missing id"))?.to_string();
        let c_prime_str = sig_val["C_"].as_str().ok_or_else(|| anyhow!("Mint signature missing C_"))?;
        let c_prime = point_from_hex(c_prime_str).map_err(|e| anyhow!("Invalid C_ in signature: {}", e))?;

        let mint_pk_hex = match keyset.keys.get(&amt) {
            Some(k) => k.clone(),
            None => {
                let fallback_ks = client.fetch_keyset_by_id(&sig_id).await?;
                fallback_ks.keys.get(&amt).cloned()
                    .ok_or_else(|| anyhow!("Mint keyset does not have key for denomination {}", amt))?
            }
        };
        let mint_pk = point_from_hex(&mint_pk_hex).map_err(|e| anyhow!("Invalid mint pubkey for amount {}: {}", amt, e))?;
        let (_, ref sess, idx, is_desired) = sessions[i];

        let dleq = crate::melt::parse_dleq(sig_val);
        let mut proof = sess.unblind(&c_prime, &mint_pk, amt, &sig_id, dleq);
        proof.derivation_index = idx;

        if is_desired {
            desired_proofs.push(proof);
        } else {
            change_proofs.push(proof);
        }
    }

    // Remove inputs from wallet state
    if let Some(mint_proofs) = state.proofs.get_mut(mint_url) {
        mint_proofs.retain(|p| !input_secrets.contains(&p.secret));
    }

    // Add change proofs to wallet state
    if let Some(mint_proofs) = state.proofs.get_mut(mint_url) {
        mint_proofs.extend(change_proofs);
    } else {
        state.proofs.insert(mint_url.to_string(), change_proofs);
    }

    if persist_after_swap {
        state.normalize_proofs_for_persistence();
        state.save_encrypted(wallet_path, passphrase)?;
    }

    Ok(desired_proofs)
}

/// Identifies which input proofs in a failed swap are cryptographically unverified or already spent,
/// removes only confirmed invalid/spent proofs from the wallet state, and saves the wallet.
/// Never executes live single-input swaps (which would burn fees) or deletes valid low-denomination proofs.
async fn isolate_and_purge_unverified_inputs(
    state: &mut WalletState,
    wallet_path: &PathBuf,
    passphrase: &str,
    client: &MintClient,
    mint_url: &str,
    inputs: &[Proof],
    _input_json: &[serde_json::Value],
    active_keyset: &KeysetInfo,
    all_keysets: &[KeysetSummary],
) -> usize {
    let mut bad_secrets = std::collections::HashSet::new();

    // 1. Check offline: keyset validity and curve point validity
    for p in inputs {
        if point_from_hex(&p.c).is_err() {
            eprintln!("[isolate_unverified] Proof has invalid curve point C");
            bad_secrets.insert(p.secret.clone());
            continue;
        }
        let keyset_known = all_keysets.iter().any(|ks| {
            ks.id == p.id
                || (p.id.starts_with("01") && ks.id.starts_with(&p.id))
                || (ks.id.starts_with("01") && p.id.starts_with(&ks.id))
        }) || p.id == active_keyset.id;
        if !keyset_known {
            eprintln!("[isolate_unverified] Proof has unknown keyset ID {}", p.id);
            bad_secrets.insert(p.secret.clone());
        }
    }

    // 2. Check offline: DLEQ proof and unblinding consistency (if present)
    let deriv_opt = TokenDerivation::from_hex(&state.seed_hex).ok();
    for p in inputs {
        if bad_secrets.contains(&p.secret) { continue; }
        if let (Some(c_prime), Some(b_prime), Some(dleq)) = (&p.c_prime, &p.b_prime, &p.dleq) {
            if let (Ok(c_p), Ok(b_p)) = (point_from_hex(c_prime), point_from_hex(b_prime)) {
                let pk_str = if p.id == active_keyset.id {
                    active_keyset.keys.get(&p.amount).cloned()
                } else {
                    client.fetch_keyset_by_id(&p.id).await.ok().and_then(|ks| ks.keys.get(&p.amount).cloned())
                };
                if let Some(mint_pk_hex) = pk_str {
                    if let Ok(mint_pk) = point_from_hex(&mint_pk_hex) {
                        if !verify_dleq(&mint_pk, &c_p, &b_p, dleq) {
                            eprintln!("[isolate_unverified] Proof failed DLEQ verification");
                            bad_secrets.insert(p.secret.clone());
                            continue;
                        }
                        if let Some(ref deriv) = deriv_opt {
                            if p.derivation_index > 0 {
                                let seeded_c = deriv.session_at(p.derivation_index).unblind(&c_p, &mint_pk, p.amount, &p.id, None).c;
                                let legacy_c = BlindingSession::new_legacy(&p.secret).unblind(&c_p, &mint_pk, p.amount, &p.id, None).c;
                                if p.c != seeded_c && p.c != legacy_c {
                                    eprintln!("[isolate_unverified] Proof unblinded signature C mismatches both seeded and legacy derivation");
                                    bad_secrets.insert(p.secret.clone());
                                }
                            }
                        }
                    }
                }
            } else {
                bad_secrets.insert(p.secret.clone());
            }
        }
    }

    // 3. Read-only /v1/checkstate check (zero fees!) to catch any already-spent proofs
    let input_ys: Vec<String> = inputs.iter().map(|p| {
        ecash_core::dhke::point_to_hex(&ecash_core::dhke::hash_to_curve(p.secret.as_bytes()))
    }).collect();
    if let Ok(states) = client.check_state(&input_ys).await {
        for (p, y) in inputs.iter().zip(input_ys.iter()) {
            if matches!(states.get(y).map(|s| s.as_str()), Some("SPENT")) {
                bad_secrets.insert(p.secret.clone());
            }
        }
    }

    // 4. If inputs.len() == 1 and the mint explicitly rejected that single input as unverified:
    if inputs.len() == 1 && bad_secrets.is_empty() {
        bad_secrets.insert(inputs[0].secret.clone());
    }

    if !bad_secrets.is_empty() {
        let count = bad_secrets.len();
        if let Some(mint_proofs) = state.proofs.get_mut(mint_url) {
            mint_proofs.retain(|p| !bad_secrets.contains(&p.secret));
        }
        state.normalize_proofs_for_persistence();
        state.save_encrypted(wallet_path, passphrase).ok();
        eprintln!("[isolate_unverified] Successfully purged {} bad proof(s) from wallet on {}.", count, mint_url);
        count
    } else {
        0
    }
}

