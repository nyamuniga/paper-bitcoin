use ecash_encoder::generate_note_svg;
use ecash_core::types::{PhysicalNote, PublicNoteData, PrivateNoteData};

#[test]
fn test_encoder_generates_svg_without_panic() {
    let note = PhysicalNote {
        amount_sats: 1000,
        mint_urls: vec!["https://mint.example.com".to_string()],
        serial: "TEST-1234".to_string(),
        validation_hash: "abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234".to_string(),
        block_height: 800000,
        fee_strategy: "dynamic".to_string(),
        public_data: PublicNoteData {
            entries: vec![],
            validation_hash: "abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234".to_string(),
            face_value_sats: 1000,
            p2pk_lock: None,
            issuer_attestation: None,
        },
        private_data: PrivateNoteData {
            master_seed_hex: "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff".to_string(),
        },
    };

    let svg = generate_note_svg(&note).expect("SVG generation should succeed");
    
    // Check that important elements are in the SVG
    assert!(svg.contains("<svg"));
    assert!(svg.contains("TEST-1234")); // Serial
    assert!(svg.contains("1,000")); // Amount
    assert!(svg.contains("SATOSHIS")); // Unit
    assert!(svg.contains("abcd1234")); // Hash
}

#[test]
fn test_encoder_rejects_oversized_qr_payload_instead_of_silently_corrupting() {
    // 20 incompressible proofs exceed QR v40 capacity even at EcLevel::L.
    let mut rng_state: u64 = 0x1234_5678_9abc_def0;
    let mut next_hex_32 = || -> String {
        let mut h = String::with_capacity(64);
        for _ in 0..32 {
            rng_state = rng_state
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            h.push_str(&format!("{:02x}", ((rng_state >> 32) & 0xff) as u8));
        }
        h
    };
    let proofs: Vec<ecash_core::types::PublicProof> = (0..20)
        .map(|i| ecash_core::types::PublicProof {
            amount: 1 << (i % 12),
            id: "00ad268c4d1f5826".to_string(),
            c: format!("02{}", next_hex_32()),
            c_prime: Some(format!("02{}", next_hex_32())),
            b_prime: Some(format!("02{}", next_hex_32())),
            witness: None,
            dleq: Some(ecash_core::types::Dleq {
                e: next_hex_32(),
                s: next_hex_32(),
            }),
            y: Some(format!("02{}", next_hex_32())),
            derivation_index: i as u64,
        })
        .collect();

    let note = PhysicalNote {
        amount_sats: 10000,
        mint_urls: vec!["https://mint.example.com".to_string()],
        serial: "OVER-9999".to_string(),
        validation_hash: "abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234"
            .to_string(),
        block_height: 800000,
        fee_strategy: "direct".to_string(),
        public_data: PublicNoteData {
            entries: vec![ecash_core::types::PublicTokenEntry {
                mint: "https://mint.example.com".to_string(),
                proofs,
            }],
            validation_hash: "abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234"
                .to_string(),
            face_value_sats: 10000,
            p2pk_lock: None,
            issuer_attestation: None,
        },
        private_data: PrivateNoteData {
            master_seed_hex: "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff"
                .to_string(),
        },
    };

    let err = generate_note_svg(&note).expect_err("oversized note must return Err");
    assert!(matches!(err, ecash_core::compact::EncodeError::PayloadTooLarge));
}

#[test]
fn test_encoder_renders_p2pk_locked_note_metadata() {
    use ecash_core::p2pk::P2pkLock;

    let pk_a = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
    let pk_b = "027e7e9c42a91bfef19fa929e5fda1b72e0ebc1a4c1141673e2794234d86addf4e";
    let lock = P2pkLock {
        pubkey: pk_a.into(),
        extra_pubkeys: vec![],
        n_sigs: 1,
        locktime: Some(1_893_456_000), // 2030-01-01 UTC
        refund_pubkeys: vec![pk_b.into()],
    }
    .validated()
    .unwrap();

    let note = PhysicalNote {
        amount_sats: 2100,
        mint_urls: vec!["https://mint.example.com".to_string()],
        serial: "LOCK-2100-ABCD".to_string(),
        validation_hash: "abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234".to_string(),
        block_height: 850000,
        fee_strategy: "dynamic".to_string(),
        public_data: PublicNoteData {
            entries: vec![],
            validation_hash: "abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234".to_string(),
            face_value_sats: 2100,
            p2pk_lock: Some(lock),
            issuer_attestation: None,
        },
        private_data: PrivateNoteData {
            master_seed_hex: "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff".to_string(),
        },
    };

    let svg = generate_note_svg(&note).expect("P2PK SVG generation should succeed");
    assert!(svg.contains("P2PK LOCKED NOTE"));
    assert!(svg.contains("P2PK LOCKED TO"));
    assert!(svg.contains("REFUND AFTER"));
    assert!(svg.contains("2030-01-01 UTC"));
    assert!(svg.contains("REQUIRES AUTHORIZED KEY TO REDEEM"));
}
