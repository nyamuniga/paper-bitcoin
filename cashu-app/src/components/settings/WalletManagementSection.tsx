import { useState, useEffect } from 'react';
import { Lock, Trash2, AlertTriangle, ChevronDown, Wallet, Terminal, Search, Fingerprint, RefreshCw } from 'lucide-react';
import { toast } from 'react-hot-toast';
import { listen } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/core';
import { useWalletStore } from '../../store/wallet';
import { useAuth } from '../../hooks/useAuth';
import { CleanWalletModal, CleanWalletResult } from './CleanWalletModal';
import { RestoreQuoteModal } from './RestoreQuoteModal';
import { recoverSparkBalance } from '../../services/sparkService';
import {
  disableBiometricUnlock,
  enableBiometricUnlock,
  getBiometricStatus,
} from '../../services/biometricAdapter';
import {
  biometricDisplayName,
  parseBiometricError,
  type BiometricStatus,
} from '../../services/biometricAuth';

interface WalletManagementSectionProps {
  isExpanded?: boolean;
  onToggle?: () => void;
}

export const WalletManagementSection: React.FC<WalletManagementSectionProps> = ({
  isExpanded: isExpandedProp,
  onToggle,
}) => {
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const clearWalletState = useWalletStore((s) => s.clearWalletState);
  const refreshWallet = useWalletStore((s) => s.refreshWallet);
  const { lockWallet, resetWallet } = useAuth();
  const [isCleaning, setIsCleaning] = useState(false);
  const [isRecoveringSpark, setIsRecoveringSpark] = useState(false);
  const [internalExpanded, setInternalExpanded] = useState(false);
  const isExpanded = isExpandedProp !== undefined ? isExpandedProp : internalExpanded;
  const toggleExpanded = onToggle || (() => setInternalExpanded((prev) => !prev));

  // Live Clean Logs & Modal State
  const [showCleanModal, setShowCleanModal] = useState(false);
  const [showRestoreQuoteModal, setShowRestoreQuoteModal] = useState(false);
  const [cleanLogs, setCleanLogs] = useState<string[]>([]);
  const [cleanResult, setCleanResult] = useState<CleanWalletResult | null>(null);
  const [cleanError, setCleanError] = useState<string | null>(null);

  // Biometric Unlock State
  const [biometricStatus, setBiometricStatus] = useState<BiometricStatus | null>(null);
  const [showBiometricPassphrase, setShowBiometricPassphrase] = useState(false);
  const [biometricPassphrase, setBiometricPassphrase] = useState('');
  const [isUpdatingBiometric, setIsUpdatingBiometric] = useState(false);

  useEffect(() => {
    getBiometricStatus()
      .then(setBiometricStatus)
      .catch(() => setBiometricStatus(null));
  }, []);

  useEffect(() => {
    let unlistenFn: (() => void) | null = null;
    listen<string>('clean-wallet-progress', (event) => {
      setCleanLogs((prev) => [...prev, event.payload]);
    }).then((fn) => {
      unlistenFn = fn;
    });

    return () => {
      if (unlistenFn) unlistenFn();
    };
  }, []);

  const handleRecoverSparkBridge = async () => {
    if (isRecoveringSpark) return;
    setIsRecoveringSpark(true);
    const toastId = toast.loading('Checking on-chain bridge balance...');
    try {
      const preferredMint = localStorage.getItem('preferred_mint_url') || undefined;
      const result = await recoverSparkBalance(preferredMint);
      if (result.error) {
        toast.error(`Bridge recovery failed: ${result.error}`, { id: toastId, duration: 6000 });
      } else if (result.swept) {
        await refreshWallet();
        toast.success(`Recovered ₿${result.balanceSats.toLocaleString()} back to your wallet!`, {
          id: toastId,
          duration: 5000,
        });
      } else if (result.balanceSats >= 100) {
        toast.error(
          `Found ₿${result.balanceSats.toLocaleString()} in bridge, but sweep could not complete yet. Try again shortly.`,
          { id: toastId, duration: 6000 }
        );
      } else {
        toast.success(
          result.balanceSats > 0
            ? `Bridge balance is ₿${result.balanceSats} (below 100 sat minimum sweep).`
            : 'No stranded funds found in on-chain bridge.',
          { id: toastId }
        );
      }
    } catch (err: unknown) {
      toast.error(`Bridge check failed: ${err instanceof Error ? err.message : String(err)}`, {
        id: toastId,
      });
    } finally {
      setIsRecoveringSpark(false);
    }
  };

  const handleLock = async () => {
    const success = await lockWallet();
    if (success) {
      clearWalletState();
      toast.success('Wallet locked');
    } else {
      toast.error('Failed to lock wallet');
    }
  };

  const bioLabel = biometricDisplayName(biometricStatus?.biometry_type);
  const biometricHardwareReady = Boolean(biometricStatus?.supported && biometricStatus?.enrolled);

  const handleToggleBiometric = async () => {
    if (!biometricHardwareReady || isUpdatingBiometric) return;

    if (biometricStatus?.enabled) {
      setIsUpdatingBiometric(true);
      try {
        const next = await disableBiometricUnlock();
        setBiometricStatus(next);
        setShowBiometricPassphrase(false);
        setBiometricPassphrase('');
        toast.success(`${bioLabel} unlock disabled`);
      } catch (err: unknown) {
        toast.error(parseBiometricError(err).message);
      } finally {
        setIsUpdatingBiometric(false);
      }
      return;
    }

    setBiometricPassphrase('');
    setShowBiometricPassphrase((prev) => !prev);
  };

  const handleEnableBiometricSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!biometricPassphrase || isUpdatingBiometric) return;
    setIsUpdatingBiometric(true);
    try {
      const next = await enableBiometricUnlock(biometricPassphrase);
      setBiometricStatus(next);
      setShowBiometricPassphrase(false);
      setBiometricPassphrase('');
      toast.success(`${bioLabel} unlock enabled`);
    } catch (err: unknown) {
      const parsed = parseBiometricError(err);
      if (parsed.kind !== 'cancelled') {
        toast.error(parsed.message);
      }
    } finally {
      setIsUpdatingBiometric(false);
    }
  };

  const handleDelete = async () => {
    setIsDeleting(true);
    const success = await resetWallet();
    if (success) {
      clearWalletState();
      toast.success('Wallet deleted');
    } else {
      toast.error('Failed to delete wallet');
      setIsDeleting(false);
      setShowDeleteConfirm(false);
    }
  };

  const handleCleanWallet = async () => {
    setShowCleanModal(true);
    setIsCleaning(true);
    setCleanLogs([]);
    setCleanResult(null);
    setCleanError(null);

    try {
      const res = await invoke<number | Partial<CleanWalletResult>>('clean_wallet');
      await refreshWallet();

      const detailsObj = typeof res === 'number' ? null : res;
      const resultData: CleanWalletResult = {
        removed_sats: typeof res === 'number' ? res : detailsObj?.removed_sats ?? 0,
        restored_sats: detailsObj?.restored_sats ?? 0,
        derivation_index: detailsObj?.derivation_index ?? 0,
        cleaned_txs: detailsObj?.cleaned_txs ?? 0,
      };
      setCleanResult(resultData);

      const details: string[] = [];
      if (resultData.removed_sats > 0) details.push(`${resultData.removed_sats} spent sats removed`);
      if (resultData.restored_sats > 0) details.push(`${resultData.restored_sats} sats restored`);
      if (resultData.cleaned_txs > 0) details.push(`${resultData.cleaned_txs} stuck txs cleared`);
      if (resultData.derivation_index !== undefined) details.push(`counter reset to ${resultData.derivation_index}`);

      if (details.length > 0) {
        toast.success(`Wallet cleaned: ${details.join(', ')}.`);
      } else {
        toast.success('Wallet is clean and counters are synchronized.');
      }
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      setCleanError(msg);
      toast.error(`Failed to clean wallet: ${msg}`);
    } finally {
      setIsCleaning(false);
    }
  };

  return (
    <section className="bg-surface-container-high rounded-xl border border-outline-variant overflow-hidden">
      <div
        className="flex items-center justify-between p-4 md:p-6 cursor-pointer hover:bg-surface-container-highest transition-colors select-none"
        onClick={toggleExpanded}
      >
        <div className="flex items-center gap-3 min-w-0 flex-1">
          <div className="w-10 h-10 rounded-full bg-primary/10 flex shrink-0 items-center justify-center text-primary border border-primary/20">
            <Wallet size={20} />
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="text-body-md font-body-md font-bold text-on-surface mb-0.5">Wallet Management</h2>
            <p className="text-xs sm:text-sm text-on-surface-variant leading-relaxed">Clean, lock & reset</p>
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
        <div className={`accordion-inner-content ${isExpanded ? 'accordion-inner-content-open' : 'accordion-inner-content-closed'}`}>
          <div className="px-4 sm:px-6 pb-4 sm:pb-6 pt-3 border-t border-outline-variant flex flex-col gap-3.5 sm:gap-4">

          {/* Biometric Unlock Toggle */}
          {biometricStatus && (
            <div className="p-3.5 sm:p-4 bg-surface-container-highest rounded-xl border border-outline-variant space-y-2.5">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="p-2 bg-primary/10 text-primary rounded-lg shrink-0">
                    <Fingerprint className="w-5 h-5" />
                  </div>
                  <div className="font-bold text-on-surface text-sm truncate">
                    {biometricStatus.supported ? `${bioLabel} Unlock` : 'Biometric Unlock'}
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={Boolean(biometricStatus.enabled)}
                  aria-label={`Toggle ${bioLabel} unlock`}
                  disabled={!biometricHardwareReady || isUpdatingBiometric}
                  onClick={handleToggleBiometric}
                  className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline-2 focus-visible:outline-primary focus-visible:outline-offset-2 ${
                    biometricStatus.enabled
                      ? 'bg-primary'
                      : 'bg-surface-container border border-outline-variant'
                  }`}
                >
                  <span
                    className={`inline-block h-4 w-4 transform rounded-full transition-transform ${
                      biometricStatus.enabled
                        ? 'translate-x-6 bg-on-primary'
                        : 'translate-x-1 bg-on-surface-variant'
                    }`}
                  />
                </button>
              </div>
              <p className="text-xs text-on-surface-variant leading-relaxed">
                {biometricHardwareReady
                  ? `Unlock BitNotes automatically on launch using ${bioLabel}. Recovery phrase and nsec remain passphrase-only.`
                  : biometricStatus.reason || 'Biometric unlock is unavailable on this device.'}
              </p>

              {showBiometricPassphrase && !biometricStatus.enabled && biometricHardwareReady && (
                <form
                  onSubmit={handleEnableBiometricSubmit}
                  className="pt-2 border-t border-outline-variant/60 flex flex-col sm:flex-row gap-2"
                >
                  <input
                    type="password"
                    value={biometricPassphrase}
                    onChange={(e) => setBiometricPassphrase(e.target.value)}
                    placeholder="Enter wallet passphrase to enable"
                    autoFocus
                    disabled={isUpdatingBiometric}
                    className="flex-1 bg-surface-container border border-outline-variant rounded-xl px-3 py-2 text-sm text-on-surface focus:outline-none focus:border-primary"
                  />
                  <div className="flex gap-2">
                    <button
                      type="submit"
                      disabled={isUpdatingBiometric || !biometricPassphrase}
                      className="flex-1 sm:flex-none px-4 py-2 bg-primary text-on-primary text-xs font-bold rounded-lg disabled:opacity-50 cursor-pointer"
                    >
                      {isUpdatingBiometric ? 'Verifying...' : `Enable ${bioLabel}`}
                    </button>
                    <button
                      type="button"
                      disabled={isUpdatingBiometric}
                      onClick={() => {
                        setShowBiometricPassphrase(false);
                        setBiometricPassphrase('');
                      }}
                      className="px-3 py-2 bg-surface-container text-on-surface text-xs font-bold rounded-lg border border-outline-variant cursor-pointer"
                    >
                      Cancel
                    </button>
                  </div>
                </form>
              )}
            </div>
          )}

          <button
            onClick={handleLock}
            className="flex items-center justify-between p-4 bg-surface-container-highest hover:bg-surface-bright rounded-xl border border-outline-variant transition-colors group cursor-pointer"
          >
            <div className="flex items-center gap-3">
              <div className="p-2 bg-primary/10 text-primary rounded-lg">
                <Lock className="w-5 h-5" />
              </div>
              <div className="text-left">
                <div className="font-bold text-on-surface text-sm">Lock Wallet</div>
                <div className="text-xs text-on-surface-variant">Lock with passphrase</div>
              </div>
            </div>
          </button>

          <button
            onClick={handleCleanWallet}
            className="flex items-center justify-between p-4 bg-surface-container-highest hover:bg-surface-bright rounded-xl border border-outline-variant transition-colors group cursor-pointer"
          >
            <div className="flex items-center gap-3">
              <div className="p-2 bg-primary/10 text-primary rounded-lg">
                <AlertTriangle className="w-5 h-5" />
              </div>
              <div className="text-left">
                <div className="font-bold text-on-surface text-sm flex items-center gap-2">
                  <span>Clean Wallet</span>
                  {isCleaning && (
                    <span className="flex items-center gap-1 text-[10px] font-mono font-bold bg-primary/20 text-primary px-2 py-0.5 rounded-full border border-primary/30 animate-pulse">
                      <span className="w-1.5 h-1.5 rounded-full bg-primary" />
                      In Progress
                    </span>
                  )}
                </div>
                <div className="text-xs text-on-surface-variant">
                  {isCleaning
                    ? 'Syncing mint proofs... Click to view live terminal'
                    : 'Purge spent proofs & fix output collisions'}
                </div>
              </div>
            </div>
            {cleanLogs.length > 0 && (
              <span className="text-[11px] font-mono text-primary flex items-center gap-1 bg-primary/10 px-2.5 py-1 rounded-lg border border-primary/20">
                <Terminal size={12} />
                <span>Logs ({cleanLogs.length})</span>
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => setShowRestoreQuoteModal(true)}
            className="flex items-center justify-between p-4 bg-surface-container-highest hover:bg-surface-bright rounded-xl border border-outline-variant transition-colors group cursor-pointer"
          >
            <div className="flex items-center gap-3">
              <div className="p-2 bg-primary/10 text-primary rounded-lg">
                <Search className="w-5 h-5" />
              </div>
              <div className="text-left">
                <div className="font-bold text-on-surface text-sm">Restore by Quote ID</div>
                <div className="text-xs text-on-surface-variant">
                  Inspect or claim a Lightning mint/melt quote
                </div>
              </div>
            </div>
          </button>

          <button
            type="button"
            disabled={isRecoveringSpark}
            onClick={handleRecoverSparkBridge}
            className="flex items-center justify-between p-4 bg-surface-container-highest hover:bg-surface-bright rounded-xl border border-outline-variant transition-colors group cursor-pointer disabled:opacity-60"
          >
            <div className="flex items-center gap-3">
              <div className="p-2 bg-primary/10 text-primary rounded-lg">
                <RefreshCw className={`w-5 h-5 ${isRecoveringSpark ? 'animate-spin' : ''}`} />
              </div>
              <div className="text-left">
                <div className="font-bold text-on-surface text-sm">
                  {isRecoveringSpark ? 'Checking On-Chain Bridge...' : 'Recover On-Chain Bridge'}
                </div>
                <div className="text-xs text-on-surface-variant">
                  Sweep any stranded Bitcoin from a failed on-chain send
                </div>
              </div>
            </div>
          </button>

          {!showDeleteConfirm ? (
            <button
              onClick={() => setShowDeleteConfirm(true)}
              className="flex items-center justify-between p-4 bg-surface-container-highest hover:bg-error/10 rounded-xl border border-outline-variant hover:border-error/50 transition-colors group cursor-pointer"
            >
              <div className="flex items-center gap-3">
                <div className="p-2 bg-error/10 text-error rounded-lg">
                  <Trash2 className="w-5 h-5" />
                </div>
                <div className="text-left">
                  <div className="font-bold text-error text-sm">Delete Wallet</div>
                  <div className="text-xs text-on-surface-variant group-hover:text-error/70 transition-colors">Erase local wallet data</div>
                </div>
              </div>
            </button>
          ) : (
            <div className="p-4 bg-error/10 border border-error/30 rounded-xl flex flex-col gap-4">
              <div className="flex items-start gap-3">
                <AlertTriangle className="w-5 h-5 text-error shrink-0 mt-0.5" />
                <div>
                  <div className="font-bold text-error text-sm">Are you absolutely sure?</div>
                  <div className="text-xs text-error/80 mt-1">
                    This will permanently delete your wallet data from this device. If you haven't backed up your recovery phrase, your funds will be lost forever.
                  </div>
                </div>
              </div>
              <div className="flex items-center gap-3">
                <button
                  onClick={handleDelete}
                  disabled={isDeleting}
                  className="flex-1 bg-error hover:bg-error/90 text-on-error font-bold py-2 px-4 rounded-lg text-sm transition-colors disabled:opacity-50"
                >
                  {isDeleting ? 'Deleting...' : 'Yes, Delete Wallet'}
                </button>
                <button
                  onClick={() => setShowDeleteConfirm(false)}
                  disabled={isDeleting}
                  className="flex-1 bg-surface-container-highest hover:bg-surface-bright text-on-surface font-bold py-2 px-4 rounded-lg text-sm transition-colors"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>

      {/* Real-time Clean & Restore Logs Modal */}
      <CleanWalletModal
        isOpen={showCleanModal}
        onClose={() => setShowCleanModal(false)}
        isCleaning={isCleaning}
        logs={cleanLogs}
        result={cleanResult}
        error={cleanError}
        onRunAgain={handleCleanWallet}
      />

      <RestoreQuoteModal
        isOpen={showRestoreQuoteModal}
        onClose={() => setShowRestoreQuoteModal(false)}
      />
    </section>
  );
};
