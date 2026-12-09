use ecash_core::dhke::{MintKeypair, BlindingSession, verify_dleq};

#[test]
fn test_core_dhke_full_lifecycle() {
    // 1. Mint generates a keypair
    let mint_key = MintKeypair::generate();
    let pubkey = mint_key.public_point();
    let keyset_id = mint_key.keyset_id();

    // 2. User generates a secret and blinding session
    let secret = "my-super-secret-token";
    let session = BlindingSession::new(secret);

    // 3. User sends B' to mint, mint blind signs and includes DLEQ
    let (c_prime, dleq) = mint_key.blind_sign_with_dleq(&session.b_prime);

    // 4. User unblinds to get the final proof
    let amount = 64;
    let proof = session.unblind(&c_prime, &pubkey, amount, &keyset_id, Some(dleq.clone()));

    // 5. Verify DLEQ locally
    let b_prime_hex = proof.b_prime.as_ref().unwrap();
    let b_prime = ecash_core::dhke::point_from_hex(b_prime_hex).unwrap();
    let is_dleq_valid = verify_dleq(&pubkey, &c_prime, &b_prime, &dleq);
    assert!(is_dleq_valid, "DLEQ verification failed");

    // 6. Mint verifies proof on redemption
    assert!(mint_key.verify_proof(&proof), "Mint rejected the unblinded proof");
}

#[test]
fn test_split_into_powers_of_2() {
    let amount = 13; // 8 + 4 + 1
    let denoms = ecash_core::types::split_into_powers_of_2(amount);
    assert_eq!(denoms, vec![1, 4, 8]);
}

#[test]
fn test_compact_codec_roundtrip() {
    use ecash_core::types::{PhysicalNote, PrivateNoteData, PublicNoteData, PublicTokenEntry, PublicProof, Dleq};
    use ecash_core::compact::{encode_full_note, decode_full_note};

    let note = PhysicalNote {
        amount_sats: 1024,
        mint_urls: vec!["https://mint.test".to_string()],
        serial: "TEST-1234".to_string(),
        validation_hash: "abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234".to_string(),
        block_height: 800000,
        fee_strategy: "dynamic".to_string(),
        public_data: PublicNoteData {
            entries: vec![
                PublicTokenEntry {
                    mint: "https://mint.test".to_string(),
                    proofs: vec![
                        PublicProof {
                            amount: 1024,
                            id: "0011223344556677".to_string(), // 8 bytes -> 16 hex chars
                            c: "020000000000000000000000000000000000000000000000000000000000000000".to_string(), // 33 bytes
                            c_prime: Some("030000000000000000000000000000000000000000000000000000000000000000".to_string()),
                            b_prime: Some("021111111111111111111111111111111111111111111111111111111111111111".to_string()),
                            y: Some("032222222222222222222222222222222222222222222222222222222222222222".to_string()),
                            dleq: Some(Dleq {
                                e: "3333333333333333333333333333333333333333333333333333333333333333".to_string(), // 32 bytes
                                s: "4444444444444444444444444444444444444444444444444444444444444444".to_string(), // 32 bytes
                            }),
                            witness: None,
                            derivation_index: 42,
                        }
                    ]
                }
            ],
            validation_hash: "abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234".to_string(),
            face_value_sats: 1024,
            p2pk_lock: None,
            issuer_attestation: None,
        },
        private_data: PrivateNoteData {
            master_seed_hex: "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff".to_string(), // 32 bytes
        },
    };

    let encoded = encode_full_note(&note).expect("Failed to encode note");
    let decoded = decode_full_note(&encoded).expect("Failed to decode note");

    assert_eq!(note.amount_sats, decoded.amount_sats);
    assert_eq!(note.serial, decoded.serial);
    assert_eq!(note.validation_hash, decoded.validation_hash);
    assert_eq!(note.block_height, decoded.block_height);
    assert_eq!(note.fee_strategy, decoded.fee_strategy);
    assert_eq!(note.mint_urls, decoded.mint_urls);
    assert_eq!(note.private_data.master_seed_hex, decoded.private_data.master_seed_hex);
    
    assert_eq!(note.public_data.entries.len(), decoded.public_data.entries.len());
    let entry_orig = &note.public_data.entries[0];
    let entry_dec = &decoded.public_data.entries[0];
    assert_eq!(entry_orig.mint, entry_dec.mint);
    assert_eq!(entry_orig.proofs[0].amount, entry_dec.proofs[0].amount);
    assert_eq!(entry_orig.proofs[0].id, entry_dec.proofs[0].id);
    assert_eq!(entry_orig.proofs[0].c, entry_dec.proofs[0].c);
    assert_eq!(entry_orig.proofs[0].dleq.as_ref().unwrap().e, entry_dec.proofs[0].dleq.as_ref().unwrap().e);
    assert_eq!(entry_orig.proofs[0].dleq.as_ref().unwrap().s, entry_dec.proofs[0].dleq.as_ref().unwrap().s);
    assert_eq!(entry_orig.proofs[0].derivation_index, entry_dec.proofs[0].derivation_index);
}

#[test]
fn test_seed_derived_blinding_vs_legacy_fallback() {
    use ecash_core::derivation::TokenDerivation;

    let seed_hex = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
    let mut deriv = TokenDerivation::from_hex(seed_hex).unwrap();
    let sess_new = deriv.next_session();
    assert_eq!(deriv.index, 1);

    // Knowing only `secret` must NOT allow computing `B'` of a seed-derived session
    let sess_legacy = BlindingSession::new_legacy(&sess_new.secret);
    assert_ne!(sess_new.b_prime_hex(), sess_legacy.b_prime_hex());

    // Roundtrip via to_session_hex() preserves the seed-derived blinding factor
    let roundtrip = BlindingSession::new(&sess_new.to_session_hex());
    assert_eq!(sess_new.b_prime_hex(), roundtrip.b_prime_hex());

    // Passing a plain secret without `:r_hex` falls back to legacy derivation
    let legacy_fallback = BlindingSession::new(&sess_new.secret);
    assert_eq!(sess_legacy.b_prime_hex(), legacy_fallback.b_prime_hex());
}

#[test]
fn test_compact_codec_v04_p2pk_roundtrip_and_v03_compat() {
    use ecash_core::compact::{decode_full_note, decode_public_data, encode_full_note, encode_public_data};
    use ecash_core::derivation::TokenDerivation;
    use ecash_core::p2pk::P2pkLock;
    use ecash_core::types::{Dleq, PhysicalNote, PrivateNoteData, PublicNoteData, PublicProof, PublicTokenEntry};

    let pk_a = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
    let pk_b = "027e7e9c42a91bfef19fa929e5fda1b72e0ebc1a4c1141673e2794234d86addf4e";
    let lock = P2pkLock {
        pubkey: pk_a.to_string(),
        extra_pubkeys: vec![],
        n_sigs: 1,
        locktime: Some(1_900_000_000),
        refund_pubkeys: vec![pk_b.to_string()],
    }
    .validated()
    .unwrap();

    let note_seed = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
    let deriv = TokenDerivation::from_hex(note_seed).unwrap();
    let p2pk_sess = deriv.p2pk_session_at(0, &lock);
    // Verify to_session_hex() + BlindingSession::new() roundtrip handles JSON colons safely
    let restored_sess = BlindingSession::new(&p2pk_sess.to_session_hex());
    assert_eq!(restored_sess.secret, p2pk_sess.secret);
    assert_eq!(restored_sess.b_prime_hex(), p2pk_sess.b_prime_hex());

    let proof = PublicProof {
        amount: 1024,
        id: "0011223344556677".to_string(),
        c: pk_a.to_string(),
        c_prime: Some(pk_b.to_string()),
        b_prime: Some(p2pk_sess.b_prime_hex()),
        y: Some(ecash_core::dhke::point_to_hex(&ecash_core::dhke::hash_to_curve(
            p2pk_sess.secret.as_bytes(),
        ))),
        dleq: Some(Dleq {
            e: "33".repeat(32),
            s: "44".repeat(32),
        }),
        witness: None,
        derivation_index: 0,
    };
    let entries = vec![PublicTokenEntry {
        mint: "https://mint.test".to_string(),
        proofs: vec![proof],
    }];
    let validation_hash = ecash_core::dhke::compute_note_validation_hash(&entries, Some(&lock));
    let note = PhysicalNote {
        amount_sats: 1024,
        mint_urls: vec!["https://mint.test".to_string()],
        serial: "P2PK-1234-5678".to_string(),
        validation_hash: validation_hash.clone(),
        block_height: 850_000,
        fee_strategy: "dynamic".to_string(),
        public_data: PublicNoteData {
            entries: entries.clone(),
            validation_hash: validation_hash.clone(),
            face_value_sats: 1024,
            p2pk_lock: Some(lock.clone()),
            issuer_attestation: None,
        },
        private_data: PrivateNoteData {
            master_seed_hex: note_seed.to_string(),
        },
    };

    let pub_bytes = encode_public_data(&note.public_data, note.amount_sats, note.block_height).unwrap();
    assert_eq!(pub_bytes[2], 0x04, "P2PK notes must encode with version 0x04");
    let dec_pub = decode_public_data(&pub_bytes).unwrap();
    assert_eq!(dec_pub.data.p2pk_lock.as_ref(), Some(&lock));

    let full_bytes = encode_full_note(&note).unwrap();
    let dec_full = decode_full_note(&full_bytes).unwrap();
    assert_eq!(dec_full.public_data.p2pk_lock.as_ref(), Some(&lock));
    assert_eq!(dec_full.validation_hash, validation_hash);

    // Unlocked note still encodes as v0x03 for backward compatibility
    let mut unlocked = note.public_data.clone();
    unlocked.p2pk_lock = None;
    let unlocked_bytes = encode_public_data(&unlocked, 1024, 850_000).unwrap();
    assert_eq!(unlocked_bytes[2], 0x03, "Unlocked notes must keep version 0x03");
}
