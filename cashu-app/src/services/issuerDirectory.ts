import { fetch as tauriFetch } from '@tauri-apps/plugin-http';
import { NPUB_DOMAIN } from '../constants.local';
import { formatPubkeyAsNpub } from './noteP2pk.ts';
import type { IssuerContactCandidate } from './issuerTrust.ts';

const CACHE_KEY = 'bitnotes_issuer_ln_cache_v1';
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 4000;

interface CachedIssuerEntry {
  address: string;
  verifiedAt: number;
}

type FetchJsonFn = (url: string, signal?: AbortSignal) => Promise<unknown | null>;

function readCache(): Record<string, CachedIssuerEntry> {
  if (typeof localStorage === 'undefined') return {};
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object'
      ? (parsed as Record<string, CachedIssuerEntry>)
      : {};
  } catch {
    return {};
  }
}

function writeCache(cache: Record<string, CachedIssuerEntry>): void {
  if (typeof localStorage === 'undefined') return;
  try {
    const entries = Object.entries(cache).slice(-100);
    localStorage.setItem(CACHE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // ignore storage quota errors
  }
}

export function getCachedIssuerAddress(issuerPubkey: string | null | undefined): string | null {
  const key = issuerPubkey?.trim().toLowerCase() ?? '';
  if (!key) return null;
  const entry = readCache()[key];
  if (!entry || typeof entry.address !== 'string') return null;
  if (Date.now() - entry.verifiedAt > CACHE_TTL_MS) return null;
  return entry.address;
}

function saveCachedIssuerAddress(issuerPubkey: string, address: string): void {
  const key = issuerPubkey.trim().toLowerCase();
  if (!key || !address) return;
  const cache = readCache();
  cache[key] = { address: address.toLowerCase(), verifiedAt: Date.now() };
  writeCache(cache);
}

export function parseLightningAddressParts(
  value: string | null | undefined,
): { name: string; domain: string; normalized: string } | null {
  const trimmed = value?.trim().toLowerCase() ?? '';
  const atIndex = trimmed.indexOf('@');
  if (atIndex <= 0 || atIndex !== trimmed.lastIndexOf('@')) return null;
  const name = trimmed.slice(0, atIndex);
  const domain = trimmed.slice(atIndex + 1);
  if (!name || !domain || !domain.includes('.') || /\s/.test(trimmed)) return null;
  return { name, domain, normalized: `${name}@${domain}` };
}

export function extractLnurlIdentifier(lnurlPayload: unknown): string | null {
  if (!lnurlPayload || typeof lnurlPayload !== 'object') return null;
  const metadata = (lnurlPayload as { metadata?: unknown }).metadata;
  if (typeof metadata !== 'string') return null;
  try {
    const entries: unknown = JSON.parse(metadata);
    if (!Array.isArray(entries)) return null;
    for (const entry of entries) {
      if (
        Array.isArray(entry) &&
        entry[0] === 'text/identifier' &&
        typeof entry[1] === 'string'
      ) {
        const parsed = parseLightningAddressParts(entry[1]);
        if (parsed) return parsed.normalized;
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function verifyNip05Pubkey(
  nip05Payload: unknown,
  localName: string,
  expectedXonlyHex: string,
): boolean {
  if (!nip05Payload || typeof nip05Payload !== 'object') return false;
  const names = (nip05Payload as { names?: unknown }).names;
  if (!names || typeof names !== 'object') return false;
  const expected = expectedXonlyHex.trim().toLowerCase();
  const targetName = localName.trim().toLowerCase();
  for (const [k, v] of Object.entries(names as Record<string, unknown>)) {
    if (k.toLowerCase() === targetName && typeof v === 'string' && v.trim().toLowerCase() === expected) {
      return true;
    }
  }
  return false;
}

async function defaultFetchJson(url: string, signal?: AbortSignal): Promise<unknown | null> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const onOuterAbort = () => controller.abort();
  signal?.addEventListener('abort', onOuterAbort, { once: true });

  try {
    const httpFetch = typeof tauriFetch === 'function' ? tauriFetch : globalThis.fetch;
    const response = await httpFetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timeoutId);
    signal?.removeEventListener('abort', onOuterAbort);
  }
}

export async function resolveIssuerLightningAddress(params: {
  issuerPubkey: string;
  contacts: readonly IssuerContactCandidate[];
  defaultDomain?: string;
  fetcher?: FetchJsonFn;
  signal?: AbortSignal;
}): Promise<string | null> {
  const xonly = params.issuerPubkey.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(xonly)) return null;

  const cached = getCachedIssuerAddress(xonly);
  if (cached) return cached;

  const fetchJson = params.fetcher ?? defaultFetchJson;
  const domain = (params.defaultDomain ?? NPUB_DOMAIN).trim().toLowerCase();
  const npub = formatPubkeyAsNpub(xonly);

  // 1. Check saved Lightning Address contacts via NIP-05 so we match human-readable handles
  const seenAddresses = new Set<string>();
  for (const contact of params.contacts) {
    if (params.signal?.aborted) return null;
    const parts = parseLightningAddressParts(contact.value);
    if (!parts || parts.name.startsWith('npub1') || seenAddresses.has(parts.normalized)) continue;
    seenAddresses.add(parts.normalized);

    const nip05Url = `https://${parts.domain}/.well-known/nostr.json?name=${encodeURIComponent(parts.name)}`;
    const payload = await fetchJson(nip05Url, params.signal);
    if (verifyNip05Pubkey(payload, parts.name, xonly)) {
      const bitnotesAddr = `${parts.name}@${domain}`;
      saveCachedIssuerAddress(xonly, bitnotesAddr);
      return bitnotesAddr;
    }
  }

  // 2. Fallback: look up human-readable handle via LNURL-pay on BitNotes domain and verify via NIP-05
  if (params.signal?.aborted || !domain) return null;
  const lnurlUrl = `https://${domain}/.well-known/lnurlp/${encodeURIComponent(npub)}`;
  const lnurlPayload = await fetchJson(lnurlUrl, params.signal);
  const identifier = extractLnurlIdentifier(lnurlPayload);
  if (identifier) {
    const parts = parseLightningAddressParts(identifier);
    if (parts && !parts.name.startsWith('npub1')) {
      const nip05Url = `https://${domain}/.well-known/nostr.json?name=${encodeURIComponent(parts.name)}`;
      const nip05Payload = await fetchJson(nip05Url, params.signal);
      if (verifyNip05Pubkey(nip05Payload, parts.name, xonly)) {
        const bitnotesAddr = `${parts.name}@${domain}`;
        saveCachedIssuerAddress(xonly, bitnotesAddr);
        return bitnotesAddr;
      }
    }
  }

  return null;
}
