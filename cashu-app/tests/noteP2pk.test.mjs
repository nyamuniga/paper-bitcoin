import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildNoteP2pkLock,
  describeLockAuthorization,
  formatLocktimeDate,
  formatPubkeyAsNpub,
  formatShortPubkey,
  getUnsupportedNut11Mints,
  parseNoteP2pkPubkey,
} from '../src/services/noteP2pk.ts';

// NIP-19 official vector
const TEST_NPUB = 'npub10elfcs4fr0l0r8af98jlmgdh9c8tcxjvz9qkw038js35mp4dma8qzvjptg';
const TEST_XONLY = '7e7e9c42a91bfef19fa929e5fda1b72e0ebc1a4c1141673e2794234d86addf4e';
const TEST_COMPRESSED = `02${TEST_XONLY}`;
const ISSUER_XONLY = '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
const ISSUER_COMPRESSED = `02${ISSUER_XONLY}`;

test('parseNoteP2pkPubkey accepts npub, npub lightning address, nostr URI, 64-hex, and 66-hex', () => {
  assert.deepEqual(parseNoteP2pkPubkey(TEST_NPUB), {
    compressedHex: TEST_COMPRESSED,
    xonlyHex: TEST_XONLY,
  });
  assert.deepEqual(parseNoteP2pkPubkey(`nostr:${TEST_NPUB}`), {
    compressedHex: TEST_COMPRESSED,
    xonlyHex: TEST_XONLY,
  });
  assert.deepEqual(parseNoteP2pkPubkey(`${TEST_NPUB}@28waves.com`), {
    compressedHex: TEST_COMPRESSED,
    xonlyHex: TEST_XONLY,
  });
  assert.deepEqual(parseNoteP2pkPubkey(TEST_XONLY), {
    compressedHex: TEST_COMPRESSED,
    xonlyHex: TEST_XONLY,
  });
  assert.deepEqual(parseNoteP2pkPubkey(TEST_COMPRESSED), {
    compressedHex: TEST_COMPRESSED,
    xonlyHex: TEST_XONLY,
  });

  assert.equal(parseNoteP2pkPubkey(''), null);
  assert.equal(parseNoteP2pkPubkey('not-a-pubkey'), null);
  assert.equal(parseNoteP2pkPubkey(`04${TEST_XONLY}`), null);
});

test('buildNoteP2pkLock constructs unlocked, single-key, and locktime+refund wire payloads', () => {
  assert.deepEqual(
    buildNoteP2pkLock({
      enabled: false,
      recipientInput: '',
      refundEnabled: false,
      locktimePreset: '90d',
    }),
    { lock: null, error: null },
  );

  const single = buildNoteP2pkLock({
    enabled: true,
    recipientInput: TEST_NPUB,
    refundEnabled: false,
    locktimePreset: '90d',
  });
  assert.equal(single.error, null);
  assert.deepEqual(single.lock, {
    pubkey: TEST_COMPRESSED,
    n_sigs: 1,
  });

  const withRefund = buildNoteP2pkLock({
    enabled: true,
    recipientInput: TEST_NPUB,
    refundEnabled: true,
    locktimePreset: '30d',
    issuerNpubOrHex: ISSUER_XONLY,
    nowSecs: 1_700_000_000,
  });
  assert.equal(withRefund.error, null);
  assert.deepEqual(withRefund.lock, {
    pubkey: TEST_COMPRESSED,
    n_sigs: 1,
    locktime: 1_700_000_000 + 30 * 86_400,
    refund_pubkeys: [ISSUER_COMPRESSED],
  });

  const missingIssuer = buildNoteP2pkLock({
    enabled: true,
    recipientInput: TEST_NPUB,
    refundEnabled: true,
    locktimePreset: '90d',
    issuerNpubOrHex: null,
  });
  assert.equal(missingIssuer.lock, null);
  assert.ok(missingIssuer.error?.includes('Nostr key'));
});

test('getUnsupportedNut11Mints filters only explicitly unsupported mints', () => {
  const mints = ['https://a.mint', 'https://b.mint', 'https://c.mint'];
  assert.deepEqual(
    getUnsupportedNut11Mints(mints, {
      'https://a.mint': true,
      'https://b.mint': false,
    }),
    ['https://b.mint'],
  );
});

test('describeLockAuthorization matches all Rust P2pkAuthorizationStatus wire values', () => {
  const lock = {
    pubkey: TEST_COMPRESSED,
    n_sigs: 1,
    locktime: 1_893_456_000,
    refund_pubkeys: [ISSUER_COMPRESSED],
  };

  assert.equal(describeLockAuthorization('unlocked', null).canRedeem, true);
  assert.equal(describeLockAuthorization('authorized_recipient', lock).canRedeem, true);
  assert.equal(describeLockAuthorization('authorized_refund', lock).canRedeem, true);

  const lockedRefund = describeLockAuthorization('locked_until_refund', lock);
  assert.equal(lockedRefund.canRedeem, false);
  assert.ok(lockedRefund.headline.includes('2030-01-01 UTC'));

  assert.equal(describeLockAuthorization('unauthorized', lock).canRedeem, false);
  assert.equal(describeLockAuthorization('missing_key', lock).canRedeem, false);
  assert.equal(describeLockAuthorization('needs_cosigners', lock).canRedeem, false);

  assert.equal(formatPubkeyAsNpub(TEST_COMPRESSED), TEST_NPUB);
  assert.ok(formatShortPubkey(TEST_COMPRESSED).startsWith('npub1'));
  assert.equal(formatLocktimeDate(1_893_456_000), '2030-01-01 UTC');
});
