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
  matchedName: string | null;
  canTrust: boolean;
}

function normalizeToXonlyHex(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const parsed = parseNoteP2pkPubkey(trimmed);
  if (parsed?.xonlyHex) {
    return parsed.xonlyHex.toLowerCase();
  }
  return null;
}

export function resolveIssuerTrust(params: {
  status: IssuerAttestationStatus | undefined;
  issuerPubkey: string | null | undefined;
  contacts: readonly IssuerContactCandidate[];
  ownPubkeyOrNpub?: string | null;
}): IssuerTrustPresentation {
  const status = params.status ?? 'none';
  const rawPubkey = params.issuerPubkey?.trim().toLowerCase() ?? '';

  if (status === 'none' || !rawPubkey) {
    return {
      tone: 'none',
      headline: 'Unattested note',
      detail: 'No issuer signature included on this note.',
      npub: null,
      matchedName: null,
      canTrust: false,
    };
  }

  const npub = formatPubkeyAsNpub(rawPubkey);
  const shortId = formatShortPubkey(rawPubkey);

  if (status === 'invalid') {
    return {
      tone: 'invalid',
      headline: 'Invalid issuer signature',
      detail: 'The issuer signature does not match this note. It may have been tampered with.',
      npub,
      matchedName: null,
      canTrust: false,
    };
  }

  const ownHex = params.ownPubkeyOrNpub ? normalizeToXonlyHex(params.ownPubkeyOrNpub) : null;
  if (ownHex && ownHex === rawPubkey) {
    return {
      tone: 'trusted',
      headline: 'Issued by You',
      detail: `Verified offline with your Nostr issuer key (${shortId}).`,
      npub,
      matchedName: 'You',
      canTrust: false,
    };
  }

  const matched = params.contacts.find((contact) => {
    const valHex = normalizeToXonlyHex(contact.value);
    if (valHex && valHex === rawPubkey) return true;
    const lowerVal = contact.value.toLowerCase();
    const lowerNotes = (contact.notes ?? '').toLowerCase();
    return (
      lowerVal.includes(rawPubkey) ||
      lowerVal.includes(npub.toLowerCase()) ||
      lowerNotes.includes(rawPubkey) ||
      lowerNotes.includes(npub.toLowerCase())
    );
  });

  if (matched) {
    return {
      tone: 'trusted',
      headline: `Issued by ${matched.name}`,
      detail: `Verified offline with trusted issuer key (${shortId}).`,
      npub,
      matchedName: matched.name,
      canTrust: false,
    };
  }

  return {
    tone: 'signed',
    headline: `Signed by ${shortId}`,
    detail: 'Signature is cryptographically valid offline, but this issuer is not in your contacts yet.',
    npub,
    matchedName: null,
    canTrust: true,
  };
}
