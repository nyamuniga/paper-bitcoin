import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractUsernameHandle,
  migratePersistedLightningAddress,
  normalizeLightningAddress,
} from '../src/services/nostrAddress.ts';

test('migrates persisted legacy 28waves.com Lightning Addresses to target domain', () => {
  assert.equal(
    migratePersistedLightningAddress('ken@28waves.com', 'bit-notes.com'),
    'ken@bit-notes.com',
  );
  assert.equal(
    migratePersistedLightningAddress('npub1abc123@www.28waves.com', 'bit-notes.com'),
    'npub1abc123@bit-notes.com',
  );
  assert.equal(migratePersistedLightningAddress(null, 'bit-notes.com'), null);
});

test('normalizes bare usernames and target domain casing while leaving external domains untouched', () => {
  assert.equal(
    normalizeLightningAddress('ken', 'bit-notes.com'),
    'ken@bit-notes.com',
  );
  assert.equal(
    normalizeLightningAddress('ken@WWW.BIT-NOTES.COM', 'https://bit-notes.com'),
    'ken@bit-notes.com',
  );
  assert.equal(
    normalizeLightningAddress('alice@getalby.com', 'bit-notes.com'),
    'alice@getalby.com',
  );
});

test('extracts bare username handle with or without a domain suffix', () => {
  assert.equal(extractUsernameHandle('ken@28waves.com'), 'ken');
  assert.equal(extractUsernameHandle('  ken  '), 'ken');
});
