import {
  finalizeEvent,
  getPublicKey,
  nip19,
  nip44,
  Relay,
  verifyEvent,
  type Event,
  type EventTemplate,
  type Filter,
  type VerifiedEvent,
} from 'nostr-tools';
import type { Contact, ContactType } from '../types/addressBook';

export const NOSTR_BACKUP_KIND = 30078;
export const NOSTR_BACKUP_D_TAG = 'bitnotes-wallet-backup-v1';
export const DEFAULT_BACKUP_RELAYS: readonly string[] = [
  'wss://relay.damus.io',
  'wss://nos.lol',
  'wss://relay.primal.net',
];

const MAX_BACKUP_PLAINTEXT_BYTES = 60_000;
const MAX_ENCRYPTED_CONTENT_CHARS = 128_000;
const VALID_CONTACT_TYPES = new Set<ContactType>(['momo', 'lightning', 'onchain']);

export interface WalletBackupPayloadV1 {
  v: 1;
  revision: number;
  updatedAt: number;
  mints: string[];
  preferredMintUrl: string | null;
  customNostrKeyHex: string | null;
  relays: string[];
  contacts: Contact[];
}

export interface DecryptedWalletBackup {
  payload: WalletBackupPayloadV1;
  eventId: string;
  createdAt: number;
  contactsTruncated?: boolean;
}

export interface BackupPublishResult {
  eventId: string;
  revision: number;
  updatedAt: number;
  succeededRelays: string[];
  failedRelays: Array<{ relay: string; reason: string }>;
}

export interface BackupRelayConnection {
  url: string;
  publish(event: Event): Promise<string>;
  subscribe(
    filters: Filter[],
    params: {
      onevent: (event: Event) => void;
      oneose?: () => void;
      onclose?: (reason: string) => void;
    },
  ): { close: () => void };
  auth(signAuth: (event: EventTemplate) => Promise<VerifiedEvent>): Promise<string>;
  close(): void;
}

export type RelayConnector = (url: string) => Promise<BackupRelayConnection>;

const textEncoder = new TextEncoder();

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim().toLowerCase();
  if (clean.length === 0 || clean.length % 2 !== 0 || !/^[0-9a-f]+$/.test(clean)) {
    throw new Error('Invalid hex string');
  }
  const bytes = new Uint8Array(clean.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

export function normalizeMintUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return '';
  }
}

export function normalizeMintUrls(urls: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of urls) {
    const norm = normalizeMintUrl(raw);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

export function normalizeRelayUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  const withScheme = /^wss?:\/\//i.test(trimmed) ? trimmed : `wss://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return '';
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return '';
  }
}

export function normalizeRelayUrls(urls: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of urls) {
    const norm = normalizeRelayUrl(raw);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

/** Always publish to both default bootstrap relays and any custom user relays. */
export function mergeBackupRelays(userRelays: readonly string[]): string[] {
  return normalizeRelayUrls([...DEFAULT_BACKUP_RELAYS, ...userRelays]);
}

export function deriveNpubFromPrivateKeyHex(privKeyHex: string): string {
  const pubkeyHex = getPublicKey(hexToBytes(privKeyHex));
  return nip19.npubEncode(pubkeyHex);
}

function isValidPrivateKeyHex(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value.trim());
}

function sanitizeContact(raw: unknown): Contact | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' ? obj.id.trim() : '';
  const name = typeof obj.name === 'string' ? obj.name.trim() : '';
  const type = typeof obj.type === 'string' ? (obj.type as ContactType) : null;
  const value = typeof obj.value === 'string' ? obj.value.trim() : '';
  if (!id || !name || !type || !VALID_CONTACT_TYPES.has(type) || !value) {
    return null;
  }
  const createdAt =
    typeof obj.createdAt === 'number' && Number.isFinite(obj.createdAt) ? obj.createdAt : Date.now();
  const lastUsedAt =
    typeof obj.lastUsedAt === 'number' && Number.isFinite(obj.lastUsedAt)
      ? obj.lastUsedAt
      : createdAt;
  const useCount =
    typeof obj.useCount === 'number' && Number.isFinite(obj.useCount) && obj.useCount >= 0
      ? Math.floor(obj.useCount)
      : 1;

  const contact: Contact = {
    id,
    name,
    type,
    value,
    createdAt,
    lastUsedAt,
    useCount,
    isFavorite: Boolean(obj.isFavorite),
  };
  if (typeof obj.network === 'string' && obj.network.trim()) {
    contact.network = obj.network.trim();
  }
  if (typeof obj.currency === 'string' && obj.currency.trim()) {
    contact.currency = obj.currency.trim();
  }
  if (typeof obj.notes === 'string' && obj.notes.trim()) {
    contact.notes = obj.notes.trim();
  }
  return contact;
}

function sortContactsForRetention(contacts: readonly Contact[]): Contact[] {
  return [...contacts].sort((a, b) => {
    const favDelta = Number(Boolean(b.isFavorite)) - Number(Boolean(a.isFavorite));
    if (favDelta !== 0) return favDelta;
    if (b.lastUsedAt !== a.lastUsedAt) return b.lastUsedAt - a.lastUsedAt;
    return b.useCount - a.useCount;
  });
}

export function buildBackupSnapshot(input: {
  revision: number;
  updatedAt?: number;
  mints: readonly string[];
  preferredMintUrl: string | null;
  customNostrKeyHex: string | null;
  relays: readonly string[];
  contacts: readonly Contact[];
}): WalletBackupPayloadV1 {
  const mints = normalizeMintUrls(input.mints);
  const preferred = input.preferredMintUrl ? normalizeMintUrl(input.preferredMintUrl) : null;
  const preferredMintUrl = preferred && mints.includes(preferred) ? preferred : (mints[0] ?? null);
  const customNostrKeyHex =
    input.customNostrKeyHex && isValidPrivateKeyHex(input.customNostrKeyHex)
      ? input.customNostrKeyHex.trim().toLowerCase()
      : null;
  const relays = normalizeRelayUrls(input.relays);
  const sanitizedContacts = sortContactsForRetention(
    input.contacts.map((c) => sanitizeContact(c)).filter((c): c is Contact => c !== null),
  );

  const base: WalletBackupPayloadV1 = {
    v: 1,
    revision: Math.max(1, Math.floor(input.revision)),
    updatedAt: input.updatedAt ?? Math.floor(Date.now() / 1000),
    mints,
    preferredMintUrl,
    customNostrKeyHex,
    relays: relays.length > 0 ? relays : [...DEFAULT_BACKUP_RELAYS],
    contacts: sanitizedContacts,
  };

  // Ensure NIP-44 v2 plaintext limit (< 65,535 bytes) is never exceeded.
  if (textEncoder.encode(JSON.stringify(base)).length <= MAX_BACKUP_PLAINTEXT_BYTES) {
    return base;
  }

  const trimmedContacts: Contact[] = [];
  for (const contact of sanitizedContacts) {
    trimmedContacts.push(contact);
    const candidate: WalletBackupPayloadV1 = { ...base, contacts: trimmedContacts };
    if (textEncoder.encode(JSON.stringify(candidate)).length > MAX_BACKUP_PLAINTEXT_BYTES) {
      trimmedContacts.pop();
      break;
    }
  }
  return { ...base, contacts: trimmedContacts };
}

/**
 * Stable fingerprint of the backed-up wallet configuration, ignoring timestamps
 * and revision numbers so unchanged state never triggers redundant relay publishes.
 */
export function canonicalBackupFingerprint(input: {
  mints: readonly string[];
  preferredMintUrl: string | null;
  customNostrKeyHex: string | null;
  relays: readonly string[];
  contacts: readonly Contact[];
}): string {
  const mints = normalizeMintUrls(input.mints).sort();
  const preferred = input.preferredMintUrl ? normalizeMintUrl(input.preferredMintUrl) : null;
  const customKey =
    input.customNostrKeyHex && isValidPrivateKeyHex(input.customNostrKeyHex)
      ? input.customNostrKeyHex.trim().toLowerCase()
      : null;
  const relays = normalizeRelayUrls(input.relays).sort();
  const contacts = input.contacts
    .map((c) => sanitizeContact(c))
    .filter((c): c is Contact => c !== null)
    .map((c) => ({
      id: c.id,
      name: c.name,
      type: c.type,
      value: c.value,
      network: c.network ?? '',
      currency: c.currency ?? '',
      notes: c.notes ?? '',
      isFavorite: Boolean(c.isFavorite),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));

  return JSON.stringify({
    v: 1,
    mints,
    preferredMintUrl: preferred,
    customNostrKeyHex: customKey,
    relays,
    contacts,
  });
}

export function encryptBackupEvent(
  backupPrivKeyHex: string,
  payload: WalletBackupPayloadV1,
): VerifiedEvent {
  const privKeyBytes = hexToBytes(backupPrivKeyHex);
  const pubkeyHex = getPublicKey(privKeyBytes);
  const conversationKey = nip44.v2.utils.getConversationKey(privKeyBytes, pubkeyHex);
  const plaintext = JSON.stringify(payload);
  if (textEncoder.encode(plaintext).length > MAX_BACKUP_PLAINTEXT_BYTES) {
    throw new Error('Backup payload exceeds maximum NIP-44 size');
  }
  const ciphertext = nip44.v2.encrypt(plaintext, conversationKey);
  return finalizeEvent(
    {
      kind: NOSTR_BACKUP_KIND,
      created_at: payload.updatedAt,
      tags: [['d', NOSTR_BACKUP_D_TAG]],
      content: ciphertext,
    },
    privKeyBytes,
  );
}

export function decryptBackupEvent(
  backupPrivKeyHex: string,
  event: Event,
): DecryptedWalletBackup | null {
  try {
    if (!event || event.kind !== NOSTR_BACKUP_KIND) return null;
    if (
      typeof event.content !== 'string' ||
      event.content.length === 0 ||
      event.content.length > MAX_ENCRYPTED_CONTENT_CHARS
    ) {
      return null;
    }
    const hasTag =
      Array.isArray(event.tags) &&
      event.tags.some((t) => Array.isArray(t) && t[0] === 'd' && t[1] === NOSTR_BACKUP_D_TAG);
    if (!hasTag) return null;

    const privKeyBytes = hexToBytes(backupPrivKeyHex);
    const expectedPubkey = getPublicKey(privKeyBytes);
    if (event.pubkey !== expectedPubkey) return null;
    const plainEvent: Event = {
      id: event.id,
      pubkey: event.pubkey,
      created_at: event.created_at,
      kind: event.kind,
      tags: event.tags,
      content: event.content,
      sig: event.sig,
    };
    if (!verifyEvent(plainEvent)) return null;

    const conversationKey = nip44.v2.utils.getConversationKey(privKeyBytes, expectedPubkey);
    const plaintext = nip44.v2.decrypt(event.content, conversationKey);
    const parsed: unknown = JSON.parse(plaintext);
    if (!parsed || typeof parsed !== 'object') return null;

    const obj = parsed as Record<string, unknown>;
    if (obj.v !== 1) return null;
    const revision =
      typeof obj.revision === 'number' && Number.isFinite(obj.revision) && obj.revision >= 1
        ? Math.floor(obj.revision)
        : 1;
    const updatedAt =
      typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) && obj.updatedAt > 0
        ? Math.floor(obj.updatedAt)
        : event.created_at;
    const rawMints = Array.isArray(obj.mints)
      ? obj.mints.filter((m): m is string => typeof m === 'string')
      : [];
    const rawRelays = Array.isArray(obj.relays)
      ? obj.relays.filter((r): r is string => typeof r === 'string')
      : [];
    const rawContacts = Array.isArray(obj.contacts) ? obj.contacts : [];
    const customKey =
      typeof obj.customNostrKeyHex === 'string' && isValidPrivateKeyHex(obj.customNostrKeyHex)
        ? obj.customNostrKeyHex.trim().toLowerCase()
        : null;
    const preferredMintUrl =
      typeof obj.preferredMintUrl === 'string' ? normalizeMintUrl(obj.preferredMintUrl) || null : null;

    const payload = buildBackupSnapshot({
      revision,
      updatedAt,
      mints: rawMints,
      preferredMintUrl,
      customNostrKeyHex: customKey,
      relays: rawRelays,
      contacts: rawContacts
        .map((c) => sanitizeContact(c))
        .filter((c): c is Contact => c !== null),
    });

    return {
      payload,
      eventId: event.id,
      createdAt: event.created_at,
    };
  } catch {
    return null;
  }
}

export function selectLatestBackup(
  events: readonly Event[],
  backupPrivKeyHex: string,
): DecryptedWalletBackup | null {
  let best: DecryptedWalletBackup | null = null;
  for (const event of events) {
    const candidate = decryptBackupEvent(backupPrivKeyHex, event);
    if (!candidate) continue;
    if (
      !best ||
      candidate.payload.revision > best.payload.revision ||
      (candidate.payload.revision === best.payload.revision &&
        candidate.createdAt > best.createdAt)
    ) {
      best = candidate;
    }
  }
  return best;
}

function requiresRelayAuth(reason: string): boolean {
  return /^(?:ERROR:\s*)?auth-required:/i.test(reason.trim());
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out`)), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

const defaultRelayConnector: RelayConnector = async (url) => {
  const relay = await Relay.connect(url);
  return relay as unknown as BackupRelayConnection;
};

export async function publishBackupToRelays(
  backupPrivKeyHex: string,
  payload: WalletBackupPayloadV1,
  relays: readonly string[],
  options?: {
    timeoutMs?: number;
    connectRelay?: RelayConnector;
  },
): Promise<BackupPublishResult> {
  const targetRelays = mergeBackupRelays(relays);
  const event = encryptBackupEvent(backupPrivKeyHex, payload);
  const privKeyBytes = hexToBytes(backupPrivKeyHex);
  const timeoutMs = options?.timeoutMs ?? 6000;
  const connectRelay = options?.connectRelay ?? defaultRelayConnector;
  const signAuth = async (template: EventTemplate): Promise<VerifiedEvent> =>
    finalizeEvent(template, privKeyBytes);

  const succeededRelays: string[] = [];
  const failedRelays: Array<{ relay: string; reason: string }> = [];

  await Promise.allSettled(
    targetRelays.map(async (relayUrl) => {
      let relay: BackupRelayConnection | null = null;
      try {
        relay = await withTimeout(connectRelay(relayUrl), timeoutMs, `Connect ${relayUrl}`);
        try {
          await withTimeout(relay.publish(event), timeoutMs, `Publish ${relayUrl}`);
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          if (!requiresRelayAuth(message)) throw err;
          await withTimeout(relay.auth(signAuth), timeoutMs, `Auth ${relayUrl}`);
          await withTimeout(relay.publish(event), timeoutMs, `Publish ${relayUrl}`);
        }
        succeededRelays.push(relayUrl);
      } catch (err: unknown) {
        failedRelays.push({
          relay: relayUrl,
          reason: err instanceof Error ? err.message : String(err),
        });
      } finally {
        try {
          relay?.close();
        } catch {
          // Ignore relay close errors
        }
      }
    }),
  );

  return {
    eventId: event.id,
    revision: payload.revision,
    updatedAt: payload.updatedAt,
    succeededRelays,
    failedRelays,
  };
}

export async function fetchBackupFromRelays(
  backupPrivKeyHex: string,
  relays: readonly string[] = DEFAULT_BACKUP_RELAYS,
  options?: {
    timeoutMs?: number;
    connectRelay?: RelayConnector;
  },
): Promise<DecryptedWalletBackup | null> {
  const targetRelays = normalizeRelayUrls(
    relays.length > 0 ? relays : [...DEFAULT_BACKUP_RELAYS],
  );
  const privKeyBytes = hexToBytes(backupPrivKeyHex);
  const pubkeyHex = getPublicKey(privKeyBytes);
  const timeoutMs = options?.timeoutMs ?? 6000;
  const connectRelay = options?.connectRelay ?? defaultRelayConnector;
  const signAuth = async (template: EventTemplate): Promise<VerifiedEvent> =>
    finalizeEvent(template, privKeyBytes);

  const filter: Filter = {
    kinds: [NOSTR_BACKUP_KIND],
    authors: [pubkeyHex],
    '#d': [NOSTR_BACKUP_D_TAG],
    limit: 5,
  };

  const collected: Event[] = [];

  await Promise.allSettled(
    targetRelays.map(async (relayUrl) => {
      let relay: BackupRelayConnection | null = null;
      try {
        relay = await withTimeout(connectRelay(relayUrl), timeoutMs, `Connect ${relayUrl}`);
        const events = await new Promise<Event[]>((resolve) => {
          const relayEvents: Event[] = [];
          let settled = false;
          let retriedAuth = false;
          let sub: { close: () => void } | null = null;

          const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try {
              sub?.close();
            } catch {
              // ignore
            }
            resolve(relayEvents);
          };

          const timer = setTimeout(finish, timeoutMs);

          const startSub = () => {
            if (!relay || settled) return;
            sub = relay.subscribe([filter], {
              onevent: (ev) => {
                relayEvents.push(ev);
              },
              oneose: () => finish(),
              onclose: (reason) => {
                if (!settled && !retriedAuth && requiresRelayAuth(reason) && relay) {
                  retriedAuth = true;
                  relay
                    .auth(signAuth)
                    .then(() => startSub())
                    .catch(() => finish());
                } else {
                  finish();
                }
              },
            });
          };

          startSub();
        });
        collected.push(...events);
      } catch {
        // Ignore individual relay errors and keep checking remaining relays
      } finally {
        try {
          relay?.close();
        } catch {
          // Ignore close errors
        }
      }
    }),
  );

  return selectLatestBackup(collected, backupPrivKeyHex);
}

/** Merge restored contacts into existing local contacts without duplicates. */
export function mergeAddressBookContacts(
  localContacts: readonly Contact[],
  backupContacts: readonly Contact[],
): Contact[] {
  const byKey = new Map<string, Contact>();
  const keyFor = (c: Contact) => `${c.type}:${c.value.trim().toLowerCase()}`;

  for (const contact of backupContacts) {
    const clean = sanitizeContact(contact);
    if (!clean) continue;
    byKey.set(keyFor(clean), clean);
  }
  for (const contact of localContacts) {
    const clean = sanitizeContact(contact);
    if (!clean) continue;
    const key = keyFor(clean);
    const existing = byKey.get(key);
    if (!existing || clean.lastUsedAt > existing.lastUsedAt) {
      byKey.set(key, clean);
    }
  }
  return sortContactsForRetention([...byKey.values()]);
}
