use ecash_core::{
    compact::{decode_public_data, encode_public_data},
    dhke::{point_from_hex, point_to_hex, MintKeypair},
    p2pk::{to_xonly_hex, P2pkLock},
};
use ecash_verifier::{OfflineVerifier, VerificationResult};
use ecash_wallet::{
    direct::{issue_direct_note_with_lock, redeem_direct_note},
    melt::{reconstruct_token, redeem_note},
    mint::{prepare_issue_multimint_note_with_lock, resume_issue_note, ReserveStrategy},
    p2pk::derive_xonly_pubkey,
    WalletState,
};
use k256::schnorr::signature::hazmat::PrehashVerifier;
use k256::sha2::{Digest, Sha256};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::{Arc, Mutex},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
};

const PASS: &str = "synthetic-p2pk-test-pass";
const ISSUER_PRIVKEY: &str = "1111111111111111111111111111111111111111111111111111111111111111";
const RECIPIENT_PRIVKEY: &str = "2222222222222222222222222222222222222222222222222222222222222222";
const STRANGER_PRIVKEY: &str = "3333333333333333333333333333333333333333333333333333333333333333";

struct MockMintState {
    keypair: MintKeypair,
    keyset_id: String,
    supports_nut11: bool,
    supports_nut15: bool,
    spent_ys: HashSet<String>,
    quote_counter: u64,
    melt_p2pk_verified: usize,
    swap_p2pk_verified: usize,
}

impl MockMintState {
    fn new(supports_nut11: bool, supports_nut15: bool) -> Self {
        let keypair = MintKeypair::generate();
        let keyset_id = keypair.keyset_id();
        Self {
            keypair,
            keyset_id,
            supports_nut11,
            supports_nut15,
            spent_ys: HashSet::new(),
            quote_counter: 0,
            melt_p2pk_verified: 0,
            swap_p2pk_verified: 0,
        }
    }

    fn pubkey_hex(&self) -> String {
        self.keypair.public_key_hex()
    }

    fn keysets_map(&self) -> HashMap<String, HashMap<u64, String>> {
        let mut keys = HashMap::new();
        let pk = self.pubkey_hex();
        for bit in 0..20 {
            keys.insert(1u64 << bit, pk.clone());
        }
        HashMap::from([(self.keyset_id.clone(), keys)])
    }

    fn verify_and_spend_inputs(&mut self, inputs: &[Value], is_melt: bool) -> Result<(), String> {
        let now = ecash_wallet::p2pk::current_unix_secs();
        let mut pending_ys = Vec::new();
        for inp in inputs {
            let secret = inp["secret"]
                .as_str()
                .ok_or_else(|| "missing secret".to_string())?;
            let c_hex = inp["C"].as_str().ok_or_else(|| "missing C".to_string())?;
            let y_pt = ecash_core::dhke::hash_to_curve(secret.as_bytes());
            let y_hex = point_to_hex(&y_pt);
            if self.spent_ys.contains(&y_hex) {
                return Err("Token already spent".to_string());
            }

            let proof = ecash_core::types::Proof {
                amount: inp["amount"].as_u64().unwrap_or(0),
                id: inp["id"].as_str().unwrap_or("").to_string(),
                secret: secret.to_string(),
                c: c_hex.to_string(),
                c_prime: None,
                b_prime: None,
                witness: inp.get("witness").cloned(),
                dleq: None,
                derivation_index: 0,
            };
            if !self.keypair.verify_proof(&proof) {
                return Err("Token not verified".to_string());
            }

            // Enforce NUT-11 P2PK witness verification if secret is P2PK
            if let Ok(sec_val) = serde_json::from_str::<Value>(secret) {
                if sec_val
                    .as_array()
                    .and_then(|a| a.first())
                    .and_then(|v| v.as_str())
                    == Some("P2PK")
                {
                    if !self.supports_nut11 {
                        return Err("NUT-11 unsupported".to_string());
                    }
                    let witness_str = inp
                        .get("witness")
                        .and_then(|w| w.as_str())
                        .ok_or_else(|| "Missing P2PK witness string".to_string())?;
                    let witness_json: Value = serde_json::from_str(witness_str)
                        .map_err(|_| "Invalid P2PK witness JSON".to_string())?;
                    let sigs = witness_json["signatures"]
                        .as_array()
                        .ok_or_else(|| "Missing witness signatures".to_string())?;
                    let payload = &sec_val[1];
                    let mut valid_keys = Vec::new();
                    if let Some(pk) = payload["data"].as_str() {
                        valid_keys.push(to_xonly_hex(pk));
                    }
                    let mut locktime: Option<u64> = None;
                    let mut refund_keys = Vec::new();
                    if let Some(tags) = payload["tags"].as_array() {
                        for t in tags {
                            if let Some(arr) = t.as_array() {
                                match arr.first().and_then(|v| v.as_str()) {
                                    Some("locktime") => {
                                        locktime = arr
                                            .get(1)
                                            .and_then(|v| v.as_str())
                                            .and_then(|s| s.parse().ok());
                                    }
                                    Some("refund") => {
                                        for rpk in &arr[1..] {
                                            if let Some(s) = rpk.as_str() {
                                                refund_keys.push(to_xonly_hex(s));
                                            }
                                        }
                                    }
                                    _ => {}
                                }
                            }
                        }
                    }
                    if locktime.is_some_and(|lt| now > lt) {
                        valid_keys.extend(refund_keys);
                    }

                    let msg_hash = Sha256::digest(secret.as_bytes());
                    let verified = sigs.iter().any(|sig_val| {
                        let Some(sig_hex) = sig_val.as_str() else {
                            return false;
                        };
                        let Ok(sig_bytes) = hex::decode(sig_hex) else {
                            return false;
                        };
                        let Ok(sig) = k256::schnorr::Signature::try_from(sig_bytes.as_slice())
                        else {
                            return false;
                        };
                        valid_keys.iter().any(|xk| {
                            let Ok(pk_bytes) = hex::decode(xk) else {
                                return false;
                            };
                            let Ok(pk_arr) = <[u8; 32]>::try_from(pk_bytes.as_slice()) else {
                                return false;
                            };
                            let Ok(vk) = k256::schnorr::VerifyingKey::from_bytes(&pk_arr.into())
                            else {
                                return false;
                            };
                            vk.verify_prehash(&msg_hash, &sig).is_ok()
                        })
                    });

                    if !verified {
                        return Err("Invalid P2PK Schnorr witness".to_string());
                    }
                    if is_melt {
                        self.melt_p2pk_verified += 1;
                    } else {
                        self.swap_p2pk_verified += 1;
                    }
                }
            }
            pending_ys.push(y_hex);
        }
        for y in pending_ys {
            self.spent_ys.insert(y);
        }
        Ok(())
    }

    fn sign_outputs(&self, outputs: &[Value]) -> Vec<Value> {
        outputs
            .iter()
            .filter_map(|out| {
                let amount = out["amount"].as_u64().unwrap_or(0);
                if amount == 0 {
                    return None;
                }
                let b_hex = out["B_"].as_str()?;
                let b_pt = point_from_hex(b_hex).ok()?;
                let (c_prime, dleq) = self.keypair.blind_sign_with_dleq(&b_pt);
                Some(json!({
                    "id": self.keyset_id,
                    "amount": amount,
                    "C_": point_to_hex(&c_prime),
                    "dleq": { "e": dleq.e, "s": dleq.s }
                }))
            })
            .collect()
    }
}

struct MockMintServer {
    url: String,
    state: Arc<Mutex<MockMintState>>,
}

impl MockMintServer {
    async fn start(supports_nut11: bool, supports_nut15: bool) -> Self {
        let state = Arc::new(Mutex::new(MockMintState::new(
            supports_nut11,
            supports_nut15,
        )));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let state_clone = state.clone();

        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let st = state_clone.clone();
                tokio::spawn(async move {
                    let _ = handle_http(stream, st).await;
                });
            }
        });

        Self {
            url: format!("http://127.0.0.1:{}", addr.port()),
            state,
        }
    }

    fn mint_wallet_proof(&self, amount: u64, secret: &str) -> ecash_core::types::Proof {
        let st = self.state.lock().unwrap();
        let sess = ecash_core::dhke::BlindingSession::new(secret);
        let (c_prime, dleq) = st.keypair.blind_sign_with_dleq(&sess.b_prime);
        sess.unblind(
            &c_prime,
            &st.keypair.public_point(),
            amount,
            &st.keyset_id,
            Some(dleq),
        )
    }
}

async fn handle_http(
    mut stream: tokio::net::TcpStream,
    state: Arc<Mutex<MockMintState>>,
) -> anyhow::Result<()> {
    let mut reader = BufReader::new(&mut stream);
    let mut request_line = String::new();
    if reader.read_line(&mut request_line).await? == 0 {
        return Ok(());
    }
    let parts: Vec<&str> = request_line.split_whitespace().collect();
    if parts.len() < 2 {
        return Ok(());
    }
    let method = parts[0];
    let path = parts[1];

    let mut content_length = 0usize;
    loop {
        let mut line = String::new();
        reader.read_line(&mut line).await?;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            if k.eq_ignore_ascii_case("content-length") {
                content_length = v.trim().parse().unwrap_or(0);
            }
        }
    }

    let mut body = vec![0u8; content_length];
    if content_length > 0 {
        reader.read_exact(&mut body).await?;
    }
    let body_json: Value = if body.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&body).unwrap_or(Value::Null)
    };

    let (status, resp_json) = {
        let mut st = state.lock().unwrap();
        if method == "GET" && path == "/v1/info" {
            let mut nuts = serde_json::Map::new();
            nuts.insert("11".to_string(), json!({ "supported": st.supports_nut11 }));
            if st.supports_nut15 {
                nuts.insert(
                    "15".to_string(),
                    json!({ "methods": [{ "method": "bolt11", "unit": "sat" }] }),
                );
            }
            (200, json!({ "name": "MockMint", "nuts": nuts }))
        } else if method == "GET" && (path == "/v1/keys" || path.starts_with("/v1/keys/")) {
            let mut keys = serde_json::Map::new();
            let pk = st.pubkey_hex();
            for bit in 0..20 {
                keys.insert((1u64 << bit).to_string(), Value::String(pk.clone()));
            }
            (
                200,
                json!({
                    "keysets": [{
                        "id": st.keyset_id,
                        "unit": "sat",
                        "active": true,
                        "keys": keys
                    }]
                }),
            )
        } else if method == "GET" && path == "/v1/keysets" {
            (
                200,
                json!({
                    "keysets": [{
                        "id": st.keyset_id,
                        "unit": "sat",
                        "active": true,
                        "input_fee_ppk": 0
                    }]
                }),
            )
        } else if method == "POST" && path == "/v1/mint/quote/bolt11" {
            st.quote_counter += 1;
            let amt = body_json["amount"].as_u64().unwrap_or(0);
            let qid = format!("mint_q_{}", st.quote_counter);
            (
                200,
                json!({
                    "quote": qid,
                    "request": format!("lnbc{}n1mockinvoice", amt * 10),
                    "state": "UNPAID",
                    "paid": false
                }),
            )
        } else if method == "GET" && path.starts_with("/v1/mint/quote/bolt11/") {
            let qid = path.trim_start_matches("/v1/mint/quote/bolt11/");
            (200, json!({ "quote": qid, "state": "PAID", "paid": true }))
        } else if method == "POST" && path == "/v1/mint/bolt11" {
            let outputs = body_json["outputs"].as_array().cloned().unwrap_or_default();
            let sigs = st.sign_outputs(&outputs);
            (200, json!({ "signatures": sigs }))
        } else if method == "POST" && path == "/v1/melt/quote/bolt11" {
            st.quote_counter += 1;
            let qid = format!("melt_q_{}", st.quote_counter);
            let req_str = body_json["request"].as_str().unwrap_or("");
            let amt = if let Some(msat) = body_json
                .get("options")
                .and_then(|o| o.get("mpp"))
                .and_then(|m| m.get("amount"))
                .and_then(|a| a.as_u64())
            {
                msat / 1000
            } else if let Some(rest) = req_str.strip_prefix("lnbc") {
                let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
                digits.parse::<u64>().unwrap_or(1000) / 10
            } else {
                100
            };
            (
                200,
                json!({
                    "quote": qid,
                    "amount": amt,
                    "fee_reserve": 1,
                    "state": "UNPAID",
                    "paid": false
                }),
            )
        } else if method == "POST" && path == "/v1/melt/bolt11" {
            let inputs = body_json["inputs"].as_array().cloned().unwrap_or_default();
            match st.verify_and_spend_inputs(&inputs, true) {
                Ok(()) => (
                    200,
                    json!({
                        "paid": true,
                        "state": "PAID",
                        "payment_preimage": "00".repeat(32),
                        "change": []
                    }),
                ),
                Err(err) => (400, json!({ "detail": err })),
            }
        } else if method == "POST" && path == "/v1/swap" {
            let inputs = body_json["inputs"].as_array().cloned().unwrap_or_default();
            let outputs = body_json["outputs"].as_array().cloned().unwrap_or_default();
            match st.verify_and_spend_inputs(&inputs, false) {
                Ok(()) => {
                    let sigs = st.sign_outputs(&outputs);
                    (200, json!({ "signatures": sigs }))
                }
                Err(err) => (400, json!({ "detail": err })),
            }
        } else if method == "POST" && path == "/v1/checkstate" {
            let ys = body_json["Ys"].as_array().cloned().unwrap_or_default();
            let states: Vec<Value> = ys
                .iter()
                .filter_map(|v| v.as_str())
                .map(|y| {
                    let s = if st.spent_ys.contains(y) {
                        "SPENT"
                    } else {
                        "UNSPENT"
                    };
                    json!({ "Y": y, "state": s })
                })
                .collect();
            (200, json!({ "states": states }))
        } else {
            (
                404,
                json!({ "detail": format!("unhandled {} {}", method, path) }),
            )
        }
    };

    let body_bytes = serde_json::to_vec(&resp_json)?;
    let header = format!(
        "HTTP/1.1 {} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        status,
        body_bytes.len()
    );
    stream.write_all(header.as_bytes()).await?;
    stream.write_all(&body_bytes).await?;
    stream.flush().await?;
    Ok(())
}

fn temp_wallet_path(label: &str) -> PathBuf {
    std::env::temp_dir().join(format!(
        "bitnotes-p2pk-{}-{}.json",
        label,
        rand::random::<u64>()
    ))
}

fn new_wallet(seed_byte: u8, nostr_privkey: Option<&str>) -> WalletState {
    let mut state = WalletState::new(hex::encode([seed_byte; 32]), None);
    if let Some(k) = nostr_privkey {
        state.set_default_nostr_key(k);
    }
    state
}

#[tokio::test]
async fn p2pk_issuance_rejects_when_any_mint_lacks_nut11() {
    let mint_ok = MockMintServer::start(true, true).await;
    let mint_no_p2pk = MockMintServer::start(false, true).await;

    let recipient_pk = format!("02{}", derive_xonly_pubkey(RECIPIENT_PRIVKEY).unwrap());
    let lock = P2pkLock::single(&recipient_pk).unwrap();

    let mut wallet = new_wallet(0x10, Some(ISSUER_PRIVKEY));
    let path = temp_wallet_path("nut11-gate");
    let allocs = [(mint_ok.url.as_str(), 64), (mint_no_p2pk.url.as_str(), 64)];

    let err = prepare_issue_multimint_note_with_lock(
        &mut wallet,
        &path,
        PASS,
        &allocs,
        ReserveStrategy::Static,
        Some(lock.clone()),
    )
    .await
    .unwrap_err();
    assert!(
        err.to_string().contains("NUT-11"),
        "expected NUT-11 rejection, got: {}",
        err
    );

    let err_direct = issue_direct_note_with_lock(&mut wallet, &path, PASS, &allocs, Some(lock))
        .await
        .unwrap_err();
    assert!(
        err_direct.to_string().contains("NUT-11"),
        "expected NUT-11 rejection on direct issue, got: {}",
        err_direct
    );
    let _ = std::fs::remove_file(path);
}

#[tokio::test]
async fn multimint_lightning_p2pk_note_verifies_offline_and_redeems_direct_and_mpp_and_legacy() {
    let recipient_pk = format!("02{}", derive_xonly_pubkey(RECIPIENT_PRIVKEY).unwrap());
    let lock = P2pkLock::single(&recipient_pk).unwrap();

    // 1. Direct Wallet Redemption of a 2-mint Lightning-funded P2PK note
    {
        let hub = MockMintServer::start(true, true).await;
        let child = MockMintServer::start(true, true).await;
        let mut issuer = new_wallet(0x21, Some(ISSUER_PRIVKEY));
        let issuer_path = temp_wallet_path("issuer-direct-redeem");
        let allocs = [(hub.url.as_str(), 64), (child.url.as_str(), 64)];

        let (tx_id, _, _, _) = prepare_issue_multimint_note_with_lock(
            &mut issuer,
            &issuer_path,
            PASS,
            &allocs,
            ReserveStrategy::Static,
            Some(lock.clone()),
        )
        .await
        .unwrap();
        let note = resume_issue_note(&mut issuer, &issuer_path, PASS, &tx_id)
            .await
            .unwrap();
        assert_eq!(note.public_data.p2pk_lock.as_ref(), Some(&lock));

        // Offline public QR verification succeeds for ANYONE without any private key
        let pub_bytes =
            encode_public_data(&note.public_data, note.amount_sats, note.block_height).unwrap();
        let decoded_pub = decode_public_data(&pub_bytes).unwrap();
        let mut verifier = OfflineVerifier::new();
        verifier.trust_mint(&hub.url, "Hub", hub.state.lock().unwrap().keysets_map());
        verifier.trust_mint(
            &child.url,
            "Child",
            child.state.lock().unwrap().keysets_map(),
        );
        match verifier.verify(&decoded_pub.data) {
            VerificationResult::Valid {
                face_value_sats,
                p2pk_lock,
                ..
            } => {
                assert_eq!(face_value_sats, 128);
                assert_eq!(p2pk_lock.as_ref(), Some(&lock));
            }
            other => panic!("Expected Valid offline verification, got {:?}", other),
        }

        // Stranger cannot redeem
        let mut stranger = new_wallet(0x22, Some(STRANGER_PRIVKEY));
        let stranger_path = temp_wallet_path("stranger");
        let err = redeem_direct_note(
            &mut stranger,
            &stranger_path,
            PASS,
            &note.public_data,
            &note.private_data.master_seed_hex,
        )
        .await
        .unwrap_err();
        assert!(err.to_string().contains("Cannot unlock P2PK note"));

        // Authorized recipient redeems directly into local wallet across both mints
        let mut recipient = new_wallet(0x23, Some(RECIPIENT_PRIVKEY));
        let recipient_path = temp_wallet_path("recipient-direct");
        let received = redeem_direct_note(
            &mut recipient,
            &recipient_path,
            PASS,
            &note.public_data,
            &note.private_data.master_seed_hex,
        )
        .await
        .unwrap();
        assert!(received >= 128);
        assert!(hub.state.lock().unwrap().swap_p2pk_verified > 0);
        assert!(child.state.lock().unwrap().swap_p2pk_verified > 0);

        let _ = std::fs::remove_file(issuer_path);
        let _ = std::fs::remove_file(stranger_path);
        let _ = std::fs::remove_file(recipient_path);
    }

    // 2. Lightning NUT-15 MPP Redemption of a 2-mint P2PK note
    {
        let hub = MockMintServer::start(true, true).await;
        let child = MockMintServer::start(true, true).await;
        let mut issuer = new_wallet(0x31, Some(ISSUER_PRIVKEY));
        let issuer_path = temp_wallet_path("issuer-mpp");
        let allocs = [(hub.url.as_str(), 64), (child.url.as_str(), 64)];

        let (tx_id, _, _, _) = prepare_issue_multimint_note_with_lock(
            &mut issuer,
            &issuer_path,
            PASS,
            &allocs,
            ReserveStrategy::Static,
            Some(lock.clone()),
        )
        .await
        .unwrap();
        let note = resume_issue_note(&mut issuer, &issuer_path, PASS, &tx_id)
            .await
            .unwrap();

        let mut recipient = new_wallet(0x32, Some(RECIPIENT_PRIVKEY));
        let recipient_path = temp_wallet_path("recipient-mpp");
        let paid = redeem_note(
            &mut recipient,
            &recipient_path,
            PASS,
            &note.public_data,
            &note.private_data.master_seed_hex,
            "lnbc1280n1externalinvoice",
        )
        .await
        .unwrap();
        assert!(paid >= 128);
        assert!(hub.state.lock().unwrap().melt_p2pk_verified > 0);
        assert!(child.state.lock().unwrap().melt_p2pk_verified > 0);

        let _ = std::fs::remove_file(issuer_path);
        let _ = std::fs::remove_file(recipient_path);
    }

    // 3. Lightning Legacy Consolidation Redemption (NUT-15 disabled) of a 2-mint P2PK note
    {
        let hub = MockMintServer::start(true, false).await;
        let child = MockMintServer::start(true, false).await;
        let mut issuer = new_wallet(0x41, Some(ISSUER_PRIVKEY));
        let issuer_path = temp_wallet_path("issuer-legacy");
        let allocs = [(hub.url.as_str(), 64), (child.url.as_str(), 64)];

        let (tx_id, _, _, _) = prepare_issue_multimint_note_with_lock(
            &mut issuer,
            &issuer_path,
            PASS,
            &allocs,
            ReserveStrategy::Static,
            Some(lock.clone()),
        )
        .await
        .unwrap();
        let note = resume_issue_note(&mut issuer, &issuer_path, PASS, &tx_id)
            .await
            .unwrap();

        let mut recipient = new_wallet(0x42, Some(RECIPIENT_PRIVKEY));
        let recipient_path = temp_wallet_path("recipient-legacy");
        let paid = redeem_note(
            &mut recipient,
            &recipient_path,
            PASS,
            &note.public_data,
            &note.private_data.master_seed_hex,
            "lnbc1280n1externalinvoice",
        )
        .await
        .unwrap();
        assert_eq!(paid, 128);
        assert!(child.state.lock().unwrap().melt_p2pk_verified > 0);

        let _ = std::fs::remove_file(issuer_path);
        let _ = std::fs::remove_file(recipient_path);
    }
}

#[tokio::test]
async fn direct_multimint_p2pk_note_enforces_locktime_and_allows_issuer_refund_after_expiry() {
    let mint_a = MockMintServer::start(true, true).await;
    let mint_b = MockMintServer::start(true, true).await;

    let issuer_pk = format!("02{}", derive_xonly_pubkey(ISSUER_PRIVKEY).unwrap());
    let recipient_pk = format!("02{}", derive_xonly_pubkey(RECIPIENT_PRIVKEY).unwrap());
    let now = ecash_wallet::p2pk::current_unix_secs();

    // Case A: locktime in the future -> issuer cannot reclaim yet
    let future_lock = P2pkLock {
        pubkey: recipient_pk.clone(),
        extra_pubkeys: vec![],
        n_sigs: 1,
        locktime: Some(now + 3600),
        refund_pubkeys: vec![issuer_pk.clone()],
    }
    .validated()
    .unwrap();

    let mut issuer = new_wallet(0x51, Some(ISSUER_PRIVKEY));
    issuer.credit_proofs(&mint_a.url, vec![mint_a.mint_wallet_proof(64, "seed-a-1")]);
    issuer.credit_proofs(&mint_b.url, vec![mint_b.mint_wallet_proof(64, "seed-b-1")]);
    let issuer_path = temp_wallet_path("direct-future-lock");

    let note_future = issue_direct_note_with_lock(
        &mut issuer,
        &issuer_path,
        PASS,
        &[(mint_a.url.as_str(), 64), (mint_b.url.as_str(), 64)],
        Some(future_lock),
    )
    .await
    .unwrap();

    let reconstructed = reconstruct_token(
        &note_future.public_data,
        &note_future.private_data.master_seed_hex,
    )
    .await
    .unwrap();
    assert_eq!(reconstructed.token.len(), 2);

    let reclaim_err = redeem_direct_note(
        &mut issuer,
        &issuer_path,
        PASS,
        &note_future.public_data,
        &note_future.private_data.master_seed_hex,
    )
    .await
    .unwrap_err();
    assert!(
        reclaim_err
            .to_string()
            .contains("Refund key is only valid after"),
        "expected locktime error, got: {}",
        reclaim_err
    );

    // Case B: locktime already elapsed -> issuer reclaims across both mints!
    let past_lock = P2pkLock {
        pubkey: recipient_pk,
        extra_pubkeys: vec![],
        n_sigs: 1,
        locktime: Some(now.saturating_sub(60)),
        refund_pubkeys: vec![issuer_pk],
    }
    .validated()
    .unwrap();

    issuer.credit_proofs(&mint_a.url, vec![mint_a.mint_wallet_proof(64, "seed-a-2")]);
    issuer.credit_proofs(&mint_b.url, vec![mint_b.mint_wallet_proof(64, "seed-b-2")]);

    let note_expired = issue_direct_note_with_lock(
        &mut issuer,
        &issuer_path,
        PASS,
        &[(mint_a.url.as_str(), 64), (mint_b.url.as_str(), 64)],
        Some(past_lock),
    )
    .await
    .unwrap();

    let reclaimed = redeem_direct_note(
        &mut issuer,
        &issuer_path,
        PASS,
        &note_expired.public_data,
        &note_expired.private_data.master_seed_hex,
    )
    .await
    .unwrap();
    assert_eq!(reclaimed, 128);
    assert!(mint_a.state.lock().unwrap().swap_p2pk_verified > 0);
    assert!(mint_b.state.lock().unwrap().swap_p2pk_verified > 0);

    let _ = std::fs::remove_file(issuer_path);
}
