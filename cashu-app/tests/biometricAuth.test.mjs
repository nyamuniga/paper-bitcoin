import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  biometricDisplayName,
  canUseBiometricUnlock,
  parseBiometricError,
  shouldAutoPromptBiometric,
} from '../src/services/biometricAuth.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, '..');

test('biometricDisplayName returns platform-appropriate labels', () => {
  assert.equal(biometricDisplayName('touchId'), 'Touch ID');
  assert.equal(biometricDisplayName('faceId'), 'Face ID');
  assert.equal(biometricDisplayName('opticId'), 'Optic ID');
  assert.equal(biometricDisplayName('fingerprint'), 'Fingerprint');
  assert.equal(biometricDisplayName('unknown'), 'Biometrics');
  assert.equal(biometricDisplayName(null), 'Biometrics');
});

test('parseBiometricError distinguishes cancel, invalidation, lockout, unavailable, and generic errors', () => {
  assert.deepEqual(parseBiometricError('BIOMETRIC_CANCELLED: User canceled'), {
    kind: 'cancelled',
    message: 'User canceled',
  });
  assert.deepEqual(parseBiometricError(new Error('BIOMETRIC_INVALIDATED: Enrollment changed')), {
    kind: 'invalidated',
    message: 'Enrollment changed',
  });
  assert.deepEqual(parseBiometricError('BIOMETRIC_LOCKOUT: Too many attempts'), {
    kind: 'lockout',
    message: 'Too many attempts',
  });
  assert.deepEqual(parseBiometricError('BIOMETRIC_UNAVAILABLE: Not enrolled'), {
    kind: 'unavailable',
    message: 'Not enrolled',
  });
  assert.deepEqual(parseBiometricError('Unexpected native failure'), {
    kind: 'error',
    message: 'Unexpected native failure',
  });
});

test('shouldAutoPromptBiometric auto-prompts on cold launch when enabled and suppresses after manual lock', () => {
  const ready = {
    supported: true,
    enrolled: true,
    enabled: true,
    biometry_type: 'touchId',
    security_tier: 'hardware_gated',
    reason: null,
  };
  assert.equal(canUseBiometricUnlock(ready), true);
  assert.equal(shouldAutoPromptBiometric(ready, false), true);
  assert.equal(shouldAutoPromptBiometric(ready, true), false);

  assert.equal(shouldAutoPromptBiometric({ ...ready, enabled: false }, false), false);
  assert.equal(shouldAutoPromptBiometric({ ...ready, enrolled: false }, false), false);
  assert.equal(shouldAutoPromptBiometric(null, false), false);
});

test('biometricAdapter uses typed native invoke calls and RecoveryPhraseSection/NostrSection stay passphrase-only', () => {
  const adapterSource = fs.readFileSync(
    path.join(appRoot, 'src/services/biometricAdapter.ts'),
    'utf8',
  );
  assert.match(adapterSource, /invoke<BiometricStatus>\('get_biometric_status'\)/);
  assert.match(adapterSource, /invoke<BiometricStatus>\('enable_biometric_unlock'/);
  assert.match(adapterSource, /invoke<BiometricStatus>\('disable_biometric_unlock'\)/);
  assert.match(adapterSource, /invoke<boolean>\('unlock_wallet_biometric'\)/);

  const recoverySection = fs.readFileSync(
    path.join(appRoot, 'src/components/settings/RecoveryPhraseSection.tsx'),
    'utf8',
  );
  const nostrSection = fs.readFileSync(
    path.join(appRoot, 'src/components/settings/NostrSection.tsx'),
    'utf8',
  );
  assert.doesNotMatch(recoverySection, /unlock_wallet_biometric|biometricAdapter/);
  assert.doesNotMatch(nostrSection, /unlock_wallet_biometric|biometricAdapter/);
});
