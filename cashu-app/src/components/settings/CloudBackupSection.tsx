import React, { useEffect, useState } from 'react';
import {
  CloudDownload,
  CloudOff,
  ChevronDown,
  RefreshCw,
  Download,
  CheckCircle2,
  AlertCircle,
} from 'lucide-react';
import { toast } from 'react-hot-toast';
import { invoke } from '@tauri-apps/api/core';
import { useWalletStore } from '../../store/wallet';
import { useNostrStore } from '../../store/nostrStore';
import { useAddressBookStore } from '../../store/addressBookStore';
import {
  publishCurrentWalletBackup,
  readLocalBackupMeta,
  restoreBackupIntoUnlockedWallet,
  setAutoBackupEnabled,
  subscribeLocalBackupMeta,
  type LocalBackupMeta,
} from '../../services/nostrBackupAdapter';
import { PrimaryActionButton } from '../shared/PrimaryActionButton';
import { getErrorMessage } from '../../utils/error';

interface CloudBackupSectionProps {
  isExpanded?: boolean;
  onToggle?: () => void;
}

function formatBackupTime(unixSeconds: number | null): string {
  if (!unixSeconds) return 'Not backed up yet';
  const date = new Date(unixSeconds * 1000);
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

export const CloudBackupSection: React.FC<CloudBackupSectionProps> = ({
  isExpanded: isExpandedProp,
  onToggle,
}) => {
  const mintBalances = useWalletStore((s) => s.mintBalances);
  const relays = useNostrStore((s) => s.relays);
  const contacts = useAddressBookStore((s) => s.contacts);

  const [internalExpanded, setInternalExpanded] = useState(false);
  const isExpanded = isExpandedProp !== undefined ? isExpandedProp : internalExpanded;
  const toggleExpanded = onToggle || (() => setInternalExpanded((prev) => !prev));

  const [meta, setMeta] = useState<LocalBackupMeta>(() => readLocalBackupMeta());
  const [hasCustomNsec, setHasCustomNsec] = useState(false);
  const [isBackingUp, setIsBackingUp] = useState(false);
  const [isSyncingFromBackup, setIsSyncingFromBackup] = useState(false);

  useEffect(() => {
    const unsub = subscribeLocalBackupMeta(() => {
      setMeta(readLocalBackupMeta());
    });
    invoke<string | null>('get_custom_nostr_key')
      .then((key) => setHasCustomNsec(Boolean(key)))
      .catch(() => undefined);
    return unsub;
  }, []);

  const mintCount = Object.keys(mintBalances || {}).length;

  const handleToggleAutoBackup = () => {
    const next = setAutoBackupEnabled(!meta.autoBackupEnabled);
    setMeta(next);
    toast.success(
      next.autoBackupEnabled
        ? 'Automatic wallet backup enabled'
        : 'Automatic wallet backup paused',
    );
  };

  const handleManualBackup = async () => {
    setIsBackingUp(true);
    try {
      const result = await publishCurrentWalletBackup({ force: true });
      if (!result) return;
      if (result.succeededRelays.length > 0) {
        const total = result.succeededRelays.length + result.failedRelays.length;
        toast.success(
          `Wallet backup saved to ${result.succeededRelays.length}/${total} Nostr relays`,
        );
      } else {
        toast.error(result.failedRelays[0]?.reason || 'Could not reach any Nostr relay');
      }
    } catch (err: unknown) {
      toast.error(`Backup failed: ${getErrorMessage(err, 'Unknown error')}`);
    } finally {
      setIsBackingUp(false);
    }
  };

  const handleSyncFromBackup = async () => {
    setIsSyncingFromBackup(true);
    try {
      const res = await restoreBackupIntoUnlockedWallet();
      if (!res.found) {
        toast.error('No wallet backup found on Nostr relays for this recovery phrase');
        return;
      }
      const parts: string[] = [];
      if (res.addedMints.length > 0) parts.push(`${res.addedMints.length} mint(s) added`);
      if (res.restoredSats > 0) parts.push(`+${res.restoredSats.toLocaleString()} sats restored`);
      if (res.contactsCount > 0) parts.push(`${res.contactsCount} contact(s) synced`);
      if (res.customKeyUpdated) parts.push('custom Nostr key restored (lock & unlock to apply)');

      toast.success(
        parts.length > 0
          ? `Backup synced: ${parts.join(', ')}.`
          : 'Wallet is already up to date with backup.',
      );
    } catch (err: unknown) {
      toast.error(`Failed to sync backup: ${getErrorMessage(err, 'Unknown error')}`);
    } finally {
      setIsSyncingFromBackup(false);
    }
  };

  return (
    <section className="bg-surface-container-high rounded-xl border border-outline-variant overflow-hidden">
      <div
        className="flex items-center justify-between p-4 md:p-6 cursor-pointer hover:bg-surface-container-highest transition-colors select-none"
        onClick={toggleExpanded}
      >
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-10 h-10 rounded-full bg-primary/10 flex items-center justify-center text-primary border border-primary/20 shrink-0">
            {meta.autoBackupEnabled ? <CloudDownload size={20} /> : <CloudOff size={20} />}
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="text-body-md font-body-md font-bold text-on-surface mb-0.5">
              Wallet Backup
            </h2>
            <p className="text-xs sm:text-sm text-on-surface-variant leading-relaxed truncate">
              Mints, identity &amp; contacts
            </p>
          </div>
        </div>

        <div className="text-on-surface-variant shrink-0">
          <ChevronDown
            size={20}
            className={`transition-transform duration-300 ease-[cubic-bezier(0.16,1,0.3,1)] ${
              isExpanded ? 'rotate-180 text-primary' : 'text-on-surface-variant'
            }`}
          />
        </div>
      </div>

      <div className={isExpanded ? 'accordion-content-expand' : 'accordion-content-collapse'}>
        <div
          className={`accordion-inner-content ${
            isExpanded ? 'accordion-inner-content-open' : 'accordion-inner-content-closed'
          }`}
        >
          <div className="px-4 sm:px-6 pb-4 sm:pb-6 pt-3 border-t border-outline-variant space-y-3.5 sm:space-y-4">
            {/* Auto-backup toggle */}
            <div className="p-3.5 sm:p-4 bg-surface-container-highest rounded-xl border border-outline-variant space-y-2">
              <div className="flex items-center justify-between gap-3">
                <div className="font-bold text-on-surface text-sm">Automatic Backup</div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={meta.autoBackupEnabled}
                  aria-label="Toggle automatic wallet backup"
                  onClick={handleToggleAutoBackup}
                  className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-primary focus-visible:outline-offset-2 ${
                    meta.autoBackupEnabled
                      ? 'bg-primary'
                      : 'bg-surface-container border border-outline-variant'
                  }`}
                >
                  <span
                    className={`inline-block h-4 w-4 transform rounded-full transition-transform ${
                      meta.autoBackupEnabled
                        ? 'translate-x-6 bg-on-primary'
                        : 'translate-x-1 bg-on-surface-variant'
                    }`}
                  />
                </button>
              </div>
              <p className="text-xs text-on-surface-variant leading-relaxed">
                Encrypts active mints, Nostr key, relays &amp; contacts to your recovery phrase on Nostr relays.
              </p>
            </div>

            {/* Backup status summary */}
            <div className="p-3.5 sm:p-4 bg-surface-container rounded-xl border border-outline-variant space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-on-surface-variant">
                  Status
                </span>
                {meta.lastError ? (
                  <span className="inline-flex items-center gap-1 text-xs font-medium text-error">
                    <AlertCircle size={13} />
                    <span>Sync pending</span>
                  </span>
                ) : meta.lastBackupAt ? (
                  <span className="inline-flex items-center gap-1 text-xs font-medium text-primary">
                    <CheckCircle2 size={13} />
                    <span>
                      {meta.lastRelayCount}/{meta.lastTotalRelays} relays
                    </span>
                  </span>
                ) : (
                  <span className="text-xs text-on-surface-variant">Not synced yet</span>
                )}
              </div>

              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="text-on-surface-variant shrink-0">Last backup</span>
                <span className="font-mono text-on-surface text-right truncate">
                  {formatBackupTime(meta.lastBackupAt)}
                </span>
              </div>

              <div className="flex flex-wrap gap-1.5 pt-1">
                <span className="px-2.5 py-1 rounded-full text-[11px] font-medium bg-surface-container-highest border border-outline-variant text-on-surface">
                  {mintCount} {mintCount === 1 ? 'mint' : 'mints'}
                </span>
                <span className="px-2.5 py-1 rounded-full text-[11px] font-medium bg-surface-container-highest border border-outline-variant text-on-surface">
                  {contacts.length} {contacts.length === 1 ? 'contact' : 'contacts'}
                </span>
                <span className="px-2.5 py-1 rounded-full text-[11px] font-medium bg-surface-container-highest border border-outline-variant text-on-surface">
                  {relays.length} {relays.length === 1 ? 'relay' : 'relays'}
                </span>
                <span className="px-2.5 py-1 rounded-full text-[11px] font-medium bg-surface-container-highest border border-outline-variant text-on-surface">
                  {hasCustomNsec ? 'Custom Nostr key' : 'Seed Nostr key'}
                </span>
              </div>

              {meta.lastError && (
                <p className="text-xs text-error leading-snug pt-1 break-words">{meta.lastError}</p>
              )}
            </div>

            {/* Manual actions */}
            <div className="flex flex-col sm:flex-row gap-2.5">
              <PrimaryActionButton
                type="button"
                loading={isBackingUp}
                disabled={isSyncingFromBackup}
                onClick={handleManualBackup}
                aria-label="Back up wallet configuration now"
                className="flex-1 min-h-11 py-2.5 px-4 rounded-xl text-xs sm:text-sm font-bold flex items-center justify-center gap-2"
              >
                <RefreshCw size={15} className={isBackingUp ? 'animate-spin' : ''} />
                <span>{isBackingUp ? 'Backing Up...' : 'Back Up Now'}</span>
              </PrimaryActionButton>

              <button
                type="button"
                disabled={isBackingUp || isSyncingFromBackup}
                onClick={handleSyncFromBackup}
                className="flex-1 min-h-11 py-2.5 px-4 rounded-xl bg-surface-container-highest hover:bg-surface-bright border border-outline-variant text-on-surface text-xs sm:text-sm font-bold flex items-center justify-center gap-2 transition-colors disabled:opacity-50 cursor-pointer"
              >
                <Download size={15} className={isSyncingFromBackup ? 'animate-bounce' : ''} />
                <span>{isSyncingFromBackup ? 'Checking Relays...' : 'Sync From Backup'}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
};
