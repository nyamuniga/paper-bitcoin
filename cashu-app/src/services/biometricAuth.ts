export interface BiometricStatus {
  supported: boolean;
  enrolled: boolean;
  enabled: boolean;
  biometry_type: string;
  security_tier: string;
  reason: string | null;
}

export type BiometricErrorKind =
  | 'cancelled'
  | 'invalidated'
  | 'lockout'
  | 'unavailable'
  | 'error';

export interface ParsedBiometricError {
  kind: BiometricErrorKind;
  message: string;
}

export function biometricDisplayName(biometryType: string | null | undefined): string {
  switch (biometryType) {
    case 'touchId':
      return 'Touch ID';
    case 'faceId':
      return 'Face ID';
    case 'opticId':
      return 'Optic ID';
    case 'fingerprint':
      return 'Fingerprint';
    default:
      return 'Biometrics';
  }
}

export function parseBiometricError(err: unknown): ParsedBiometricError {
  const raw =
    err instanceof Error ? err.message : typeof err === 'string' ? err : String(err ?? '');
  const trimmed = raw.trim();

  if (trimmed.startsWith('BIOMETRIC_CANCELLED:')) {
    return {
      kind: 'cancelled',
      message: trimmed.slice('BIOMETRIC_CANCELLED:'.length).trim() || 'Biometric unlock cancelled.',
    };
  }
  if (trimmed.startsWith('BIOMETRIC_INVALIDATED:')) {
    return {
      kind: 'invalidated',
      message:
        trimmed.slice('BIOMETRIC_INVALIDATED:'.length).trim() ||
        'Biometrics changed on this device. Unlock with your passphrase and re-enable biometric unlock.',
    };
  }
  if (trimmed.startsWith('BIOMETRIC_LOCKOUT:')) {
    return {
      kind: 'lockout',
      message:
        trimmed.slice('BIOMETRIC_LOCKOUT:'.length).trim() ||
        'Biometrics temporarily locked. Please unlock with your passphrase.',
    };
  }
  if (trimmed.startsWith('BIOMETRIC_UNAVAILABLE:')) {
    return {
      kind: 'unavailable',
      message:
        trimmed.slice('BIOMETRIC_UNAVAILABLE:'.length).trim() ||
        'Biometric unlock is unavailable on this device.',
    };
  }
  if (trimmed.startsWith('BIOMETRIC_ERROR:')) {
    return {
      kind: 'error',
      message: trimmed.slice('BIOMETRIC_ERROR:'.length).trim() || 'Biometric unlock failed.',
    };
  }

  return {
    kind: 'error',
    message: trimmed || 'Biometric unlock failed.',
  };
}

export function canUseBiometricUnlock(status: BiometricStatus | null): boolean {
  return Boolean(status && status.supported && status.enrolled && status.enabled);
}

export function shouldAutoPromptBiometric(
  status: BiometricStatus | null,
  suppressedAfterManualLock: boolean,
): boolean {
  return canUseBiometricUnlock(status) && !suppressedAfterManualLock;
}
