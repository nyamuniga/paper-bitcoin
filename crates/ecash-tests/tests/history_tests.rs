use ecash_wallet::history::check_transaction_status;
use ecash_wallet::WalletState;
use ecash_core::types::{Transaction, TransactionType, MeltTransactionData, TransactionStatus, Proof};
use wiremock::{Mock, MockServer, ResponseTemplate};
use wiremock::matchers::{method, path};
use serde_json::json;

#[tokio::test]
async fn test_check_melt_status_recovers_pending_failure() {
    let server = MockServer::start().await;

    // 1. Mock /v1/checkstate to return SPENT for the proof's actual Y point
    let proof_y = ecash_core::dhke::point_to_hex(&ecash_core::dhke::hash_to_curve(b"test"));
    Mock::given(method("POST"))
        .and(path("/v1/checkstate"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "states": [{"Y": proof_y, "state": "SPENT"}]
        })))
        .mount(&server)
        .await;

    // 2. Mock /v1/melt/quote/bolt11/test_quote to return UNPAID (mint failed to pay)
    Mock::given(method("GET"))
        .and(path("/v1/melt/quote/bolt11/test_quote"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "quote": "test_quote",
            "state": "UNPAID"
        })))
        .mount(&server)
        .await;

    let mut state = WalletState::new("00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff".to_string(), None);
    // Insert a pending transaction
    state.transactions.push(Transaction {
        id: "tx_123".to_string(),
        tx_type: TransactionType::Melt(MeltTransactionData {
            quote_id: "test_quote".to_string(),
            proofs: vec![Proof {
                amount: 100,
                id: "test".to_string(),
                secret: "test".to_string(),
                c: "test".to_string(),
                c_prime: None,
                b_prime: None,
                dleq: None,
                witness: None,
                derivation_index: 0,
            }],
            change_outputs: Vec::new(),
            change_blinding_sessions_hex: Vec::new(),
            invoice: None,
            recipient: None,
        }),
        amount: 100,
        fee: 5,
        status: TransactionStatus::Pending,
        timestamp: 0,
        mint_url: server.uri(),
    });

    let wallet_path = std::env::temp_dir().join(format!("test_wallet_history_{}.json", uuid::Uuid::new_v4()));
    
    // Simulate check_transaction_status
    let result = check_transaction_status(&mut state, &wallet_path, "pass", "tx_123").await.unwrap();
    
    // The proofs are spent, but invoice wasn't paid -> FailedMintError
    assert_eq!(result, TransactionStatus::FailedMintError);
    
    // Ensure proofs are NOT refunded (they are stuck at the mint)
    assert!(state.proofs.get(&server.uri()).is_none());
    
    let _ = std::fs::remove_file(wallet_path);
}

#[tokio::test]
async fn test_check_redeem_status_spent_marks_success() {
    let server = MockServer::start().await;

    Mock::given(method("POST"))
        .and(path("/v1/checkstate"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "states": [{"Y": "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798", "state": "SPENT"}]
        })))
        .mount(&server)
        .await;

    let mut state = WalletState::new("00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff".to_string(), None);
    let public_data = ecash_core::types::PublicNoteData {
        entries: vec![ecash_core::types::PublicTokenEntry {
            mint: server.uri(),
            proofs: vec![ecash_core::types::PublicProof {
                amount: 100,
                id: "test".to_string(),
                c: "test".to_string(),
                c_prime: None,
                b_prime: None,
                witness: None,
                dleq: None,
                y: Some("0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798".to_string()),
                derivation_index: 0,
            }],
        }],
        face_value_sats: 100,
        validation_hash: "hash123".to_string(),
        p2pk_lock: None,
        issuer_attestation: None,
    };

    state.transactions.push(Transaction {
        id: "tx_redeem_123".to_string(),
        tx_type: TransactionType::Redeem(ecash_core::types::RedeemTransactionData {
            public_data,
            master_seed_hex: "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff".to_string(),
            external_invoice: "lnbc1...".to_string(),
            claim_deferred: false,
            claimed_mints: Vec::new(),
            claimed_amount_sats: 0,
        }),
        amount: 100,
        fee: 0,
        status: TransactionStatus::Pending,
        timestamp: 0,
        mint_url: "Local Wallet".to_string(),
    });

    let wallet_path = std::env::temp_dir().join(format!("test_wallet_redeem_{}.json", uuid::Uuid::new_v4()));
    let result = check_transaction_status(&mut state, &wallet_path, "pass", "tx_redeem_123").await.unwrap();

    assert_eq!(result, TransactionStatus::Success);
    assert_eq!(state.transactions[0].status, TransactionStatus::Success);
    let _ = std::fs::remove_file(wallet_path);
}

#[tokio::test]
async fn test_check_redeem_status_unspent_marks_failed() {
    let server = MockServer::start().await;

    Mock::given(method("POST"))
        .and(path("/v1/checkstate"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "states": [{"Y": "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798", "state": "UNSPENT"}]
        })))
        .mount(&server)
        .await;

    let mut state = WalletState::new("00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff".to_string(), None);
    let public_data = ecash_core::types::PublicNoteData {
        entries: vec![ecash_core::types::PublicTokenEntry {
            mint: server.uri(),
            proofs: vec![ecash_core::types::PublicProof {
                amount: 100,
                id: "test".to_string(),
                c: "test".to_string(),
                c_prime: None,
                b_prime: None,
                witness: None,
                dleq: None,
                y: Some("0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798".to_string()),
                derivation_index: 0,
            }],
        }],
        face_value_sats: 100,
        validation_hash: "hash123".to_string(),
        p2pk_lock: None,
        issuer_attestation: None,
    };

    state.transactions.push(Transaction {
        id: "tx_redeem_456".to_string(),
        tx_type: TransactionType::Redeem(ecash_core::types::RedeemTransactionData {
            public_data,
            master_seed_hex: "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff".to_string(),
            external_invoice: "lnbc1...".to_string(),
            claim_deferred: false,
            claimed_mints: Vec::new(),
            claimed_amount_sats: 0,
        }),
        amount: 100,
        fee: 0,
        status: TransactionStatus::Pending,
        timestamp: 0,
        mint_url: "Local Wallet".to_string(),
    });

    let wallet_path = std::env::temp_dir().join(format!("test_wallet_redeem_{}.json", uuid::Uuid::new_v4()));
    let result = check_transaction_status(&mut state, &wallet_path, "pass", "tx_redeem_456").await.unwrap();

    assert_eq!(result, TransactionStatus::Failed);
    assert_eq!(state.transactions[0].status, TransactionStatus::Failed);
    let _ = std::fs::remove_file(wallet_path);
}

#[tokio::test]
async fn test_check_receive_lightning_expired_by_state() {
    let server = MockServer::start().await;

    Mock::given(method("GET"))
        .and(path("/v1/mint/quote/bolt11/test_quote_expired"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "quote": "test_quote_expired",
            "state": "EXPIRED"
        })))
        .mount(&server)
        .await;

    let mut state = WalletState::new("00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff".to_string(), None);
    state.transactions.push(Transaction {
        id: "tx_recv_ln_1".to_string(),
        tx_type: TransactionType::ReceiveLightning(ecash_core::types::ReceiveLightningTransactionData {
            quote_id: "test_quote_expired".to_string(),
            outputs: vec![],
            blinding_sessions_hex: vec![],
            invoice: None,
        }),
        amount: 500,
        fee: 0,
        status: TransactionStatus::Pending,
        timestamp: 1000,
        mint_url: server.uri(),
    });

    let wallet_path = std::env::temp_dir().join(format!("test_wallet_recv_ln_{}.json", uuid::Uuid::new_v4()));
    let result = check_transaction_status(&mut state, &wallet_path, "pass", "tx_recv_ln_1").await.unwrap();

    assert_eq!(result, TransactionStatus::Failed);
    assert_eq!(state.transactions[0].status, TransactionStatus::Failed);
    let _ = std::fs::remove_file(wallet_path);
}

#[tokio::test]
async fn test_check_receive_lightning_expired_by_expiry_timestamp() {
    let server = MockServer::start().await;

    Mock::given(method("GET"))
        .and(path("/v1/mint/quote/bolt11/test_quote_old_expiry"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "quote": "test_quote_old_expiry",
            "state": "UNPAID",
            "expiry": 100 // unix timestamp far in the past
        })))
        .mount(&server)
        .await;

    let mut state = WalletState::new("00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff".to_string(), None);
    state.transactions.push(Transaction {
        id: "tx_recv_ln_2".to_string(),
        tx_type: TransactionType::ReceiveLightning(ecash_core::types::ReceiveLightningTransactionData {
            quote_id: "test_quote_old_expiry".to_string(),
            outputs: vec![],
            blinding_sessions_hex: vec![],
            invoice: None,
        }),
        amount: 500,
        fee: 0,
        status: TransactionStatus::Pending,
        timestamp: 1000,
        mint_url: server.uri(),
    });

    let wallet_path = std::env::temp_dir().join(format!("test_wallet_recv_ln_2_{}.json", uuid::Uuid::new_v4()));
    let result = check_transaction_status(&mut state, &wallet_path, "pass", "tx_recv_ln_2").await.unwrap();

    assert_eq!(result, TransactionStatus::Failed);
    assert_eq!(state.transactions[0].status, TransactionStatus::Failed);
    let _ = std::fs::remove_file(wallet_path);
}

#[tokio::test]
async fn test_check_receive_lightning_expired_by_days_old() {
    let server = MockServer::start().await;

    // Mint returns UNPAID without explicit expiry
    Mock::given(method("GET"))
        .and(path("/v1/mint/quote/bolt11/test_quote_days_old"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "quote": "test_quote_days_old",
            "state": "UNPAID"
        })))
        .mount(&server)
        .await;

    let mut state = WalletState::new("00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff".to_string(), None);
    // Created 3 days ago (3 * 86400 = 259,200 seconds ago)
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs();
    let three_days_ago = now - 259_200;

    state.transactions.push(Transaction {
        id: "tx_recv_ln_3".to_string(),
        tx_type: TransactionType::ReceiveLightning(ecash_core::types::ReceiveLightningTransactionData {
            quote_id: "test_quote_days_old".to_string(),
            outputs: vec![],
            blinding_sessions_hex: vec![],
            invoice: None,
        }),
        amount: 500,
        fee: 0,
        status: TransactionStatus::Pending,
        timestamp: three_days_ago,
        mint_url: server.uri(),
    });

    let wallet_path = std::env::temp_dir().join(format!("test_wallet_recv_ln_3_{}.json", uuid::Uuid::new_v4()));
    let result = check_transaction_status(&mut state, &wallet_path, "pass", "tx_recv_ln_3").await.unwrap();

    assert_eq!(result, TransactionStatus::Failed);
    assert_eq!(state.transactions[0].status, TransactionStatus::Failed);
    let _ = std::fs::remove_file(wallet_path);
}


#[tokio::test]
async fn test_check_receive_lightning_400_quote_not_found_expires_after_grace() {
    let server = MockServer::start().await;

    Mock::given(method("GET"))
        .and(path("/v1/mint/quote/bolt11/quote_400_missing"))
        .respond_with(ResponseTemplate::new(400).set_body_json(json!({
            "detail": "Quote not found",
            "code": 20001
        })))
        .mount(&server)
        .await;

    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let mut state = WalletState::new("00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff".to_string(), None);
    state.transactions.push(Transaction {
        id: "tx_recv_400".to_string(),
        tx_type: TransactionType::ReceiveLightning(ecash_core::types::ReceiveLightningTransactionData {
            quote_id: "quote_400_missing".to_string(),
            outputs: vec![],
            blinding_sessions_hex: vec![],
            invoice: None,
        }),
        amount: 500,
        fee: 0,
        status: TransactionStatus::Pending,
        timestamp: now - 300,
        mint_url: server.uri(),
    });

    let wallet_path = std::env::temp_dir().join(format!("test_wallet_recv_400_{}.json", uuid::Uuid::new_v4()));
    let result = check_transaction_status(&mut state, &wallet_path, "pass", "tx_recv_400").await.unwrap();
    assert_eq!(result, TransactionStatus::Failed);
    let _ = std::fs::remove_file(wallet_path);
}

#[tokio::test]
async fn test_check_receive_lightning_normalizes_millisecond_expiry_and_preserves_429() {
    let server = MockServer::start().await;

    Mock::given(method("GET"))
        .and(path("/v1/mint/quote/bolt11/quote_ms_expiry"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "quote": "quote_ms_expiry",
            "state": "UNPAID",
            "expiry": 1_000_000_000_000u64
        })))
        .mount(&server)
        .await;

    Mock::given(method("GET"))
        .and(path("/v1/mint/quote/bolt11/quote_rate_limited"))
        .respond_with(ResponseTemplate::new(429).set_body_json(json!({
            "detail": "Too many requests"
        })))
        .mount(&server)
        .await;

    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let mut state = WalletState::new("00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff".to_string(), None);
    state.transactions.push(Transaction {
        id: "tx_ms_expiry".to_string(),
        tx_type: TransactionType::ReceiveLightning(ecash_core::types::ReceiveLightningTransactionData {
            quote_id: "quote_ms_expiry".to_string(),
            outputs: vec![],
            blinding_sessions_hex: vec![],
            invoice: None,
        }),
        amount: 500,
        fee: 0,
        status: TransactionStatus::Pending,
        timestamp: now,
        mint_url: server.uri(),
    });
    state.transactions.push(Transaction {
        id: "tx_rate_limited".to_string(),
        tx_type: TransactionType::ReceiveLightning(ecash_core::types::ReceiveLightningTransactionData {
            quote_id: "quote_rate_limited".to_string(),
            outputs: vec![],
            blinding_sessions_hex: vec![],
            invoice: None,
        }),
        amount: 500,
        fee: 0,
        status: TransactionStatus::Pending,
        timestamp: now - 7200,
        mint_url: server.uri(),
    });

    let wallet_path = std::env::temp_dir().join(format!("test_wallet_recv_ms_{}.json", uuid::Uuid::new_v4()));
    assert_eq!(
        check_transaction_status(&mut state, &wallet_path, "pass", "tx_ms_expiry").await.unwrap(),
        TransactionStatus::Failed
    );
    assert_eq!(
        check_transaction_status(&mut state, &wallet_path, "pass", "tx_rate_limited").await.unwrap(),
        TransactionStatus::Pending
    );
    let _ = std::fs::remove_file(wallet_path);
}

#[tokio::test]
async fn test_check_receive_lightning_unpaid_without_expiry_expires_after_one_hour() {
    let server = MockServer::start().await;

    Mock::given(method("GET"))
        .and(path("/v1/mint/quote/bolt11/quote_two_hours"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "quote": "quote_two_hours",
            "state": "UNPAID"
        })))
        .mount(&server)
        .await;

    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let mut state = WalletState::new("00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff".to_string(), None);
    state.transactions.push(Transaction {
        id: "tx_two_hours".to_string(),
        tx_type: TransactionType::ReceiveLightning(ecash_core::types::ReceiveLightningTransactionData {
            quote_id: "quote_two_hours".to_string(),
            outputs: vec![],
            blinding_sessions_hex: vec![],
            invoice: None,
        }),
        amount: 500,
        fee: 0,
        status: TransactionStatus::Pending,
        timestamp: now - 3700,
        mint_url: server.uri(),
    });

    let wallet_path = std::env::temp_dir().join(format!("test_wallet_recv_1h_{}.json", uuid::Uuid::new_v4()));
    assert_eq!(
        check_transaction_status(&mut state, &wallet_path, "pass", "tx_two_hours").await.unwrap(),
        TransactionStatus::Failed
    );
    let _ = std::fs::remove_file(wallet_path);
}

#[tokio::test]
async fn test_offline_pending_send_and_receive_ecash_stay_pending() {
    let server = MockServer::start().await;

    // Simulate mint outage / 500 on /v1/checkstate
    Mock::given(method("POST"))
        .and(path("/v1/checkstate"))
        .respond_with(ResponseTemplate::new(500))
        .mount(&server)
        .await;

    let mut state = WalletState::new(
        "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff".to_string(),
        None,
    );
    let dummy_proof = Proof {
        amount: 64,
        id: "00ad268c4d1f5826".to_string(),
        secret: "offline_test_secret".to_string(),
        c: "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798".to_string(),
        c_prime: None,
        b_prime: None,
        dleq: None,
        witness: None,
        derivation_index: 1,
    };
    let token_str =
        ecash_wallet::token::encode_token_v3(&server.uri(), &[dummy_proof.clone()], Some("sat"))
            .unwrap();

    state.transactions.push(Transaction {
        id: "tx_send_offline".to_string(),
        tx_type: TransactionType::Send(ecash_core::types::SendTransactionData {
            payment_request: None,
            token_string: token_str.clone(),
            proofs: vec![dummy_proof],
        }),
        amount: 64,
        fee: 0,
        status: TransactionStatus::Pending,
        timestamp: 1000,
        mint_url: server.uri(),
    });
    state.transactions.push(Transaction {
        id: "tx_recv_ecash_offline".to_string(),
        tx_type: TransactionType::ReceiveEcash(ecash_core::types::ReceiveEcashTransactionData {
            token_string: token_str,
            claim_deferred: false,
            invoice_id: None,
        }),
        amount: 64,
        fee: 0,
        status: TransactionStatus::Pending,
        timestamp: 1000,
        mint_url: server.uri(),
    });

    let wallet_path = std::env::temp_dir().join(format!(
        "test_wallet_offline_{}.json",
        uuid::Uuid::new_v4()
    ));

    assert!(check_transaction_status(&mut state, &wallet_path, "pass", "tx_send_offline")
        .await
        .is_err());
    assert_eq!(state.transactions[0].status, TransactionStatus::Pending);

    assert!(check_transaction_status(&mut state, &wallet_path, "pass", "tx_recv_ecash_offline")
        .await
        .is_err());
    assert_eq!(state.transactions[1].status, TransactionStatus::Pending);

    let _ = std::fs::remove_file(wallet_path);
}

#[tokio::test]
async fn test_pending_melt_stays_pending_and_paid_bool_settles_success() {
    let server = MockServer::start().await;
    let y_pending = ecash_core::dhke::point_to_hex(&ecash_core::dhke::hash_to_curve(b"melt_pending"));
    let y_paid = ecash_core::dhke::point_to_hex(&ecash_core::dhke::hash_to_curve(b"melt_paid"));

    Mock::given(method("POST"))
        .and(path("/v1/checkstate"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "states": [
                {"Y": y_pending, "state": "PENDING"},
                {"Y": y_paid, "state": "SPENT"}
            ]
        })))
        .mount(&server)
        .await;

    Mock::given(method("GET"))
        .and(path("/v1/melt/quote/bolt11/q_pending"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "quote": "q_pending",
            "state": "PENDING"
        })))
        .mount(&server)
        .await;

    Mock::given(method("GET"))
        .and(path("/v1/melt/quote/bolt11/q_paid_bool"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "quote": "q_paid_bool",
            "paid": true
        })))
        .mount(&server)
        .await;

    let mut state = WalletState::new(
        "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff".to_string(),
        None,
    );
    state.transactions.push(Transaction {
        id: "tx_melt_pending".to_string(),
        tx_type: TransactionType::Melt(MeltTransactionData {
            quote_id: "q_pending".to_string(),
            proofs: vec![Proof {
                amount: 100,
                id: "test".to_string(),
                secret: "melt_pending".to_string(),
                c: "test".to_string(),
                c_prime: None,
                b_prime: None,
                dleq: None,
                witness: None,
                derivation_index: 0,
            }],
            change_outputs: Vec::new(),
            change_blinding_sessions_hex: Vec::new(),
            invoice: None,
            recipient: None,
        }),
        amount: 100,
        fee: 2,
        status: TransactionStatus::Pending,
        timestamp: 0,
        mint_url: server.uri(),
    });
    state.transactions.push(Transaction {
        id: "tx_melt_paid_bool".to_string(),
        tx_type: TransactionType::Melt(MeltTransactionData {
            quote_id: "q_paid_bool".to_string(),
            proofs: vec![Proof {
                amount: 100,
                id: "test".to_string(),
                secret: "melt_paid".to_string(),
                c: "test".to_string(),
                c_prime: None,
                b_prime: None,
                dleq: None,
                witness: None,
                derivation_index: 0,
            }],
            change_outputs: Vec::new(),
            change_blinding_sessions_hex: Vec::new(),
            invoice: None,
            recipient: None,
        }),
        amount: 100,
        fee: 2,
        status: TransactionStatus::Pending,
        timestamp: 0,
        mint_url: server.uri(),
    });

    let wallet_path = std::env::temp_dir().join(format!(
        "test_wallet_melt_states_{}.json",
        uuid::Uuid::new_v4()
    ));

    let pending_res = check_transaction_status(&mut state, &wallet_path, "pass", "tx_melt_pending")
        .await
        .unwrap();
    assert_eq!(pending_res, TransactionStatus::Pending);
    assert_eq!(state.transactions[0].status, TransactionStatus::Pending);

    let paid_res = check_transaction_status(&mut state, &wallet_path, "pass", "tx_melt_paid_bool")
        .await
        .unwrap();
    assert_eq!(paid_res, TransactionStatus::Success);
    assert_eq!(state.transactions[1].status, TransactionStatus::Success);

    let _ = std::fs::remove_file(wallet_path);
}

#[tokio::test]
async fn test_receive_lightning_keyset_fetch_error_stays_pending_and_offline_old_quote_never_expires() {
    let server = MockServer::start().await;
    let sess = ecash_core::dhke::BlindingSession::new("0102030405060708090a0b0c0d0e0f10");
    let b_hex = sess.b_prime_hex();

    Mock::given(method("GET"))
        .and(path("/v1/mint/quote/bolt11/q_keyset_500"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "quote": "q_keyset_500",
            "state": "PAID"
        })))
        .mount(&server)
        .await;

    Mock::given(method("POST"))
        .and(path("/v1/mint/bolt11"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "signatures": [{
                "amount": 64,
                "id": "00missingkeyset",
                "C_": "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"
            }]
        })))
        .mount(&server)
        .await;

    Mock::given(method("GET"))
        .and(path("/v1/keys/00missingkeyset"))
        .respond_with(ResponseTemplate::new(500))
        .mount(&server)
        .await;

    let mut state = WalletState::new(
        "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff".to_string(),
        None,
    );
    state.transactions.push(Transaction {
        id: "tx_keyset_500".to_string(),
        tx_type: TransactionType::ReceiveLightning(
            ecash_core::types::ReceiveLightningTransactionData {
                quote_id: "q_keyset_500".to_string(),
                outputs: vec![json!({"amount": 64, "id": "00missingkeyset", "B_": b_hex})],
                blinding_sessions_hex: vec![sess.to_session_hex()],
                invoice: None,
            },
        ),
        amount: 64,
        fee: 0,
        status: TransactionStatus::Pending,
        timestamp: 1000,
        mint_url: server.uri(),
    });
    // Unreachable port simulating offline device with an >7-day-old quote
    state.transactions.push(Transaction {
        id: "tx_old_offline".to_string(),
        tx_type: TransactionType::ReceiveLightning(
            ecash_core::types::ReceiveLightningTransactionData {
                quote_id: "q_old_offline".to_string(),
                outputs: vec![],
                blinding_sessions_hex: vec![],
                invoice: None,
            },
        ),
        amount: 64,
        fee: 0,
        status: TransactionStatus::Pending,
        timestamp: 1,
        mint_url: "http://127.0.0.1:1".to_string(),
    });

    let wallet_path = std::env::temp_dir().join(format!(
        "test_wallet_keyset_500_{}.json",
        uuid::Uuid::new_v4()
    ));

    // Must return Err and keep Pending instead of marking Success with 0 proofs!
    assert!(check_transaction_status(&mut state, &wallet_path, "pass", "tx_keyset_500")
        .await
        .is_err());
    assert_eq!(state.transactions[0].status, TransactionStatus::Pending);

    // Offline old quote must stay Pending, never Expired/Failed!
    let offline_res = check_transaction_status(&mut state, &wallet_path, "pass", "tx_old_offline")
        .await
        .unwrap();
    assert_eq!(offline_res, TransactionStatus::Pending);
    assert_eq!(state.transactions[1].status, TransactionStatus::Pending);

    let _ = std::fs::remove_file(wallet_path);
}

#[tokio::test]
async fn test_receive_onchain_issued_quote_recovers_via_nut09_restore() {
    let server = MockServer::start().await;
    // With mint private key k = 1: K = G and C' = 1 * B' = B' (valid secp256k1 DHKE)
    let mint_pk_hex = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";

    let sess = ecash_core::dhke::BlindingSession::new("11223344556677889900aabbccddeeff");
    let b_hex = sess.b_prime_hex();
    let c_prime_hex = b_hex.clone();

    Mock::given(method("GET"))
        .and(path("/v1/mint/quote/bolt11/q_onchain_issued"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "quote": "q_onchain_issued",
            "state": "ISSUED"
        })))
        .mount(&server)
        .await;

    Mock::given(method("POST"))
        .and(path("/v1/mint/bolt11"))
        .respond_with(ResponseTemplate::new(400).set_body_json(json!({
            "detail": "Quote already issued",
            "code": 20002
        })))
        .mount(&server)
        .await;

    Mock::given(method("POST"))
        .and(path("/v1/restore"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "outputs": [{"amount": 64, "id": "00keyset1", "B_": b_hex}],
            "signatures": [{"amount": 64, "id": "00keyset1", "C_": c_prime_hex}]
        })))
        .mount(&server)
        .await;

    Mock::given(method("GET"))
        .and(path("/v1/keys/00keyset1"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "keysets": [{
                "id": "00keyset1",
                "unit": "sat",
                "keys": {"64": mint_pk_hex}
            }]
        })))
        .mount(&server)
        .await;

    let mut state = WalletState::new(
        "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff".to_string(),
        None,
    );
    state.transactions.push(Transaction {
        id: "tx_onchain_issued".to_string(),
        tx_type: TransactionType::ReceiveOnchain(
            ecash_core::types::ReceiveOnchainTransactionData {
                address: "bc1qexample".to_string(),
                txid: None,
                quote_id: Some("q_onchain_issued".to_string()),
                outputs: vec![json!({"amount": 64, "id": "00keyset1", "B_": b_hex})],
                blinding_sessions_hex: vec![sess.to_session_hex()],
            },
        ),
        amount: 64,
        fee: 0,
        status: TransactionStatus::Pending,
        timestamp: 1000,
        mint_url: server.uri(),
    });

    let wallet_path = std::env::temp_dir().join(format!(
        "test_wallet_onchain_restore_{}.json",
        uuid::Uuid::new_v4()
    ));

    let res = check_transaction_status(&mut state, &wallet_path, "pass", "tx_onchain_issued")
        .await
        .unwrap();
    assert_eq!(res, TransactionStatus::Success);
    assert_eq!(state.total_balance(), 64);

    let _ = std::fs::remove_file(wallet_path);
}

#[tokio::test]
async fn test_direct_issue_recovery_never_overwrites_wallet_seed_on_disk() {
    let server = MockServer::start().await;
    let wallet_seed = "1111111111111111111111111111111111111111111111111111111111111111";
    let note_seed = "2222222222222222222222222222222222222222222222222222222222222222";

    Mock::given(method("POST"))
        .and(path("/v1/checkstate"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "states": []
        })))
        .mount(&server)
        .await;

    Mock::given(method("GET"))
        .and(path("/v1/keys"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "keysets": [{
                "id": "00keyset1",
                "unit": "sat",
                "active": true,
                "keys": {"64": "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"}
            }]
        })))
        .mount(&server)
        .await;

    Mock::given(method("POST"))
        .and(path("/v1/restore"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "outputs": [],
            "signatures": []
        })))
        .mount(&server)
        .await;

    let mut state = WalletState::new(wallet_seed.to_string(), None);
    state.derivation_index = 42;
    state.transactions.push(Transaction {
        id: "tx_direct_issue_1".to_string(),
        tx_type: TransactionType::Issue(ecash_core::types::IssueTransactionData {
            note: None,
            allocations: vec![(server.uri(), 64)],
            hub_mint: "Direct Wallet Issue".to_string(),
            quote_id: "".to_string(),
            master_seed_hex: note_seed.to_string(),
            fee_strategy: "direct".to_string(),
            hub_blinding_sessions_hex: vec![],
            hub_outputs: vec![],
            child_quotes: vec![],
            p2pk_lock: None,
            batch_id: None,
        }),
        amount: 64,
        fee: 0,
        status: TransactionStatus::Pending,
        timestamp: 1000,
        mint_url: "Local Wallet".to_string(),
    });

    let wallet_path = std::env::temp_dir().join(format!(
        "test_wallet_seed_safe_{}.json",
        uuid::Uuid::new_v4()
    ));
    state.save_encrypted(&wallet_path, "pass").unwrap();

    let status = ecash_wallet::history::check_transaction_status_legacy(
        &mut state,
        &wallet_path,
        "pass",
        "tx_direct_issue_1",
    )
    .await
    .unwrap();
    assert_eq!(status, TransactionStatus::Failed);

    let reloaded = WalletState::load_encrypted(&wallet_path, "pass").unwrap();
    assert_eq!(reloaded.seed_hex, wallet_seed);
    assert_eq!(reloaded.derivation_index, 42);

    let _ = std::fs::remove_file(wallet_path);
}
