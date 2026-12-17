import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PaymentRequest } from '@cashu/cashu-ts';
import { bech32m } from 'bech32';
import cbor from 'cbor-sync';
import { extractCashuToken, parseCashuRequest, selectRequestMint } from '../src/services/cashuRequests.ts';

const request = new PaymentRequest(undefined, 'order-1', 100, 'sat', ['https://mint.example'], 'Coffee');

test('extracts raw, prefixed and Cashu.me URL tokens without opening URLs', () => {
  for (const input of ['cashuBabc', 'cashu:cashuBabc', 'cashu://cashuBabc', 'https://cashu.me/#token=cashuBabc', 'https://cashu.me/?token=cashuBabc']) {
    assert.equal(extractCashuToken(input), 'cashuBabc');
  }
  assert.throws(() => extractCashuToken('https://example.com/'));
  assert.throws(() => extractCashuToken('cashuBabc other text'));
});

test('decodes NUT-18 and unified Numo requests', () => {
  for (const value of [request.toEncodedCreqA(), `bitcoin:?creq=${encodeURIComponent(request.toEncodedCreqB())}&lightning=lnbc1ignored`]) {
    const parsed = parseCashuRequest(value);
    assert.equal(parsed.amount, 100);
    assert.equal(parsed.id, 'order-1');
    assert.equal(parsed.description, 'Coffee');
    assert.equal(selectRequestMint(parsed, { 'https://mint.example/': 150 }, 'https://other.example'), 'https://mint.example/');
  }
});

test('decodes the uppercase CREQ parameter emitted by current Numo', () => {
  const raw = `BITCOIN:?LIGHTNING=LNBC1IGNORED&CREQ=${encodeURIComponent(request.toEncodedCreqB().toUpperCase())}`;
  const parsed = parseCashuRequest(raw);
  assert.equal(parsed.amount, 100);
  assert.equal(parsed.id, 'order-1');
});

test('rejects ambiguous unified requests instead of picking a payment silently', () => {
  assert.throws(() => parseCashuRequest(`bitcoin:?creq=${request.toEncodedCreqA()}&CREQ=${request.toEncodedCreqB()}`), /multiple/i);
});

test('accepts the Cashu.me request builder shape with null optional fields', () => {
  const raw = { i: 'native-wallet-order', a: 100, u: 'sat', s: null, d: null };
  const encoded = 'creqA' + cbor.encode(raw).toString('base64url');
  const parsed = parseCashuRequest(encoded);
  assert.equal(parsed.amount, 100);
  assert.equal(parsed.id, 'native-wallet-order');
  assert.equal(selectRequestMint(parsed, { 'https://mint.example': 150 }, 'https://mint.example'), 'https://mint.example');
});

test('accepts legacy creq1 TLV encoding used by merchant apps', () => {
  const decoded = bech32m.decode(request.toEncodedCreqB(), 10000);
  const legacy = bech32m.encode('creq', decoded.words, 10000);
  assert.equal(parseCashuRequest(legacy).amount, 100);
});

test('rejects unsupported unit, lock tags, Lightning-only and malformed requests', () => {
  assert.throws(() => parseCashuRequest('lnbc1invoice'), /Cashu/);
  assert.throws(() => parseCashuRequest(new PaymentRequest(undefined, undefined, 1, 'usd').toEncodedCreqA()), /sat/);
  assert.throws(() => parseCashuRequest(new PaymentRequest(undefined, undefined, 1, 'sat', undefined, undefined, false, { kind: 'P2PK', data: '02' + '11'.repeat(32), tags: [['locktime', '123']] }).toEncodedCreqA()), /condition/);
  assert.throws(() => parseCashuRequest('creqAbroken'));
  assert.throws(() => parseCashuRequest(new PaymentRequest(undefined, undefined, 0, 'sat').toEncodedCreqA()), /amount/);
});

test('does not silently select a mint outside a strict merchant list', () => {
  const parsed = parseCashuRequest(request.toEncodedCreqA());
  assert.throws(() => selectRequestMint(parsed, { 'https://other.example': 1000 }, 'https://other.example'), /accepted mint/);
});

test('rejects payment method conditions the installed SDK would silently drop', () => {
  const raw = { a: 100, u: 'sat', sm: [{ mn: 'onchain', mf: 50 }] };
  const encoded = 'creqA' + cbor.encode(raw).toString('base64url');
  assert.throws(() => parseCashuRequest(encoded), /unsupported payment conditions/);
});

test('accepts plain P2PK requests and rejects invalid curve points', () => {
  const key = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
  const encoded = new PaymentRequest(undefined, 'locked-order', 10, 'sat', undefined, undefined, true, {kind: 'P2PK', data: key}).toEncodedCreqA();
  assert.equal(parseCashuRequest(encoded).pubkey, key);
  const invalid = new PaymentRequest(undefined, 'bad-key', 10, 'sat', undefined, undefined, true, {kind: 'P2PK', data: '02' + 'ff'.repeat(32)}).toEncodedCreqA();
  assert.throws(() => parseCashuRequest(invalid), /public key/);
});

test('rejects hostile CBOR sizes and nesting before decoder allocation', () => {
  const encoded = bytes => 'creqA' + Buffer.from(bytes).toString('base64url');
  assert.throws(() => parseCashuRequest(encoded([0x5a, 255, 255, 255, 255])), /Truncated/);
  assert.throws(() => parseCashuRequest(encoded([0x9a, 255, 255, 255, 255])), /Truncated/);
  assert.throws(() => parseCashuRequest(encoded([...Array(40).fill(0x81), 0])), /nested/);
  assert.throws(() => parseCashuRequest(encoded([0xbf])), /encoding/);
  assert.throws(() => parseCashuRequest(encoded([0xa0, 0])), /Trailing/);
});

test('recognizes QR Cashu requests before Bitcoin routing and validates Nostr delivery', async () => {
  const { isCashuRequest, qrRequestTransport, paymentRequestKey } = await import('../src/services/cashuRequests.ts');
  const { nip19, generateSecretKey, getPublicKey } = await import('nostr-tools');
  const target = nip19.nprofileEncode({ pubkey: getPublicKey(generateSecretKey()), relays: ['wss://relay.example'] });
  const qr = new PaymentRequest([{ type: 'nostr', target, tags: [['n', '17']] }], 'order-1', 100, 'sat', ['https://mint.example'], 'Coffee').toEncodedCreqA();
  for (const raw of [qr, `cashu:${qr}`, `bitcoin:?CREQ=${encodeURIComponent(qr)}`]) assert.equal(isCashuRequest(raw), true);
  assert.equal(isCashuRequest('bitcoin:bc1example'), false);
  assert.equal(isCashuRequest('cashuBtoken'), false);
  assert.deepEqual(qrRequestTransport(parseCashuRequest(qr)).relays, ['wss://relay.example']);
  assert.equal(paymentRequestKey(parseCashuRequest(qr)), paymentRequestKey(parseCashuRequest(request.toEncodedCreqA())));
  assert.throws(() => qrRequestTransport(parseCashuRequest(request.toEncodedCreqA())), /delivery/i);
  const localTarget = nip19.nprofileEncode({ pubkey: getPublicKey(generateSecretKey()), relays: ['ws://localhost:8080'] });
  const bad = new PaymentRequest([{ type: 'nostr', target: localTarget, tags: [['n','17']] }], 'x', 1, 'sat').toEncodedCreqA();
  assert.throws(() => qrRequestTransport(parseCashuRequest(bad)), /relay/i);
});

test('qrRequestTransport caches validated transports defensively and invalidates on encoded change', async () => {
  const { qrRequestTransport } = await import('../src/services/cashuRequests.ts');
  const { nip19, generateSecretKey, getPublicKey } = await import('nostr-tools');
  const pk1 = getPublicKey(generateSecretKey());
  const pk2 = getPublicKey(generateSecretKey());
  const qr1 = new PaymentRequest(
    [{ type: 'nostr', target: nip19.nprofileEncode({ pubkey: pk1, relays: ['wss://r1.example'] }), tags: [['n', '17']] }],
    'order-cache-1',
    50,
    'sat',
  ).toEncodedCreqA();
  const qr2 = new PaymentRequest(
    [{ type: 'nostr', target: nip19.nprofileEncode({ pubkey: pk2, relays: ['wss://r2.example'] }), tags: [['n', '17']] }],
    'order-cache-2',
    50,
    'sat',
  ).toEncodedCreqA();

  const parsed = parseCashuRequest(qr1);
  const first = qrRequestTransport(parsed);
  first.relays.push('wss://mutated.example');
  const second = qrRequestTransport(parsed);
  assert.deepEqual(second, { pubkey: pk1, relays: ['wss://r1.example'] });

  // Mutating encoded on the same object must bypass the cached entry.
  parsed.encoded = qr2;
  assert.deepEqual(qrRequestTransport(parsed), { pubkey: pk2, relays: ['wss://r2.example'] });
});

test('accepts empty-amount Cashu requests, binds user-chosen amounts, and still rejects explicit zero', async () => {
  const {
    parseFlexibleCashuRequest,
    withRequestAmount,
    selectFlexibleRequestMint,
    qrRequestTransport,
  } = await import('../src/services/cashuRequests.ts');
  const { createOpenCashuRequest, decryptOpenCashuPayment } = await import('../src/services/ecashInvoice.ts');
  const { generateSecretKey, getPublicKey } = await import('nostr-tools');
  const { wrapEvent } = await import('nostr-tools/nip17');

  const receiverSecret = generateSecretKey();
  const receiverPubkey = getPublicKey(receiverSecret);
  const openQr = createOpenCashuRequest('https://mint.example', receiverPubkey, ['wss://relay.example']);

  // Strict parser still requires an amount, while flexible parser accepts omitted amount
  assert.throws(() => parseCashuRequest(openQr), /amount/);
  const flex = parseFlexibleCashuRequest(openQr);
  assert.equal(flex.amount, null);
  assert.deepEqual(flex.mints, ['https://mint.example']);
  assert.deepEqual(qrRequestTransport(flex), { pubkey: receiverPubkey, relays: ['wss://relay.example'] });

  // Explicit zero amount must STILL fail even in flexible parser
  const explicitZero = new PaymentRequest(undefined, undefined, 0, 'sat').toEncodedCreqA();
  assert.throws(() => parseFlexibleCashuRequest(explicitZero), /amount/);

  // Selecting mint and binding user-chosen amount preserves transport
  const selection = selectFlexibleRequestMint(
    flex,
    { 'https://other.example': 5000, 'https://mint.example/': 800 },
    'https://other.example',
  );
  assert.equal(selection.mint, 'https://mint.example/');
  const fixed = withRequestAmount(flex, 250);
  assert.equal(fixed.amount, 250);
  assert.deepEqual(qrRequestTransport(fixed), { pubkey: receiverPubkey, relays: ['wss://relay.example'] });
  assert.throws(() => withRequestAmount(flex, 0), /amount/);

  // End-to-end NIP-17 payment decryption for open amountless request
  const senderSecret = generateSecretKey();
  const payload = JSON.stringify({
    mint: 'https://mint.example',
    unit: 'sat',
    proofs: [{ id: '009a1f293253e41e', amount: 250, secret: 's-open-1', C: '02' + 'ab'.repeat(32) }],
  });
  const wrap = wrapEvent(senderSecret, { publicKey: receiverPubkey }, payload);
  const decrypted = decryptOpenCashuPayment(wrap, receiverSecret, ['https://mint.example/'], receiverPubkey);
  assert.equal(decrypted.amount, 250);
  assert.equal(decrypted.mint, 'https://mint.example');
  assert.equal(decrypted.token.startsWith('cashuA') || decrypted.token.startsWith('cashuB'), true);

  // Wrong mint must be rejected
  assert.throws(
    () => decryptOpenCashuPayment(wrap, receiverSecret, ['https://different.example'], receiverPubkey),
    /mint not accepted/i,
  );
});
