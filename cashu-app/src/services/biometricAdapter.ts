import { invoke } from '@tauri-apps/api/core';
import type { BiometricStatus } from './biometricAuth';

const SUPPRESS_AUTO_PROMPT_KEY = 'bitnotes-suppress-biometric-autoprompt';

export async function getBiometricStatus(): Promise<BiometricStatus> {
  return invoke<BiometricStatus>('get_biometric_status');
}

export async function enableBiometricUnlock(passphrase: string): Promise<BiometricStatus> {
  const status = await invoke<BiometricStatus>('enable_biometric_unlock', { passphrase });
  try {
    localStorage.removeItem('rememberMe');
  } catch {
    // Ignore storage access errors
  }
  return status;
}

export async function disableBiometricUnlock(): Promise<BiometricStatus> {
  return invoke<BiometricStatus>('disable_biometric_unlock');
}

export async function unlockWalletBiometric(): Promise<boolean> {
  return invoke<boolean>('unlock_wallet_biometric');
}

export function suppressNextBiometricAutoPrompt(): void {
  try {
    sessionStorage.setItem(SUPPRESS_AUTO_PROMPT_KEY, '1');
  } catch {
    // Ignore storage access errors
  }
}

export function consumeBiometricAutoPromptSuppression(): boolean {
  try {
    const suppressed = sessionStorage.getItem(SUPPRESS_AUTO_PROMPT_KEY) === '1';
    if (suppressed) {
      sessionStorage.removeItem(SUPPRESS_AUTO_PROMPT_KEY);
    }
    return suppressed;
  } catch {
    return false;
  }
}
