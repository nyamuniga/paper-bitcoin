import { nip19 } from 'nostr-tools';

export interface P2pkLock {
  pubkey: string;
  extra_pubkeys?: string[];
  n_sigs?: number;
  locktime?: number | null;
  refund_pubkeys?: string[];
}

export type P2pkAuthorizationStatus =
  | 'unlocked'
  | 'authorized_recipient'
  | 'authorized_refund'
  | 'locked_until_refund'
  | 'unauthorized'
  | 'missing_key'
  | 'needs_cosigners';

export type LocktimePreset = 'none' | '30d' | '90d' | '365d';

export interface ParsedP2pkPubkey {
  compressedHex: string;
  xonlyHex: string;
}

export interface BuildNoteP2pkLockInput {
  enabled: boolean;
  recipientInput: string;
  refundEnabled: boolean;
  locktimePreset: LocktimePreset;
  issuerNpubOrHex?: string | null;
  nowSecs?: number;
}

export interface BuildNoteP2pkLockResult {
  lock: P2pkLock | null;
  error: string | null;
}

export interface LockAuthorizationDescription {
  canRedeem: boolean;
  tone: 'success' | 'warning' | 'error' | 'neutral';
  headline: string;
  detail: string;
}

const HEX_64_RE = /^[0-9a-f]{64}$/;
const COMPRESSED_HEX_66_RE = /^(02|03)[0-9a-f]{64}$/;
const DAY_SECS = 86_400;

/**
 * Parse and normalize an `npub1...`, `npub1...@domain`, 64-char x-only hex,
 * or 66-char compressed secp256k1 hex public key.
 */
export function parseNoteP2pkPubkey(rawInput: string): ParsedP2pkPubkey | null {
  let trimmed = rawInput.trim();
  if (!trimmed) return null;

  // Strip optional nostr: URI prefix
  if (trimmed.toLowerCase().startsWith('nostr:')) {
    trimmed = trimmed.slice(6).trim();
  }

  // Allow pasting an npub.cash Lightning Address (npub1...@domain)
  if (trimmed.toLowerCase().startsWith('npub1') && trimmed.includes('@')) {
    trimmed = trimmed.split('@')[0].trim();
  }

  if (trimmed.toLowerCase().startsWith('npub1')) {
    try {
      const decoded = nip19.decode(trimmed);
      if (decoded.type === 'npub' && typeof decoded.data === 'string') {
        const xonly = decoded.data.toLowerCase();
        if (HEX_64_RE.test(xonly)) {
          return { compressedHex: `02${xonly}`, xonlyHex: xonly };
        }
      }
    } catch {
      return null;
    }
    return null;
  }

  const lower = trimmed.toLowerCase();
  if (HEX_64_RE.test(lower)) {
    return { compressedHex: `02${lower}`, xonlyHex: lower };
  }
  if (COMPRESSED_HEX_66_RE.test(lower)) {
    return { compressedHex: lower, xonlyHex: lower.slice(2) };
  }

  return null;
}

export function locktimePresetDurationSecs(preset: LocktimePreset): number | null {
  switch (preset) {
    case '30d':
      return 30 * DAY_SECS;
    case '90d':
      return 90 * DAY_SECS;
    case '365d':
      return 365 * DAY_SECS;
    case 'none':
      return null;
  }
}

export function buildNoteP2pkLock(input: BuildNoteP2pkLockInput): BuildNoteP2pkLockResult {
  if (!input.enabled) {
    return { lock: null, error: null };
  }

  const recipient = parseNoteP2pkPubkey(input.recipientInput);
  if (!recipient) {
    return {
      lock: null,
      error: 'Enter a valid recipient npub1... or 64/66-character hex public key.',
    };
  }

  if (!input.refundEnabled || input.locktimePreset === 'none') {
    return {
      lock: {
        pubkey: recipient.compressedHex,
        n_sigs: 1,
      },
      error: null,
    };
  }

  const issuer = input.issuerNpubOrHex ? parseNoteP2pkPubkey(input.issuerNpubOrHex) : null;
  if (!issuer) {
    return {
      lock: null,
      error: 'Configure your Nostr key in Settings > Nostr to enable issuer refund after expiry.',
    };
  }

  const duration = locktimePresetDurationSecs(input.locktimePreset);
  if (!duration) {
    return {
      lock: {
        pubkey: recipient.compressedHex,
        n_sigs: 1,
      },
      error: null,
    };
  }

  const nowSecs = input.nowSecs ?? Math.floor(Date.now() / 1000);
  return {
    lock: {
      pubkey: recipient.compressedHex,
      n_sigs: 1,
      locktime: nowSecs + duration,
      refund_pubkeys: [issuer.compressedHex],
    },
    error: null,
  };
}

export function getUnsupportedNut11Mints(
  mintUrls: string[],
  nut11Support: Record<string, boolean>,
): string[] {
  return mintUrls.filter((url) => nut11Support[url] === false);
}

export function formatPubkeyAsNpub(compressedOrXonlyHex: string): string {
  const parsed = parseNoteP2pkPubkey(compressedOrXonlyHex);
  if (!parsed) return compressedOrXonlyHex;
  try {
    return nip19.npubEncode(parsed.xonlyHex);
  } catch {
    return parsed.compressedHex;
  }
}

export function formatShortPubkey(compressedOrXonlyHex: string): string {
  const display = formatPubkeyAsNpub(compressedOrXonlyHex);
  if (display.length <= 22) return display;
  return `${display.slice(0, 12)}…${display.slice(-8)}`;
}

export function formatLocktimeDate(locktimeSecs: number): string {
  const date = new Date(locktimeSecs * 1000);
  if (Number.isNaN(date.getTime())) return String(locktimeSecs);
  return date.toISOString().slice(0, 10) + ' UTC';
}

export function describeLockAuthorization(
  status: P2pkAuthorizationStatus | undefined,
  lock?: P2pkLock | null,
): LockAuthorizationDescription {
  if (!lock || !status || status === 'unlocked') {
    return {
      canRedeem: true,
      tone: 'neutral',
      headline: 'Unlocked Bearer Note',
      detail: 'Anyone with the sealed QR code can redeem this note.',
    };
  }

  switch (status) {
    case 'authorized_recipient':
      return {
        canRedeem: true,
        tone: 'success',
        headline: 'Authorized to Unlock',
        detail: 'Your wallet Nostr key matches the recipient P2PK lock on this note.',
      };
    case 'authorized_refund':
      return {
        canRedeem: true,
        tone: 'success',
        headline: 'Refund Unlocked',
        detail: 'The locktime has passed and your wallet key is authorized to reclaim this note.',
      };
    case 'locked_until_refund': {
      const dateStr = lock.locktime ? formatLocktimeDate(lock.locktime) : 'expiry';
      return {
        canRedeem: false,
        tone: 'warning',
        headline: `Refundable After ${dateStr}`,
        detail: `Only the recipient can redeem before ${dateStr}. Your refund key unlocks after that date.`,
      };
    }
    case 'missing_key':
      return {
        canRedeem: false,
        tone: 'error',
        headline: 'Nostr Key Required',
        detail: 'This note is P2PK-locked. Configure your Nostr private key in Settings > Nostr to redeem.',
      };
    case 'needs_cosigners':
      return {
        canRedeem: false,
        tone: 'warning',
        headline: `${lock.n_sigs ?? 2}-of-${1 + (lock.extra_pubkeys?.length ?? 0)} Multisig Required`,
        detail: 'This note requires multiple co-signer signatures and cannot be unlocked by a single wallet.',
      };
    case 'unauthorized':
      return {
        canRedeem: false,
        tone: 'error',
        headline: 'Locked to Another Key',
        detail: `Only ${formatShortPubkey(lock.pubkey)} can unlock and redeem this note.`,
      };
  }
}
