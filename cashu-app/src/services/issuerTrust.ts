import { formatPubkeyAsNpub, formatShortPubkey, parseNoteP2pkPubkey } from './noteP2pk.ts';

export type IssuerAttestationStatus = 'valid' | 'invalid' | 'none';

export interface IssuerContactCandidate {
  name: string;
  value: string;
  notes?: string;
}

export interface IssuerTrustPresentation {
  tone: 'trusted' | 'signed' | 'invalid' | 'none';
  headline: string;
  detail: string;
  npub: string | null;
  lightningAddress: string | null;
  matchedName: string | null;
  canTrust: boolean;
}

function normalizeToXonlyHex(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  // Support Lightning addresses whose local part is an npub (e.g. npub1...@bit-notes.com)
  const localPart = trimmed.includes('@') ? trimmed.split('@')[0]?.trim() ?? '' : trimmed;
  const candidate = localPart || trimmed;
  const parsed = parseNoteP2pkPubkey(candidate);
  if (parsed?.xonlyHex) {
    return parsed.xonlyHex.toLowerCase();
  }
  return null;
}

const BITNOTES_LN_DOMAIN = 'bit-notes.com';

function normalizeToBitNotesAddress(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  if (!trimmed || !trimmed.includes('@')) return null;
  const [name, domain] = trimmed.split('@');
  if (!name || !domain || !domain.includes('.')) return null;
  return `${name.toLowerCase()}@${BITNOTES_LN_DOMAIN}`;
}

export function resolveIssuerTrust(params: {
  status: IssuerAttestationStatus | undefined;
  issuerPubkey: string | null | undefined;
  contacts: readonly IssuerContactCandidate[];
  ownPubkeyOrNpub?: string | null;
  ownLightningAddress?: string | null;
  resolvedLightningAddress?: string | null;
}): IssuerTrustPresentation {
  const status = params.status ?? 'none';
  const rawPubkey = params.issuerPubkey?.trim().toLowerCase() ?? '';

  if (status === 'none' || !rawPubkey) {
    return {
      tone: 'none',
      headline: 'Unattested note',
      detail: 'No issuer signature included on this note.',
      npub: null,
      lightningAddress: null,
      matchedName: null,
      canTrust: false,
    };
  }

  const npub = formatPubkeyAsNpub(rawPubkey);
  const shortId = formatShortPubkey(rawPubkey);
  const resolvedLn = normalizeToBitNotesAddress(params.resolvedLightningAddress);

  if (status === 'invalid') {
    return {
      tone: 'invalid',
      headline: 'Invalid issuer signature',
      detail: 'The issuer signature does not match this note. It may have been tampered with.',
      npub,
      lightningAddress: null,
      matchedName: null,
      canTrust: false,
    };
  }

  const ownHex = params.ownPubkeyOrNpub ? normalizeToXonlyHex(params.ownPubkeyOrNpub) : null;
  if (ownHex && ownHex === rawPubkey) {
    const ownLn = normalizeToBitNotesAddress(params.ownLightningAddress);
    return {
      tone: 'trusted',
      headline: 'Issued by You',
      detail: ownLn
        ? `Verified offline · ${ownLn}`
        : `Verified offline with your Nostr issuer key (${shortId}).`,
      npub,
      lightningAddress: ownLn,
      matchedName: 'You',
      canTrust: false,
    };
  }

  const matched = params.contacts.find((contact) => {
    const valHex = normalizeToXonlyHex(contact.value);
    if (valHex && valHex === rawPubkey) return true;
    const lowerVal = contact.value.trim().toLowerCase();
    const normalizedContactLn = normalizeToBitNotesAddress(contact.value);
    if (resolvedLn && (lowerVal === resolvedLn || normalizedContactLn === resolvedLn)) return true;
    const lowerNotes = (contact.notes ?? '').toLowerCase();
    return (
      lowerVal.includes(rawPubkey) ||
      lowerVal.includes(npub.toLowerCase()) ||
      lowerNotes.includes(rawPubkey) ||
      lowerNotes.includes(npub.toLowerCase())
    );
  });

  if (matched) {
    const matchedLn = resolvedLn ?? normalizeToBitNotesAddress(matched.value);
    return {
      tone: 'trusted',
      headline: `Issued by ${matched.name}`,
      detail: matchedLn
        ? `Verified · ${matchedLn}`
        : `Verified offline with saved contact key (${shortId}).`,
      npub,
      lightningAddress: matchedLn,
      matchedName: matched.name,
      canTrust: false,
    };
  }

  if (resolvedLn) {
    return {
      tone: 'signed',
      headline: `Issued by ${resolvedLn}`,
      detail: 'Cryptographic issuer signature verified.',
      npub,
      lightningAddress: resolvedLn,
      matchedName: null,
      canTrust: true,
    };
  }

  return {
    tone: 'signed',
    headline: `Signed by ${shortId}`,
    detail: 'Cryptographic issuer signature verified offline.',
    npub,
    lightningAddress: null,
    matchedName: null,
    canTrust: false,
  };
}
