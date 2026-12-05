export type NoteRedeemMethod = 'wallet' | 'lightning';

export type NoteSpendStatus =
  | 'checking'
  | 'unspent'
  | 'spent'
  | 'partially_spent'
  | 'unknown';

export interface NoteVerificationSnapshot {
  success: boolean;
  untrusted?: boolean;
  mints: string[];
  missing_keyset_mints?: string[];
  face_value_sats: number;
  proof_total_sats: number;
  spend_state?: NoteSpendStatus;
  validation_hash?: string;
  serial_number?: string;
  block_height?: number;
  key_ids?: string[];
}

export interface OnlineSpendCheckUpdate {
  spend_state: Exclude<NoteSpendStatus, 'checking'>;
  untrusted: boolean;
  dleq_verified: boolean;
  missing_keyset_mints: string[];
  warning?: string | null;
}

export interface SpendStatusPresentation {
  tone: 'checking' | 'success' | 'danger' | 'warning' | 'neutral';
  headline: string;
  detail: string;
  canRetryOnline: boolean;
}

/**
 * Default to local wallet sweeps so circular-economy users can redeem
 * multi-mint notes in one tap with zero fees.
 */
export function defaultNoteRedeemMethod(): NoteRedeemMethod {
  return 'wallet';
}

export function isStaleVerificationRequest(
  activeGeneration: number,
  requestGeneration: number,
): boolean {
  return activeGeneration !== requestGeneration;
}

export function mergeOnlineSpendCheck<T extends NoteVerificationSnapshot>(
  current: T | null,
  update: OnlineSpendCheckUpdate,
): T | null {
  if (!current) return null;
  return {
    ...current,
    spend_state: update.spend_state,
    untrusted: update.untrusted,
    missing_keyset_mints: update.missing_keyset_mints,
  };
}

export function markSpendCheckOffline<T extends NoteVerificationSnapshot>(
  current: T | null,
): T | null {
  if (!current) return null;
  return {
    ...current,
    spend_state: 'unknown',
  };
}

export function describeSpendStatus(
  spendState: NoteSpendStatus | undefined,
  untrusted: boolean | undefined,
): SpendStatusPresentation {
  switch (spendState) {
    case 'checking':
      return {
        tone: 'checking',
        headline: 'Checking online spend status...',
        detail: untrusted
          ? 'Fetching mint keysets and verifying unspent status.'
          : 'Offline authenticity passed. Confirming unspent status with mints.',
        canRetryOnline: false,
      };
    case 'unspent':
      return {
        tone: 'success',
        headline: 'Unspent — ready to redeem',
        detail: 'All backing mints confirmed these proofs are currently unspent.',
        canRetryOnline: false,
      };
    case 'spent':
      return {
        tone: 'danger',
        headline: 'Spent — already redeemed',
        detail: 'This note has already been claimed and cannot be redeemed again.',
        canRetryOnline: false,
      };
    case 'partially_spent':
      return {
        tone: 'warning',
        headline: 'Partially spent',
        detail: 'Some mint proofs on this note have already been redeemed.',
        canRetryOnline: true,
      };
    case 'unknown':
    default:
      return {
        tone: 'neutral',
        headline: 'Offline — spend status unconfirmed',
        detail: untrusted
          ? 'Could not reach backing mints to fetch keysets or check spend status.'
          : 'Authenticity verified offline. Connect to confirm unspent status.',
        canRetryOnline: true,
      };
  }
}
