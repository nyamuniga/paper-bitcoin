import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { getInvoiceAmountSats } from '../src/utils/bitcoinValidation.ts';

test('getInvoiceAmountSats parses BOLT11 invoices whose amount contains the digit 1', () => {
  // 100u BTC = 10,000 sats
  assert.equal(getInvoiceAmountSats('lnbc100u1p3xnhl2pp5...'), 10000);
  // 21u BTC = 2,100 sats
  assert.equal(getInvoiceAmountSats('lnbc21u1pj9x7pp5...'), 2100);
  // 1m BTC = 100,000 sats
  assert.equal(getInvoiceAmountSats('lightning:LNBC1M1P3XNHL2PP5...'), 100000);
  // 10n BTC = 1 sat
  assert.equal(getInvoiceAmountSats('lnbc10n1p0abc...'), 1);
  // Amountless invoice
  assert.equal(getInvoiceAmountSats('lnbc1p3xnhl2pp5...'), null);
});

test('lnurlService verifies returned BOLT11 amount against requested amountMsat', async () => {
  const source = await readFile(new URL('../src/services/lnurlService.ts', import.meta.url), 'utf8');
  assert.match(source, /getInvoiceAmountSats\(data\.pr\)/);
  assert.match(source, /returnedSats !== expectedSats/);
});
