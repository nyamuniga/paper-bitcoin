import test from 'node:test';
import assert from 'node:assert/strict';
import { customContactName, findMatchingContact } from '../src/services/contactLookup.ts';

const contacts = [
  {
    id: 'c-momo-named',
    name: 'Alice MTN',
    type: 'momo',
    value: '+250781234567',
    createdAt: 1,
    lastUsedAt: 1,
    useCount: 2,
    isFavorite: false,
  },
  {
    id: 'c-momo-auto',
    name: '0790001111',
    type: 'momo',
    value: '0790001111',
    createdAt: 1,
    lastUsedAt: 1,
    useCount: 1,
    isFavorite: false,
  },
  {
    id: 'c-ln',
    name: 'Bob Lightning',
    type: 'lightning',
    value: 'bob@bit-notes.com',
    createdAt: 1,
    lastUsedAt: 1,
    useCount: 3,
    isFavorite: true,
  },
  {
    id: 'c-btc',
    name: 'Cold Vault',
    type: 'onchain',
    value: 'bc1qexampleaddress000000000000000000000000',
    createdAt: 1,
    lastUsedAt: 1,
    useCount: 1,
    isFavorite: false,
  },
];

test('findMatchingContact matches MoMo numbers across local and international formats', () => {
  const matched = findMatchingContact(contacts, 'momo', '078 123-4567');
  assert.equal(matched?.id, 'c-momo-named');
  assert.equal(customContactName(matched, 'momo', '0781234567'), 'Alice MTN');

  const autoSaved = findMatchingContact(contacts, 'momo', '+250790001111');
  assert.equal(autoSaved?.id, 'c-momo-auto');
  assert.equal(customContactName(autoSaved, 'momo', '0790001111'), null);
});

test('findMatchingContact matches Lightning addresses case-insensitively with optional prefix', () => {
  const matched = findMatchingContact(contacts, 'lightning', 'LIGHTNING:Bob@Bit-Notes.com');
  assert.equal(matched?.id, 'c-ln');
  assert.equal(customContactName(matched, 'lightning', 'bob@bit-notes.com'), 'Bob Lightning');
  assert.equal(findMatchingContact(contacts, 'lightning', 'unknown@example.com'), null);
});

test('findMatchingContact matches on-chain bech32 addresses with optional bitcoin: URI', () => {
  const matched = findMatchingContact(
    contacts,
    'onchain',
    'bitcoin:BC1QEXAMPLEADDRESS000000000000000000000000?amount=0.001',
  );
  assert.equal(matched?.id, 'c-btc');
  assert.equal(
    customContactName(matched, 'onchain', 'bc1qexampleaddress000000000000000000000000'),
    'Cold Vault',
  );
});
