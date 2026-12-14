import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildBackupSnapshot,
  canonicalBackupFingerprint,
  decryptBackupEvent,
  DEFAULT_BACKUP_RELAYS,
  deriveNpubFromPrivateKeyHex,
  encryptBackupEvent,
  fetchBackupFromRelays,
  mergeAddressBookContacts,
  mergeBackupRelays,
  NOSTR_BACKUP_D_TAG,
  NOSTR_BACKUP_KIND,
  publishBackupToRelays,
  selectLatestBackup,
} from '../src/services/nostrBackup.ts';

const PRIV_KEY_A = '1111111111111111111111111111111111111111111111111111111111111111';
const PRIV_KEY_B = '2222222222222222222222222222222222222222222222222222222222222222';
const CUSTOM_NSEC_HEX = '3333333333333333333333333333333333333333333333333333333333333333';

const sampleContact = {
  id: 'c-1',
  name: 'Alice',
  type: 'lightning',
  value: 'alice@bit-notes.com',
  createdAt: 1_700_000_000_000,
  lastUsedAt: 1_700_000_100_000,
  useCount: 3,
  isFavorite: true,
};

test('NIP-44 backup encrypt/decrypt round-trip preserves mints, custom key, relays, and contacts', () => {
  const payload = buildBackupSnapshot({
    revision: 4,
    updatedAt: 1_750_000_000,
    mints: ['https://mint.example.com/', 'mint2.example.com'],
    preferredMintUrl: 'https://mint2.example.com',
    customNostrKeyHex: CUSTOM_NSEC_HEX,
    relays: ['wss://relay.custom.example'],
    contacts: [sampleContact],
  });

  const event = encryptBackupEvent(PRIV_KEY_A, payload);
  assert.equal(event.kind, NOSTR_BACKUP_KIND);
  assert.deepEqual(event.tags, [['d', NOSTR_BACKUP_D_TAG]]);
  assert.ok(!event.content.includes('mint.example.com'));
  assert.ok(!event.content.includes(CUSTOM_NSEC_HEX));
  assert.ok(!event.content.includes('alice@bit-notes.com'));

  const decrypted = decryptBackupEvent(PRIV_KEY_A, event);
  assert.ok(decrypted);
  assert.equal(decrypted.payload.revision, 4);
  assert.deepEqual(decrypted.payload.mints, [
    'https://mint.example.com',
    'https://mint2.example.com',
  ]);
  assert.equal(decrypted.payload.preferredMintUrl, 'https://mint2.example.com');
  assert.equal(decrypted.payload.customNostrKeyHex, CUSTOM_NSEC_HEX);
  assert.deepEqual(decrypted.payload.relays, ['wss://relay.custom.example']);
  assert.equal(decrypted.payload.contacts.length, 1);
  assert.equal(decrypted.payload.contacts[0].value, 'alice@bit-notes.com');

  // Wrong seed backup key cannot decrypt or verify author
  assert.equal(decryptBackupEvent(PRIV_KEY_B, event), null);

  // Tampered event signature is rejected
  const tampered = { ...event, sig: '00'.repeat(64) };
  assert.equal(decryptBackupEvent(PRIV_KEY_A, tampered), null);
});

test('selectLatestBackup picks highest revision, breaking ties by created_at', () => {
  const ev1 = encryptBackupEvent(
    PRIV_KEY_A,
    buildBackupSnapshot({
      revision: 1,
      updatedAt: 1_750_000_500,
      mints: ['https://old.mint'],
      preferredMintUrl: null,
      customNostrKeyHex: null,
      relays: [],
      contacts: [],
    }),
  );
  const ev2 = encryptBackupEvent(
    PRIV_KEY_A,
    buildBackupSnapshot({
      revision: 2,
      updatedAt: 1_750_000_100,
      mints: ['https://newer.mint'],
      preferredMintUrl: null,
      customNostrKeyHex: null,
      relays: [],
      contacts: [],
    }),
  );
  const ev2Later = encryptBackupEvent(
    PRIV_KEY_A,
    buildBackupSnapshot({
      revision: 2,
      updatedAt: 1_750_000_900,
      mints: ['https://newest.mint'],
      preferredMintUrl: null,
      customNostrKeyHex: null,
      relays: [],
      contacts: [],
    }),
  );

  const selected = selectLatestBackup([ev1, ev2, ev2Later], PRIV_KEY_A);
  assert.ok(selected);
  assert.deepEqual(selected.payload.mints, ['https://newest.mint']);
});

test('canonicalBackupFingerprint ignores contact useCount/lastUsedAt churn and detects real edits', () => {
  const base = {
    mints: ['https://a.mint', 'https://b.mint'],
    preferredMintUrl: 'https://a.mint',
    customNostrKeyHex: null,
    relays: [...DEFAULT_BACKUP_RELAYS],
    contacts: [sampleContact],
  };
  const sameDifferentOrder = {
    ...base,
    mints: ['https://b.mint/', 'https://a.mint'],
    contacts: [{ ...sampleContact, useCount: 99, lastUsedAt: 1_900_000_000_000 }],
  };
  const changedMint = {
    ...base,
    mints: [...base.mints, 'https://c.mint'],
  };

  assert.equal(
    canonicalBackupFingerprint(base),
    canonicalBackupFingerprint(sameDifferentOrder),
  );
  assert.notEqual(
    canonicalBackupFingerprint(base),
    canonicalBackupFingerprint(changedMint),
  );
});

test('mergeBackupRelays always includes default bootstrap relays plus custom relays', () => {
  const merged = mergeBackupRelays(['wss://relay.custom.example/', 'wss://nos.lol']);
  for (const relay of DEFAULT_BACKUP_RELAYS) {
    assert.ok(merged.includes(relay));
  }
  assert.ok(merged.includes('wss://relay.custom.example'));
  assert.equal(new Set(merged).size, merged.length);
});

test('buildBackupSnapshot trims oversized contact lists below NIP-44 limit while keeping favorites', () => {
  const manyContacts = Array.from({ length: 450 }, (_, i) => ({
    id: `contact-${i}`,
    name: `Contact ${i} ${'x'.repeat(60)}`,
    type: 'lightning',
    value: `user${i}@example.com`,
    notes: 'n'.repeat(80),
    createdAt: 1_700_000_000_000 + i,
    lastUsedAt: 1_700_000_000_000 + i,
    useCount: 1,
    isFavorite: i === 5,
  }));

  const payload = buildBackupSnapshot({
    revision: 1,
    mints: ['https://mint.example.com'],
    preferredMintUrl: 'https://mint.example.com',
    customNostrKeyHex: null,
    relays: [...DEFAULT_BACKUP_RELAYS],
    contacts: manyContacts,
  });

  assert.ok(Buffer.byteLength(JSON.stringify(payload), 'utf8') <= 60_000);
  assert.equal(payload.contacts[0].id, 'contact-5');
  assert.ok(payload.contacts.length < manyContacts.length);
});

test('publishBackupToRelays handles NIP-42 auth retry and partial relay failures, then fetchBackupFromRelays recovers it', async () => {
  const relayEvents = new Map();
  let authCalled = false;

  const connectRelay = async (url) => {
    if (url.includes('nos.lol')) {
      throw new Error('offline');
    }
    let authed = !url.includes('damus');
    return {
      url,
      async publish(event) {
        if (!authed) {
          throw new Error('auth-required: sign in first');
        }
        relayEvents.set(url, event);
        return 'ok';
      },
      async auth() {
        authCalled = true;
        authed = true;
        return 'ok';
      },
      subscribe(_filters, params) {
        const stored = relayEvents.get(url);
        queueMicrotask(() => {
          if (stored) params.onevent(stored);
          params.oneose?.();
        });
        return { close() {} };
      },
      close() {},
    };
  };

  const payload = buildBackupSnapshot({
    revision: 7,
    updatedAt: 1_750_100_000,
    mints: ['https://mint.example.com'],
    preferredMintUrl: 'https://mint.example.com',
    customNostrKeyHex: CUSTOM_NSEC_HEX,
    relays: [...DEFAULT_BACKUP_RELAYS],
    contacts: [sampleContact],
  });

  const pubRes = await publishBackupToRelays(PRIV_KEY_A, payload, DEFAULT_BACKUP_RELAYS, {
    connectRelay,
    timeoutMs: 1000,
  });

  assert.equal(authCalled, true);
  assert.equal(pubRes.succeededRelays.length, 2);
  assert.equal(pubRes.failedRelays.length, 1);

  const fetched = await fetchBackupFromRelays(PRIV_KEY_A, DEFAULT_BACKUP_RELAYS, {
    connectRelay,
    timeoutMs: 1000,
  });
  assert.ok(fetched);
  assert.equal(fetched.payload.revision, 7);
  assert.equal(fetched.payload.customNostrKeyHex, CUSTOM_NSEC_HEX);
  assert.equal(fetched.payload.contacts.length, 1);
});

test('deriveNpubFromPrivateKeyHex formats npub1... without leaking nsec', () => {
  const npub = deriveNpubFromPrivateKeyHex(CUSTOM_NSEC_HEX);
  assert.ok(npub.startsWith('npub1'));
  assert.ok(!npub.startsWith('nsec1'));
});

test('mergeAddressBookContacts deduplicates by type+value and keeps newest metadata', () => {
  const older = { ...sampleContact, name: 'Old Alice', lastUsedAt: 100 };
  const newer = { ...sampleContact, id: 'c-2', name: 'New Alice', lastUsedAt: 200 };
  const bob = {
    id: 'c-3',
    name: 'Bob',
    type: 'momo',
    value: '+250788000000',
    createdAt: 150,
    lastUsedAt: 150,
    useCount: 1,
    isFavorite: false,
  };

  const merged = mergeAddressBookContacts([older], [newer, bob]);
  assert.equal(merged.length, 2);
  const alice = merged.find((c) => c.value === 'alice@bit-notes.com');
  assert.equal(alice?.name, 'New Alice');
});
