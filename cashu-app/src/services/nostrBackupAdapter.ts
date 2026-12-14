import { invoke } from '@tauri-apps/api/core';
import {
  buildBackupSnapshot,
  canonicalBackupFingerprint,
  DEFAULT_BACKUP_RELAYS,
  deriveNpubFromPrivateKeyHex,
  fetchBackupFromRelays,
  mergeBackupRelays,
  publishBackupToRelays,
  type BackupPublishResult,
  type DecryptedWalletBackup,
} from './nostrBackup';
import { deriveNostrKeypair } from './nostrService';
import { useWalletStore } from '../store/wallet';
import { useNostrStore } from '../store/nostrStore';
import { useAddressBookStore } from '../store/addressBookStore';

const BACKUP_META_STORAGE_KEY = 'bitnotes-nostr-backup-meta';
const BACKUP_META_CHANGED_EVENT = 'bitnotes-nostr-backup-meta-changed';

export interface LocalBackupMeta {
  autoBackupEnabled: boolean;
  lastBackupAt: number | null;
  lastRevision: number;
  lastFingerprint: string | null;
  lastRelayCount: number;
  lastTotalRelays: number;
  lastError: string | null;
}

export interface MnemonicBackupKeyMaterial {
  backup_privkey_hex: string;
  seed_hex: string;
}

export interface MnemonicBackupPreview {
  backup: DecryptedWalletBackup | null;
  resolvedNpub: string;
  usesCustomNostrKey: boolean;
}

export interface BackupMintSyncResult {
  added_mints: string[];
  restored_sats: number;
}

const DEFAULT_BACKUP_META: LocalBackupMeta = {
  autoBackupEnabled: true,
  lastBackupAt: null,
  lastRevision: 0,
  lastFingerprint: null,
  lastRelayCount: 0,
  lastTotalRelays: DEFAULT_BACKUP_RELAYS.length,
  lastError: null,
};

export function readLocalBackupMeta(): LocalBackupMeta {
  try {
    const raw = localStorage.getItem(BACKUP_META_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_BACKUP_META };
    const parsed = JSON.parse(raw) as Partial<LocalBackupMeta>;
    return {
      autoBackupEnabled:
        typeof parsed.autoBackupEnabled === 'boolean' ? parsed.autoBackupEnabled : true,
      lastBackupAt: typeof parsed.lastBackupAt === 'number' ? parsed.lastBackupAt : null,
      lastRevision: typeof parsed.lastRevision === 'number' ? parsed.lastRevision : 0,
      lastFingerprint: typeof parsed.lastFingerprint === 'string' ? parsed.lastFingerprint : null,
      lastRelayCount: typeof parsed.lastRelayCount === 'number' ? parsed.lastRelayCount : 0,
      lastTotalRelays:
        typeof parsed.lastTotalRelays === 'number'
          ? parsed.lastTotalRelays
          : DEFAULT_BACKUP_RELAYS.length,
      lastError: typeof parsed.lastError === 'string' ? parsed.lastError : null,
    };
  } catch {
    return { ...DEFAULT_BACKUP_META };
  }
}

export function writeLocalBackupMeta(next: LocalBackupMeta): void {
  try {
    localStorage.setItem(BACKUP_META_STORAGE_KEY, JSON.stringify(next));
    window.dispatchEvent(new Event(BACKUP_META_CHANGED_EVENT));
  } catch {
    // Ignore storage quota errors
  }
}

export function clearLocalBackupMeta(): void {
  try {
    localStorage.removeItem(BACKUP_META_STORAGE_KEY);
    window.dispatchEvent(new Event(BACKUP_META_CHANGED_EVENT));
  } catch {
    // Ignore storage errors
  }
}

export function setAutoBackupEnabled(enabled: boolean): LocalBackupMeta {
  const current = readLocalBackupMeta();
  const next: LocalBackupMeta = { ...current, autoBackupEnabled: enabled };
  writeLocalBackupMeta(next);
  return next;
}

export function subscribeLocalBackupMeta(cb: () => void): () => void {
  window.addEventListener(BACKUP_META_CHANGED_EVENT, cb);
  return () => window.removeEventListener(BACKUP_META_CHANGED_EVENT, cb);
}

let inFlightPublish: Promise<BackupPublishResult> | null = null;

export async function publishCurrentWalletBackup(options?: {
  force?: boolean;
  timeoutMs?: number;
  customNostrKeyOverride?: string | null;
}): Promise<BackupPublishResult | null> {
  if (inFlightPublish) {
    return inFlightPublish;
  }

  const run = async (): Promise<BackupPublishResult | null> => {
    const meta = readLocalBackupMeta();
    const [backupPrivKeyHex, customNostrKeyHex] = await Promise.all([
      invoke<string>('get_backup_key_hex'),
      options?.customNostrKeyOverride !== undefined
        ? Promise.resolve(options.customNostrKeyOverride)
        : invoke<string | null>('get_custom_nostr_key'),
    ]);

    const walletState = useWalletStore.getState();
    const nostrState = useNostrStore.getState();
    const addressBookState = useAddressBookStore.getState();

    const mints = Object.keys(walletState.mintBalances || {});
    const relays = nostrState.relays;
    const preferredMintUrl = nostrState.preferredMintUrl;
    const contacts = addressBookState.contacts;

    const fingerprint = canonicalBackupFingerprint({
      mints,
      preferredMintUrl,
      customNostrKeyHex,
      relays,
      contacts,
    });

    if (!options?.force && meta.lastFingerprint === fingerprint && meta.lastBackupAt !== null) {
      return null;
    }

    const nextRevision = meta.lastRevision + 1;
    const payload = buildBackupSnapshot({
      revision: nextRevision,
      mints,
      preferredMintUrl,
      customNostrKeyHex,
      relays,
      contacts,
    });

    const targetRelays = mergeBackupRelays(relays);
    const result = await publishBackupToRelays(backupPrivKeyHex, payload, targetRelays, {
      timeoutMs: options?.timeoutMs ?? 6000,
    });

    if (result.succeededRelays.length > 0) {
      writeLocalBackupMeta({
        ...meta,
        lastBackupAt: result.updatedAt,
        lastRevision: result.revision,
        lastFingerprint: fingerprint,
        lastRelayCount: result.succeededRelays.length,
        lastTotalRelays: targetRelays.length,
        lastError: null,
      });
    } else {
      const errorMsg =
        result.failedRelays[0]?.reason || 'Could not reach any Nostr relay to publish backup';
      writeLocalBackupMeta({
        ...meta,
        lastRelayCount: 0,
        lastTotalRelays: targetRelays.length,
        lastError: errorMsg,
      });
    }

    return result;
  };

  const promise = run().finally(() => {
    inFlightPublish = null;
  });
  inFlightPublish = promise as Promise<BackupPublishResult>;
  return promise;
}

export async function previewBackupForMnemonic(
  mnemonic: string,
  timeoutMs = 6000,
): Promise<MnemonicBackupPreview> {
  const material = await invoke<MnemonicBackupKeyMaterial>('derive_backup_key_from_mnemonic', {
    mnemonic,
  });
  const backup = await fetchBackupFromRelays(material.backup_privkey_hex, DEFAULT_BACKUP_RELAYS, {
    timeoutMs,
  });

  const customKey = backup?.payload.customNostrKeyHex ?? null;
  const resolvedNpub = customKey
    ? deriveNpubFromPrivateKeyHex(customKey)
    : deriveNostrKeypair(material.seed_hex).npub;

  return {
    backup,
    resolvedNpub,
    usesCustomNostrKey: Boolean(customKey),
  };
}

export async function restoreBackupIntoUnlockedWallet(timeoutMs = 6000): Promise<{
  found: boolean;
  addedMints: string[];
  restoredSats: number;
  contactsCount: number;
  customKeyUpdated: boolean;
}> {
  const backupPrivKeyHex = await invoke<string>('get_backup_key_hex');
  const nostrState = useNostrStore.getState();
  const targetRelays = mergeBackupRelays(nostrState.relays);
  const backup = await fetchBackupFromRelays(backupPrivKeyHex, targetRelays, { timeoutMs });

  if (!backup) {
    return {
      found: false,
      addedMints: [],
      restoredSats: 0,
      contactsCount: 0,
      customKeyUpdated: false,
    };
  }

  const { payload } = backup;

  if (payload.relays.length > 0) {
    nostrState.setRelays(payload.relays);
  }
  if (payload.preferredMintUrl) {
    nostrState.setPreferredMint(payload.preferredMintUrl);
  }
  if (payload.contacts.length > 0) {
    useAddressBookStore.getState().mergeContacts(payload.contacts);
  }

  const syncRes = await invoke<BackupMintSyncResult>('sync_mints_from_backup', {
    mintUrls: payload.mints,
  });

  let customKeyUpdated = false;
  const currentCustomKey = await invoke<string | null>('get_custom_nostr_key');
  if (payload.customNostrKeyHex && payload.customNostrKeyHex !== currentCustomKey) {
    await invoke<boolean>('set_custom_nostr_key', { key: payload.customNostrKeyHex });
    customKeyUpdated = true;
  }

  const meta = readLocalBackupMeta();
  writeLocalBackupMeta({
    ...meta,
    lastBackupAt: payload.updatedAt,
    lastRevision: Math.max(meta.lastRevision, payload.revision),
    lastFingerprint: canonicalBackupFingerprint({
      mints: Object.keys(useWalletStore.getState().mintBalances || {}).concat(syncRes.added_mints),
      preferredMintUrl: payload.preferredMintUrl,
      customNostrKeyHex: payload.customNostrKeyHex ?? currentCustomKey,
      relays: useNostrStore.getState().relays,
      contacts: useAddressBookStore.getState().contacts,
    }),
    lastError: null,
  });

  await useWalletStore.getState().refreshWallet();

  return {
    found: true,
    addedMints: syncRes.added_mints,
    restoredSats: syncRes.restored_sats,
    contactsCount: payload.contacts.length,
    customKeyUpdated,
  };
}
