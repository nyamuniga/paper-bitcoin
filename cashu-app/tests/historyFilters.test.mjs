import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_HISTORY_FILTERS,
  countActiveHistoryFilters,
  filterHistoryTransactions,
} from '../src/services/historyFilters.ts';

const NOW = 1_700_000_000;
const tx = (id, tx_type, extra = {}) => ({
  id,
  tx_type,
  amount: 100,
  fee: 0,
  status: 'Success',
  timestamp: NOW - 3600,
  mint_url: 'https://mint.example',
  ...extra,
});

const sample = [
  tx('send-ecash', { Send: { has_token: true } }, { timestamp: NOW - 100 }),
  tx('recv-ecash', { ReceiveEcash: { claim_deferred: false, has_token: true } }, { timestamp: NOW - 200 }),
  tx('ln-send', { Melt: { quote_id: 'q1', proof_count: 1, has_invoice: true } }, { status: 'FailedMintError', timestamp: NOW - 500 }),
  tx('ln-recv', { ReceiveLightning: { quote_id: 'q2', has_invoice: true } }, { status: 'Pending', timestamp: NOW - 1000 }),
  tx('momo-out', { Melt: { quote_id: 'q3', proof_count: 1, has_invoice: true } }, { momo_direction: 'SATS_TO_RWF', timestamp: NOW - 2000 }),
  tx('momo-in', { ReceiveLightning: { quote_id: 'q4', has_invoice: true } }, { momo_direction: 'RWF_TO_SATS', timestamp: NOW - 2 * 86_400 }),
  tx('btc-send', { SendOnchain: { txid: 't1', address: 'bc1q', amount: 100, ark_fee: 1, cashu_fee: 1 } }, { timestamp: NOW - 10 * 86_400 }),
  tx('note-redeem', { Redeem: { claim_deferred: false, claimed_amount_sats: 100 } }, { timestamp: NOW - 45 * 86_400 }),
];

test('default filters return the original list reference with zero active filters', () => {
  assert.equal(countActiveHistoryFilters(DEFAULT_HISTORY_FILTERS), 0);
  assert.equal(filterHistoryTransactions(sample, DEFAULT_HISTORY_FILTERS, NOW), sample);
});

test('category filters separate MoMo from plain Lightning and group ecash, bitcoin, and notes accurately', () => {
  const ids = (patch) =>
    filterHistoryTransactions(sample, { ...DEFAULT_HISTORY_FILTERS, ...patch }, NOW).map((t) => t.id);

  assert.deepEqual(ids({ category: 'momo' }), ['momo-out', 'momo-in']);
  assert.deepEqual(ids({ category: 'lightning' }), ['ln-send', 'ln-recv']);
  assert.deepEqual(ids({ category: 'ecash' }), ['send-ecash', 'recv-ecash']);
  assert.deepEqual(ids({ category: 'bitcoin' }), ['btc-send']);
  assert.deepEqual(ids({ category: 'notes' }), ['note-redeem']);
});

test('direction, status, and timeframe filters compose accurately', () => {
  const ids = (patch) =>
    filterHistoryTransactions(sample, { ...DEFAULT_HISTORY_FILTERS, ...patch }, NOW).map((t) => t.id);

  assert.deepEqual(ids({ direction: 'in' }), ['recv-ecash', 'ln-recv', 'momo-in', 'note-redeem']);
  assert.deepEqual(ids({ direction: 'out' }), ['send-ecash', 'ln-send', 'momo-out', 'btc-send']);
  assert.deepEqual(ids({ status: 'Failed' }), ['ln-send']);
  assert.deepEqual(ids({ status: 'Pending' }), ['ln-recv']);
  assert.deepEqual(ids({ timeframe: '24h' }), ['send-ecash', 'recv-ecash', 'ln-send', 'ln-recv', 'momo-out']);
  assert.deepEqual(ids({ timeframe: '7d', direction: 'in' }), ['recv-ecash', 'ln-recv', 'momo-in']);
  assert.equal(
    countActiveHistoryFilters({ direction: 'in', category: 'momo', status: 'Success', timeframe: '30d' }),
    4,
  );
});
