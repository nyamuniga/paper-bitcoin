import assert from 'node:assert/strict';
import test from 'node:test';
import {
  beginBatchSweepItem,
  classifyDirectRedeemError,
  createBatchSweepState,
  hasScannedHash,
  settleBatchSweepItem,
  summarizeBatchSweep,
} from '../src/services/merchantBatchSweep.ts';

test('batch sweep deduplicates repeated scans of the same validation hash', () => {
  let state = createBatchSweepState();
  state = beginBatchSweepItem(state, {
    validationHash: 'hash-1',
    serial: '170C-4EEB-FF52',
    amountSats: 1000,
    scannedAt: 100,
  });
  assert.equal(hasScannedHash(state, 'hash-1'), true);
  assert.equal(hasScannedHash(state, 'hash-2'), false);

  const duplicate = beginBatchSweepItem(state, {
    validationHash: 'hash-1',
    serial: '170C-4EEB-FF52',
    amountSats: 1000,
    scannedAt: 200,
  });
  assert.equal(duplicate.items.length, 1);
});

test('summarizeBatchSweep tallies claimed, partial, saved_offline, and spent notes accurately', () => {
  let state = createBatchSweepState();
  state = beginBatchSweepItem(state, { validationHash: 'h1', serial: 'S1', amountSats: 1000 });
  state = settleBatchSweepItem(state, 'h1', {
    status: 'claimed',
    creditedSats: 1000,
    remainingSats: 0,
    message: 'Claimed',
  });

  state = beginBatchSweepItem(state, { validationHash: 'h2', serial: 'S2', amountSats: 700 });
  state = settleBatchSweepItem(state, 'h2', {
    status: 'partial',
    creditedSats: 400,
    remainingSats: 300,
    message: '1 mint offline',
  });

  state = beginBatchSweepItem(state, { validationHash: 'h3', serial: 'S3', amountSats: 500 });
  state = settleBatchSweepItem(state, 'h3', {
    status: 'saved_offline',
    creditedSats: 0,
    remainingSats: 500,
    message: 'Saved offline',
  });

  state = beginBatchSweepItem(state, { validationHash: 'h4', serial: 'S4', amountSats: 200 });
  state = settleBatchSweepItem(state, 'h4', {
    status: 'spent',
    creditedSats: 0,
    remainingSats: 0,
    message: 'Already spent',
  });

  const summary = summarizeBatchSweep(state);
  assert.equal(summary.totalScanned, 4);
  assert.equal(summary.claimedCount, 1);
  assert.equal(summary.partialCount, 1);
  assert.equal(summary.savedOfflineCount, 1);
  assert.equal(summary.spentCount, 1);
  assert.equal(summary.creditedSats, 1400);
  assert.equal(summary.remainingSats, 800);
});

test('classifyDirectRedeemError distinguishes spent, offline, and general errors', () => {
  assert.equal(classifyDirectRedeemError('This note has already been redeemed.'), 'spent');
  assert.equal(classifyDirectRedeemError('error sending request for url: dns error'), 'offline');
  assert.equal(classifyDirectRedeemError('Invalid P2PK witness'), 'error');
});
