import assert from 'node:assert/strict';
import test from 'node:test';
import { formatPubkeyAsNpub } from '../src/services/noteP2pk.ts';
import { resolveIssuerTrust } from '../src/services/issuerTrust.ts';

const SAMPLE_XONLY = '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';

test('resolveIssuerTrust matches known contact by npub and marks trusted', () => {
  const npub = formatPubkeyAsNpub(SAMPLE_XONLY);
  const result = resolveIssuerTrust({
    status: 'valid',
    issuerPubkey: SAMPLE_XONLY,
    contacts: [{ name: 'Kigali Bitcoin Market', value: npub }],
  });
  assert.equal(result.tone, 'trusted');
  assert.equal(result.matchedName, 'Kigali Bitcoin Market');
  assert.equal(result.canTrust, false);
});

test('resolveIssuerTrust offers trust action for valid unknown issuer', () => {
  const result = resolveIssuerTrust({
    status: 'valid',
    issuerPubkey: SAMPLE_XONLY,
    contacts: [],
  });
  assert.equal(result.tone, 'signed');
  assert.equal(result.canTrust, true);
  assert.ok(result.npub?.startsWith('npub1'));
});

test('resolveIssuerTrust flags tampered invalid signature', () => {
  const result = resolveIssuerTrust({
    status: 'invalid',
    issuerPubkey: SAMPLE_XONLY,
    contacts: [],
  });
  assert.equal(result.tone, 'invalid');
  assert.equal(result.canTrust, false);
});

test('resolveIssuerTrust handles unattested notes cleanly', () => {
  const result = resolveIssuerTrust({
    status: 'none',
    issuerPubkey: null,
    contacts: [],
  });
  assert.equal(result.tone, 'none');
  assert.equal(result.canTrust, false);
});

test('resolveIssuerTrust recognizes own Nostr identity and omits Trust Issuer action', () => {
  const npub = formatPubkeyAsNpub(SAMPLE_XONLY);
  const byNpub = resolveIssuerTrust({
    status: 'valid',
    issuerPubkey: SAMPLE_XONLY,
    contacts: [],
    ownPubkeyOrNpub: npub,
  });
  assert.equal(byNpub.tone, 'trusted');
  assert.equal(byNpub.headline, 'Issued by You');
  assert.equal(byNpub.canTrust, false);

  const byHex = resolveIssuerTrust({
    status: 'valid',
    issuerPubkey: SAMPLE_XONLY,
    contacts: [],
    ownPubkeyOrNpub: SAMPLE_XONLY,
  });
  assert.equal(byHex.tone, 'trusted');
  assert.equal(byHex.canTrust, false);
});
