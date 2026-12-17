import type { Contact } from '../types/addressBook';

export type SendDestination =
  | { kind: 'empty' }
  | { kind: 'momo-phone'; phone: string; formattedPhone: string }
  | { kind: 'lightning-address'; address: string }
  | { kind: 'lnurl'; lnurl: string }
  | { kind: 'lightning-invoice'; invoice: string; amountSats: number | null }
  | { kind: 'onchain'; address: string; amountSats: number | null; fallbackLightning?: string }
  | { kind: 'ecash-request'; request: string }
  | { kind: 'nostr-pubkey'; pubkey: string }
  | { kind: 'incoming-ecash'; token: string }
  | { kind: 'search'; query: string };

const LN_ADDRESS_RE = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
const LNURL_RE = /^lnurl1[a-z0-9]+$/i;
const BOLT11_RE = /^ln(?:bc|tb|bcrt)[a-z0-9]{10,}$/i;
const ONCHAIN_RE = /^([13mn2][a-km-zA-HJ-NP-Z1-9]{25,34}|(bc1|tb1|bcrt1)[a-z0-9]{11,87})$/i;
const NPUB_RE = /^npub1[02-9ac-hj-np-z]{58}$/i;

export function normalizeRwandaMomoPhone(raw: string): string | null {
  const cleaned = raw.trim().replace(/[\s\-()]/g, '');
  if (!cleaned) return null;
  if (/^\+?250(78|79)\d{7}$/.test(cleaned)) {
    return `0${cleaned.slice(-9)}`;
  }
  if (/^0(78|79)\d{7}$/.test(cleaned)) {
    return cleaned;
  }
  return null;
}

export function formatPhoneDisplay(raw: string): string {
  const normalized = normalizeRwandaMomoPhone(raw);
  if (normalized) {
    return `${normalized.slice(0, 3)} ${normalized.slice(3, 6)} ${normalized.slice(6)}`;
  }
  return raw.trim();
}

export function formatAddressSnippet(value: string, head = 12, tail = 8): string {
  const trimmed = value.trim();
  if (trimmed.length <= head + tail + 1) return trimmed;
  return `${trimmed.slice(0, head)}…${trimmed.slice(-tail)}`;
}

export function getContactInitials(name: string): string {
  const parts = name
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) {
    return parts[0].slice(0, 2).toUpperCase();
  }
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

function extractBip21(raw: string): {
  address: string;
  amountSats: number | null;
  fallbackLightning?: string;
} | null {
  const stripped = raw.replace(/^bitcoin:(?:\/\/)?/i, '');
  const [rawAddr, rawQuery] = stripped.split('?');
  const candidateAddr = (rawAddr ?? '').trim();
  if (!ONCHAIN_RE.test(candidateAddr)) return null;

  const isBech32 = /^(bc1|tb1|bcrt1)/i.test(candidateAddr);
  const address = isBech32 ? candidateAddr.toLowerCase() : candidateAddr;

  let amountSats: number | null = null;
  let fallbackLightning: string | undefined;

  if (rawQuery) {
    try {
      const params = new URLSearchParams(rawQuery);
      const amountParam = params.get('amount') ?? params.get('AMOUNT');
      if (amountParam) {
        const btc = Number.parseFloat(amountParam);
        if (Number.isFinite(btc) && btc > 0) {
          amountSats = Math.round(btc * 100_000_000);
        }
      }
      const lnParam = (params.get('lightning') ?? params.get('LIGHTNING') ?? '')
        .trim()
        .replace(/^lightning:/i, '');
      if (BOLT11_RE.test(lnParam) || LN_ADDRESS_RE.test(lnParam) || LNURL_RE.test(lnParam)) {
        fallbackLightning = lnParam.toLowerCase();
      }
    } catch {
      // Ignore malformed query parameters
    }
  }

  return { address, amountSats, fallbackLightning };
}

function parseBolt11AmountSats(invoice: string): number | null {
  const lower = invoice.trim().toLowerCase().replace(/^lightning:/, '');
  const sep = lower.lastIndexOf('1');
  if (sep <= 0) return null;
  const hrp = lower.slice(0, sep);
  const match = hrp.match(/^ln[a-z]+(\d+)([munp]?)$/);
  if (!match) return null;
  let val = Number.parseInt(match[1], 10);
  if (!Number.isFinite(val)) return null;
  const mult = match[2];
  if (mult === 'm') val *= 100_000;
  else if (mult === 'u') val *= 100;
  else if (mult === 'n') val *= 0.1;
  else if (mult === 'p') val *= 0.0001;
  else val *= 100_000_000;
  return Math.floor(val);
}

export function classifySendDestination(rawInput: string): SendDestination {
  const trimmed = rawInput.trim();
  if (!trimmed) return { kind: 'empty' };

  // Incoming Cashu token or Cash Link URL pasted into Send by mistake
  let tokenCandidate = trimmed;
  if (/^https?:/i.test(tokenCandidate)) {
    try {
      const url = new URL(tokenCandidate);
      const fromUrl =
        new URLSearchParams(url.hash.replace(/^#\/?/, '')).get('token') ??
        url.searchParams.get('token');
      if (fromUrl) {
        tokenCandidate = fromUrl.trim();
      }
    } catch {
      // Ignore invalid URL
    }
  }
  tokenCandidate = tokenCandidate.replace(/^cashu:(\/\/)?/i, '');
  if (/^cashu[AB][A-Za-z0-9_\-=+/]{8,}$/.test(tokenCandidate)) {
    return { kind: 'incoming-ecash', token: tokenCandidate };
  }

  // Cashu payment request (NUT-18: creqA, creqB, or legacy creq1)
  const creqCandidate = trimmed.replace(/^cashu:(\/\/)?/i, '');
  if (/^creq(?:[AB]|1)[A-Za-z0-9_\-=+/]{6,}$/i.test(creqCandidate)) {
    return { kind: 'ecash-request', request: creqCandidate };
  }

  // Nostr public key (npub)
  const npubCandidate = trimmed.replace(/^nostr:/i, '');
  if (NPUB_RE.test(npubCandidate)) {
    return { kind: 'nostr-pubkey', pubkey: npubCandidate.toLowerCase() };
  }

  // Lightning URI / Lightning Address / LNURL / BOLT11 Invoice
  const withoutLnPrefix = trimmed.replace(/^lightning:/i, '').trim();
  if (LN_ADDRESS_RE.test(withoutLnPrefix)) {
    return { kind: 'lightning-address', address: withoutLnPrefix.toLowerCase() };
  }
  if (LNURL_RE.test(withoutLnPrefix)) {
    return { kind: 'lnurl', lnurl: withoutLnPrefix.toLowerCase() };
  }
  if (BOLT11_RE.test(withoutLnPrefix)) {
    const invoice = withoutLnPrefix.toLowerCase();
    return {
      kind: 'lightning-invoice',
      invoice,
      amountSats: parseBolt11AmountSats(invoice),
    };
  }

  // On-chain Bitcoin address or BIP-21 URI
  const bip21 = extractBip21(trimmed);
  if (bip21) {
    return {
      kind: 'onchain',
      address: bip21.address,
      amountSats: bip21.amountSats,
      fallbackLightning: bip21.fallbackLightning,
    };
  }

  // MTN Rwanda Mobile Money phone number
  const momoPhone = normalizeRwandaMomoPhone(trimmed);
  if (momoPhone) {
    return {
      kind: 'momo-phone',
      phone: momoPhone,
      formattedPhone: formatPhoneDisplay(momoPhone),
    };
  }

  // Default: treat as a name / contact search query
  return { kind: 'search', query: trimmed };
}

export function sortAndFilterContacts(contacts: readonly Contact[], query: string): Contact[] {
  const q = query.trim().toLowerCase();
  const qDigits = q.replace(/\D/g, '');

  return contacts
    .filter((contact) => {
      if (!q) return true;
      if (contact.name.toLowerCase().includes(q)) return true;
      if (contact.value.toLowerCase().includes(q)) return true;
      if (contact.network && contact.network.toLowerCase().includes(q)) return true;
      if (qDigits.length >= 3) {
        const contactDigits = contact.value.replace(/\D/g, '');
        if (contactDigits.includes(qDigits)) return true;
      }
      return false;
    })
    .sort((a, b) => {
      const recencyDiff = (b.lastUsedAt || 0) - (a.lastUsedAt || 0);
      if (recencyDiff !== 0) return recencyDiff;
      if (Boolean(a.isFavorite) !== Boolean(b.isFavorite)) {
        return a.isFavorite ? -1 : 1;
      }
      return a.name.localeCompare(b.name);
    });
}
