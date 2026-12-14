import { useEffect, useMemo, useRef, useState } from 'react';
import { useWalletStore } from '../store/wallet';
import { useNostrStore } from '../store/nostrStore';
import { useAddressBookStore } from '../store/addressBookStore';
import {
  publishCurrentWalletBackup,
  readLocalBackupMeta,
  subscribeLocalBackupMeta,
} from '../services/nostrBackupAdapter';
import { canonicalBackupFingerprint } from '../services/nostrBackup';

const AUTO_BACKUP_DEBOUNCE_MS = 2500;

/**
 * Watches active mints, Nostr relays, preferred mint, and Address Book contacts
 * while the wallet is unlocked, automatically publishing a NIP-44 encrypted
 * backup to Nostr relays whenever configuration changes and auto-backup is on.
 */
export const useNostrBackupSync = () => {
  const isInitialized = useWalletStore((s) => s.isInitialized);
  const mintBalances = useWalletStore((s) => s.mintBalances);
  const relays = useNostrStore((s) => s.relays);
  const preferredMintUrl = useNostrStore((s) => s.preferredMintUrl);
  const contacts = useAddressBookStore((s) => s.contacts);

  const [autoBackupEnabled, setAutoBackupEnabled] = useState<boolean>(
    () => readLocalBackupMeta().autoBackupEnabled,
  );
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return subscribeLocalBackupMeta(() => {
      setAutoBackupEnabled(readLocalBackupMeta().autoBackupEnabled);
    });
  }, []);

  const mintUrls = useMemo(() => Object.keys(mintBalances || {}).sort(), [mintBalances]);

  const watchKey = useMemo(
    () =>
      canonicalBackupFingerprint({
        mints: mintUrls,
        preferredMintUrl,
        customNostrKeyHex: null,
        relays,
        contacts,
      }),
    [mintUrls, preferredMintUrl, relays, contacts],
  );

  useEffect(() => {
    if (!isInitialized || !autoBackupEnabled) return;
    if (mintUrls.length === 0 && contacts.length === 0) return;

    if (timerRef.current) {
      clearTimeout(timerRef.current);
    }

    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      void publishCurrentWalletBackup({ force: false }).catch(() => {
        // Background sync failures are recorded in backup metadata and retried later.
      });
    }, AUTO_BACKUP_DEBOUNCE_MS);

    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [isInitialized, autoBackupEnabled, watchKey, mintUrls.length, contacts.length]);
};
