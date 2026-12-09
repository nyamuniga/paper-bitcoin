import assert from 'node:assert/strict';
import test from 'node:test';
import { formatPubkeyAsNpub } from '../src/services/noteP2pk.ts';
import { resolveIssuerTrust } from '../src/services/issuerTrust.ts';

const SAMPLE_XONLY = '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';

test('resolveIssuerTrust matches known contact by npub or npub@domain offline', () => {
  const npub = formatPubkeyAsNpub(SAMPLE_XONLY);
  const byNpub = resolveIssuerTrust({
    status: 'valid',
    issuerPubkey: SAMPLE_XONLY,
    contacts: [{ name: 'Kigali Bitcoin Market', value: npub }],
  });
  assert.equal(byNpub.tone, 'trusted');
  assert.equal(byNpub.headline, 'Issued by Kigali Bitcoin Market');
  assert.equal(byNpub.matchedName, 'Kigali Bitcoin Market');

  const byNpubLn = resolveIssuerTrust({
    status: 'valid',
    issuerPubkey: SAMPLE_XONLY,
    contacts: [{ name: 'Kigali Booth', value: `${npub}@bit-notes.com` }],
  });
  assert.equal(byNpubLn.tone, 'trusted');
  assert.equal(byNpubLn.headline, 'Issued by Kigali Booth');
  assert.equal(byNpubLn.lightningAddress, `${npub}@bit-notes.com`);
});

test('resolveIssuerTrust matches resolved Lightning Address to saved contact', () => {
  const result = resolveIssuerTrust({
    status: 'valid',
    issuerPubkey: SAMPLE_XONLY,
    contacts: [{ name: 'Kigali Market', value: 'kigali@bit-notes.com' }],
    resolvedLightningAddress: 'kigali@bit-notes.com',
  });
  assert.equal(result.tone, 'trusted');
  assert.equal(result.headline, 'Issued by Kigali Market');
  assert.equal(result.detail, 'Verified · kigali@bit-notes.com');
  assert.equal(result.lightningAddress, 'kigali@bit-notes.com');
});

test('resolveIssuerTrust displays resolved Lightning Address normalized to bit-notes.com', () => {
  const result = resolveIssuerTrust({
    status: 'valid',
    issuerPubkey: SAMPLE_XONLY,
    contacts: [],
    resolvedLightningAddress: 'bob@npubx.cash',
  });
  assert.equal(result.tone, 'signed');
  assert.equal(result.headline, 'Issued by bob@bit-notes.com');
  assert.equal(result.detail, 'Cryptographic issuer signature verified.');
  assert.equal(result.lightningAddress, 'bob@bit-notes.com');
  assert.equal(result.canTrust, true);
});

test('resolveIssuerTrust falls back to short npub when offline/unresolved without trust prompt', () => {
  const result = resolveIssuerTrust({
    status: 'valid',
    issuerPubkey: SAMPLE_XONLY,
    contacts: [],
  });
  assert.equal(result.tone, 'signed');
  assert.match(result.headline, /^Signed by /);
  assert.equal(result.detail, 'Cryptographic issuer signature verified offline.');
  assert.ok(result.npub?.startsWith('npub1'));
  assert.equal(result.canTrust, false);
});

test('resolveIssuerTrust flags tampered invalid signature', () => {
  const result = resolveIssuerTrust({
    status: 'invalid',
    issuerPubkey: SAMPLE_XONLY,
    contacts: [],
  });
  assert.equal(result.tone, 'invalid');
});

test('resolveIssuerTrust handles unattested notes cleanly', () => {
  const result = resolveIssuerTrust({
    status: 'none',
    issuerPubkey: null,
    contacts: [],
  });
  assert.equal(result.tone, 'none');
});

test('resolveIssuerTrust recognizes own Nostr identity and includes own Lightning Address', () => {
  const npub = formatPubkeyAsNpub(SAMPLE_XONLY);
  const byNpub = resolveIssuerTrust({
    status: 'valid',
    issuerPubkey: SAMPLE_XONLY,
    contacts: [],
    ownPubkeyOrNpub: npub,
    ownLightningAddress: 'alice@bit-notes.com',
  });
  assert.equal(byNpub.tone, 'trusted');
  assert.equal(byNpub.headline, 'Issued by You');
  assert.equal(byNpub.detail, 'Verified offline · alice@bit-notes.com');
  assert.equal(byNpub.lightningAddress, 'alice@bit-notes.com');

  const byHex = resolveIssuerTrust({
    status: 'valid',
    issuerPubkey: SAMPLE_XONLY,
    contacts: [],
    ownPubkeyOrNpub: SAMPLE_XONLY,
  });
  assert.equal(byHex.tone, 'trusted');
  assert.equal(byHex.headline, 'Issued by You');
});
