import assert from 'node:assert/strict';
import test from 'node:test';
import {
  defaultNoteRedeemMethod,
  describeSpendStatus,
  isStaleVerificationRequest,
  markSpendCheckOffline,
  mergeOnlineSpendCheck,
} from '../src/services/noteVerificationState.ts';

test('defaultNoteRedeemMethod defaults to local wallet', () => {
  assert.equal(defaultNoteRedeemMethod(), 'wallet');
});

test('isStaleVerificationRequest rejects outdated async responses', () => {
  assert.equal(isStaleVerificationRequest(2, 1), true);
  assert.equal(isStaleVerificationRequest(2, 2), false);
});

test('mergeOnlineSpendCheck upgrades untrusted offline result when keysets load online', () => {
  const initial = {
    success: true,
    untrusted: true,
    mints: ['https://mint.example'],
    missing_keyset_mints: ['https://mint.example'],
    face_value_sats: 1000,
    proof_total_sats: 1030,
    spend_state: 'checking',
    serial_number: '170C-4EEB-FF52',
  };
  const merged = mergeOnlineSpendCheck(initial, {
    spend_state: 'unspent',
    untrusted: false,
    dleq_verified: true,
    missing_keyset_mints: [],
  });
  assert.equal(merged.spend_state, 'unspent');
  assert.equal(merged.untrusted, false);
  assert.deepEqual(merged.missing_keyset_mints, []);
  assert.equal(merged.serial_number, '170C-4EEB-FF52');
});

test('markSpendCheckOffline transitions checking state to unknown while preserving offline result', () => {
  const initial = {
    success: true,
    untrusted: false,
    mints: ['https://mint.example'],
    face_value_sats: 500,
    proof_total_sats: 515,
    spend_state: 'checking',
  };
  const offline = markSpendCheckOffline(initial);
  assert.equal(offline.spend_state, 'unknown');
  assert.equal(offline.untrusted, false);
});

test('describeSpendStatus exposes retry only when offline or partially spent', () => {
  assert.equal(describeSpendStatus('checking', false).canRetryOnline, false);
  assert.equal(describeSpendStatus('unspent', false).canRetryOnline, false);
  assert.equal(describeSpendStatus('spent', false).canRetryOnline, false);
  assert.equal(describeSpendStatus('unknown', false).canRetryOnline, true);
  assert.equal(describeSpendStatus('partially_spent', false).canRetryOnline, true);
});
