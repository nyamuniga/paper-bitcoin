import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifySendDestination,
  formatPhoneDisplay,
  getContactInitials,
  sortAndFilterContacts,
} from '../src/services/sendDestination.ts';

test('classifySendDestination recognizes phone numbers, LN addresses, on-chain addresses, invoices, and name searches', () => {
  assert.deepEqual(classifySendDestination(''), { kind: 'empty' });
  assert.deepEqual(classifySendDestination('   '), { kind: 'empty' });

  // Rwanda MTN MoMo phone formats
  assert.deepEqual(classifySendDestination('078 123 4567'), {
    kind: 'momo-phone',
    phone: '0781234567',
    formattedPhone: '078 123 4567',
  });
  assert.deepEqual(classifySendDestination('+250 790 112 233'), {
    kind: 'momo-phone',
    phone: '0790112233',
    formattedPhone: '079 011 2233',
  });
  assert.deepEqual(classifySendDestination('250781234567'), {
    kind: 'momo-phone',
    phone: '0781234567',
    formattedPhone: '078 123 4567',
  });

  // Lightning address (with and without lightning: prefix)
  assert.deepEqual(classifySendDestination('Alice@Bit-Notes.com'), {
    kind: 'lightning-address',
    address: 'alice@bit-notes.com',
  });
  assert.deepEqual(classifySendDestination('lightning:bob@wallet.example'), {
    kind: 'lightning-address',
    address: 'bob@wallet.example',
  });

  // LNURL
  assert.deepEqual(classifySendDestination('LIGHTNING:LNURL1DP68GURN8GHJ7MRW'), {
    kind: 'lnurl',
    lnurl: 'lnurl1dp68gurn8ghj7mrw',
  });

  // BOLT11 invoice with amount
  assert.deepEqual(classifySendDestination('lightning:lnbc50u1p3exampleinvoice'), {
    kind: 'lightning-invoice',
    invoice: 'lnbc50u1p3exampleinvoice',
    amountSats: 5000,
  });

  // On-chain Bitcoin address & BIP-21 URI
  assert.deepEqual(classifySendDestination('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4'), {
    kind: 'onchain',
    address: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4',
    amountSats: null,
    fallbackLightning: undefined,
  });
  assert.deepEqual(
    classifySendDestination(
      'bitcoin:bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4?amount=0.0005&lightning=lnbc500u1p3bip21example',
    ),
    {
      kind: 'onchain',
      address: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4',
      amountSats: 50000,
      fallbackLightning: 'lnbc500u1p3bip21example',
    },
  );

  // Cashu request & incoming token
  assert.deepEqual(classifySendDestination('creqAeyJhIjoxMDB9'), {
    kind: 'ecash-request',
    request: 'creqAeyJhIjoxMDB9',
  });
  assert.deepEqual(classifySendDestination('cashuAeyJ0b2tlbiI6W119'), {
    kind: 'incoming-ecash',
    token: 'cashuAeyJ0b2tlbiI6W119',
  });
  assert.deepEqual(classifySendDestination('https://bit-notes.com/#token=cashuBeyJ0b2tlbiI6W119'), {
    kind: 'incoming-ecash',
    token: 'cashuBeyJ0b2tlbiI6W119',
  });

  // Name / contact search query
  assert.deepEqual(classifySendDestination('Alice'), {
    kind: 'search',
    query: 'Alice',
  });
});

test('sortAndFilterContacts sorts by most recently used and filters by name, address, or phone digits', () => {
  const contacts = [
    {
      id: '1',
      name: 'Eric',
      type: 'momo',
      value: '+250781234567',
      createdAt: 100,
      lastUsedAt: 200,
      useCount: 1,
    },
    {
      id: '2',
      name: 'Alice',
      type: 'lightning',
      value: 'alice@bit-notes.com',
      createdAt: 100,
      lastUsedAt: 500,
      useCount: 3,
      isFavorite: true,
    },
    {
      id: '3',
      name: 'Bob',
      type: 'onchain',
      value: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4',
      createdAt: 100,
      lastUsedAt: 350,
      useCount: 2,
    },
  ];

  assert.deepEqual(
    sortAndFilterContacts(contacts, '').map((c) => c.id),
    ['2', '3', '1'],
  );
  assert.deepEqual(
    sortAndFilterContacts(contacts, 'ali').map((c) => c.id),
    ['2'],
  );
  assert.deepEqual(
    sortAndFilterContacts(contacts, '78123').map((c) => c.id),
    ['1'],
  );
  assert.equal(formatPhoneDisplay('+250781234567'), '078 123 4567');
  assert.equal(getContactInitials('Jean Paul'), 'JP');
  assert.equal(getContactInitials('Alice'), 'AL');
});
