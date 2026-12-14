import React, { useMemo, useState } from 'react';
import {
  X,
  Search,
  CheckCircle2,
  AlertCircle,
  Clock,
  Copy,
  Check,
  RefreshCw,
} from 'lucide-react';
import { toast } from 'react-hot-toast';
import { BottomSheet } from '../shared/BottomSheet';
import { FormField } from '../shared/FormField';
import { MintBalancePicker } from '../shared/MintBalancePicker';
import { PrimaryActionButton } from '../shared/PrimaryActionButton';
import { IconButton } from '../shared/IconButton';
import { MintName } from '../shared/MintName';
import { useWalletStore } from '../../store/wallet';
import {
  inspectQuote,
  restoreTxFromQuote,
  type QuoteInspection,
  type QuoteRestoreOutcome,
} from '../../services/quoteRecoveryAdapter';
import { writeClipboardText } from '../../utils/clipboard';
import { getErrorMessage } from '../../utils/error';

interface RestoreQuoteModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export const RestoreQuoteModal: React.FC<RestoreQuoteModalProps> = ({ isOpen, onClose }) => {
  const mintBalances = useWalletStore((s) => s.mintBalances);
  const refreshWallet = useWalletStore((s) => s.refreshWallet);

  const mintUrls = useMemo(() => Object.keys(mintBalances || {}), [mintBalances]);
  const [selectedMint, setSelectedMint] = useState<string>('');
  const [useCustomMint, setUseCustomMint] = useState(false);
  const [mintPickerOpen, setMintPickerOpen] = useState(false);
  const [customMintUrl, setCustomMintUrl] = useState('');
  const [quoteId, setQuoteId] = useState('');

  const [checking, setChecking] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [inspection, setInspection] = useState<QuoteInspection | null>(null);
  const [outcome, setOutcome] = useState<QuoteRestoreOutcome | null>(null);
  const [copiedPreimage, setCopiedPreimage] = useState(false);

  if (!isOpen) return null;

  const hasSavedMints = mintUrls.length > 0;
  const resolvedSavedMint =
    selectedMint && mintUrls.includes(selectedMint) ? selectedMint : (mintUrls[0] ?? '');
  const isCustomMode = useCustomMint || !hasSavedMints;
  const activeMintUrl = isCustomMode ? customMintUrl.trim() : resolvedSavedMint;

  const clearLookup = () => {
    setInspection(null);
    setOutcome(null);
    setErrorMsg(null);
  };

  const handleInspect = async (e?: React.FormEvent) => {
    e?.preventDefault();
    setErrorMsg(null);
    setOutcome(null);

    if (!activeMintUrl) {
      setErrorMsg('Please select or enter the Mint URL.');
      return;
    }
    const cleanQuote = quoteId.trim();
    if (!cleanQuote) {
      setErrorMsg('Please enter the Quote ID.');
      return;
    }

    setChecking(true);
    try {
      const result = await inspectQuote(activeMintUrl, cleanQuote, 'auto');
      setInspection(result);
    } catch (err: unknown) {
      setInspection(null);
      setErrorMsg(getErrorMessage(err, 'Failed to look up quote on mint'));
    } finally {
      setChecking(false);
    }
  };

  const handleRestore = async (trackIfUnpaid = false) => {
    if (!inspection) return;
    setErrorMsg(null);
    setRestoring(true);
    try {
      const result = await restoreTxFromQuote(inspection.mint_url, inspection.quote_id, {
        kind: inspection.kind,
        trackIfUnpaid,
      });
      setOutcome(result);
      await refreshWallet();
      if (result.recovered_sats > 0) {
        toast.success(`Recovered ₿${result.recovered_sats.toLocaleString()}!`);
      } else {
        toast.success(result.message);
      }
    } catch (err: unknown) {
      const msg = getErrorMessage(err, 'Failed to restore transaction from quote');
      setErrorMsg(msg);
      toast.error(msg);
    } finally {
      setRestoring(false);
    }
  };

  const handleCopyPreimage = async (preimage: string) => {
    try {
      await writeClipboardText(preimage);
      setCopiedPreimage(true);
      toast.success('Payment preimage copied');
      setTimeout(() => setCopiedPreimage(false), 2000);
    } catch {
      toast.error('Failed to copy preimage');
    }
  };

  const handleReset = () => {
    setInspection(null);
    setOutcome(null);
    setErrorMsg(null);
    setQuoteId('');
  };

  const getPrimaryActionLabel = (info: QuoteInspection): string => {
    if (info.kind === 'mint') {
      if (info.state === 'PAID') return `Claim ₿${info.amount_sats.toLocaleString()} to Wallet`;
      if (info.state === 'ISSUED') return 'Scan & Recover Proofs';
      if (info.state === 'UNPAID' && !info.has_local_transaction && info.amount_sats > 0) {
        return 'Track Pending Quote in History';
      }
      if (info.state === 'EXPIRED' && info.has_local_transaction) return 'Mark Expired in History';
    } else {
      if (info.has_local_transaction && info.local_tx_status === 'Pending') {
        return 'Reconcile Pending Payment';
      }
      if (info.state === 'PAID') return 'Scan for Fee Change';
    }
    return 'Sync Quote Status';
  };

  const showRestoreButton = Boolean(
    inspection &&
      !outcome &&
      (inspection.can_claim ||
        (inspection.kind === 'mint' &&
          inspection.state === 'UNPAID' &&
          !inspection.has_local_transaction &&
          inspection.amount_sats > 0) ||
        (inspection.state === 'EXPIRED' &&
          inspection.has_local_transaction &&
          inspection.local_tx_status === 'Pending')),
  );

  return (
    <BottomSheet
      onClose={onClose}
      suspended={mintPickerOpen}
      aria-label="Restore transaction from Quote ID"
      className="bg-surface-container-high/98 backdrop-blur-2xl rounded-t-[2rem] sm:rounded-3xl w-full max-w-md border-t border-x sm:border border-outline-variant/20 shadow-[0_16px_48px_-8px_rgba(0,0,0,0.7)] overflow-hidden flex flex-col relative"
    >
      {({ dragHandleProps, closeButtonProps }) => (
        <>
          <div className="absolute inset-0 texture-overlay opacity-20 pointer-events-none" />

          <div
            {...dragHandleProps}
            className="w-full flex justify-center pt-3 pb-1 relative z-10 sm:hidden cursor-grab active:cursor-grabbing"
          >
            <div className="w-12 h-1.5 bg-on-surface-variant/30 rounded-full" />
          </div>

          <div
            {...dragHandleProps}
            className="flex items-center justify-between gap-3 px-5 sm:px-6 pt-3 pb-3 border-b border-outline-variant/15 relative z-10"
          >
            <div className="min-w-0">
              <h2 className="text-base sm:text-title-md font-display-hero font-bold text-on-surface truncate">
                Restore by Quote ID
              </h2>
              <p className="text-xs text-on-surface-variant mt-0.5 truncate">
                Inspect or claim a Lightning quote
              </p>
            </div>
            <IconButton
              {...closeButtonProps}
              type="button"
              aria-label="Close restore by quote modal"
              className="w-8 h-8 shrink-0 flex items-center justify-center rounded-full bg-surface-container/70 text-on-surface-variant hover:text-on-surface hover:bg-surface-bright border border-outline-variant/20"
            >
              <X size={16} aria-hidden="true" />
            </IconButton>
          </div>

          <div className="px-5 sm:px-6 py-4 flex-1 min-h-0 overflow-y-auto space-y-4 relative z-10">
            <form id="restore-quote-form" onSubmit={handleInspect} className="space-y-3.5">
              {/* Mint picker (matches app payment pages) */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-on-surface-variant">
                    {isCustomMode ? 'Mint URL' : 'Mint'}
                  </span>
                  {hasSavedMints && (
                    <button
                      type="button"
                      onClick={() => {
                        setUseCustomMint((prev) => !prev);
                        clearLookup();
                      }}
                      className="text-[11px] font-semibold text-primary hover:underline cursor-pointer"
                    >
                      {isCustomMode ? 'Choose saved mint' : 'Use another URL'}
                    </button>
                  )}
                </div>

                {!isCustomMode ? (
                  <MintBalancePicker
                    mintUrl={resolvedSavedMint}
                    balances={mintBalances || {}}
                    disabled={checking || restoring}
                    onOpenChange={setMintPickerOpen}
                    onSelect={(mint) => {
                      setSelectedMint(mint);
                      clearLookup();
                    }}
                  />
                ) : (
                  <FormField
                    label="Mint URL"
                    labelClassName="sr-only"
                  >
                    {(control) => (
                      <input
                        {...control}
                        type="url"
                        value={customMintUrl}
                        onChange={(e) => {
                          setCustomMintUrl(e.target.value);
                          clearLookup();
                        }}
                        disabled={checking || restoring}
                        placeholder="https://mint.example.com"
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck={false}
                        className="w-full h-11 bg-surface-container border border-outline-variant/40 rounded-xl px-3.5 text-[13px] font-mono text-on-surface placeholder:text-on-surface-variant/50 focus:outline-none focus:border-primary"
                      />
                    )}
                  </FormField>
                )}
              </div>

              <FormField
                label="Quote ID"
                labelClassName="text-xs font-semibold text-on-surface-variant"
                hint="Paste the quote ID from History or support."
                hintClassName="text-[11px] leading-snug text-on-surface-variant/80"
              >
                {(control) => (
                  <input
                    {...control}
                    type="text"
                    value={quoteId}
                    onChange={(e) => {
                      setQuoteId(e.target.value);
                      clearLookup();
                    }}
                    disabled={checking || restoring}
                    placeholder="e.g. 9f2c8e1a-..."
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    className="w-full h-11 bg-surface-container border border-outline-variant/40 rounded-xl px-3.5 text-[13px] font-mono text-on-surface placeholder:text-on-surface-variant/50 focus:outline-none focus:border-primary"
                  />
                )}
              </FormField>

              {errorMsg && (
                <div
                  role="alert"
                  className="p-3 rounded-xl bg-error/10 border border-error/30 text-error text-xs flex items-start gap-2"
                >
                  <AlertCircle size={15} className="shrink-0 mt-0.5" />
                  <span className="break-words min-w-0">{errorMsg}</span>
                </div>
              )}
            </form>

            {inspection && (
              <div className="p-3.5 sm:p-4 rounded-2xl bg-surface-container border border-outline-variant/30 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="text-[11px] font-bold uppercase tracking-wider text-on-surface-variant shrink-0">
                      {inspection.kind === 'mint' ? 'Mint Quote' : 'Melt Quote'}
                    </span>
                    <span className="text-xs text-on-surface-variant truncate">
                      · <MintName mintUrl={inspection.mint_url} />
                    </span>
                  </div>
                  <span
                    className={`px-2.5 py-0.5 rounded-full text-[11px] font-bold border shrink-0 ${
                      inspection.state === 'PAID' || inspection.state === 'ISSUED'
                        ? 'bg-primary/15 text-primary border-primary/30'
                        : inspection.state === 'EXPIRED'
                          ? 'bg-error/15 text-error border-error/30'
                          : 'bg-surface-container-highest text-on-surface-variant border-outline-variant'
                    }`}
                  >
                    {inspection.state}
                  </span>
                </div>

                <div className="flex items-baseline justify-between gap-2">
                  <span className="text-xs text-on-surface-variant">Amount</span>
                  <span className="text-lg font-display-hero font-extrabold text-on-surface">
                    ₿{inspection.amount_sats.toLocaleString()}
                  </span>
                </div>

                {inspection.fee_reserve_sats !== null && inspection.fee_reserve_sats > 0 && (
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-on-surface-variant">Fee reserve</span>
                    <span className="font-mono text-on-surface">
                      ₿{inspection.fee_reserve_sats.toLocaleString()}
                    </span>
                  </div>
                )}

                <p className="text-xs text-on-surface-variant leading-relaxed">
                  {inspection.summary}
                </p>

                {inspection.payment_preimage && (
                  <div className="flex items-center justify-between gap-2 p-2.5 rounded-xl bg-surface-container-highest border border-outline-variant/30">
                    <div className="min-w-0">
                      <span className="text-[10px] uppercase tracking-wider text-on-surface-variant block">
                        Payment Preimage
                      </span>
                      <span className="font-mono text-xs text-on-surface truncate block">
                        {inspection.payment_preimage}
                      </span>
                    </div>
                    <IconButton
                      type="button"
                      onClick={() => handleCopyPreimage(inspection.payment_preimage!)}
                      aria-label="Copy payment preimage"
                      className="p-1.5 rounded-lg bg-surface-container text-on-surface-variant hover:text-primary border border-outline-variant/30 shrink-0"
                    >
                      {copiedPreimage ? <Check size={14} /> : <Copy size={14} />}
                    </IconButton>
                  </div>
                )}
              </div>
            )}

            {outcome && (
              <div className="p-3.5 sm:p-4 rounded-2xl bg-primary/10 border border-primary/30 space-y-2">
                <div className="flex items-center gap-2 text-primary font-bold text-sm">
                  <CheckCircle2 size={16} className="shrink-0" />
                  <span>
                    {outcome.recovered_sats > 0
                      ? `Recovered ₿${outcome.recovered_sats.toLocaleString()}`
                      : 'Quote Processed'}
                  </span>
                </div>
                <p className="text-xs text-on-surface leading-relaxed">{outcome.message}</p>
              </div>
            )}
          </div>

          {/* Sticky Footer with safe-area padding for mobile */}
          <div className="px-5 sm:px-6 pt-3 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:pb-5 bg-surface-container-high/95 border-t border-outline-variant/15 relative z-20 flex flex-col gap-2">
            {outcome ? (
              <div className="flex gap-2.5">
                <button
                  type="button"
                  onClick={handleReset}
                  className="flex-1 min-h-11 py-2.5 px-3 rounded-xl bg-surface-container-highest hover:bg-surface-bright border border-outline-variant/30 text-xs sm:text-sm font-bold text-on-surface cursor-pointer"
                >
                  Check Another
                </button>
                <PrimaryActionButton
                  type="button"
                  onClick={onClose}
                  className="flex-1 min-h-11 py-2.5 px-3 rounded-xl text-xs sm:text-sm font-bold"
                >
                  Done
                </PrimaryActionButton>
              </div>
            ) : showRestoreButton && inspection ? (
              <PrimaryActionButton
                type="button"
                loading={restoring}
                onClick={() =>
                  handleRestore(inspection.kind === 'mint' && inspection.state === 'UNPAID')
                }
                aria-label={getPrimaryActionLabel(inspection)}
                className="w-full min-h-11 py-2.5 rounded-xl text-sm font-bold flex items-center justify-center gap-2"
              >
                {restoring ? (
                  <RefreshCw size={15} className="animate-spin" />
                ) : (
                  <Clock size={15} />
                )}
                <span>{restoring ? 'Restoring...' : getPrimaryActionLabel(inspection)}</span>
              </PrimaryActionButton>
            ) : (
              <PrimaryActionButton
                type="submit"
                form="restore-quote-form"
                loading={checking}
                disabled={restoring || !quoteId.trim() || !activeMintUrl}
                aria-label="Check quote status on mint"
                className="w-full min-h-11 py-2.5 rounded-xl text-sm font-bold flex items-center justify-center gap-2"
              >
                {checking ? (
                  <RefreshCw size={15} className="animate-spin" />
                ) : (
                  <Search size={15} />
                )}
                <span>{checking ? 'Checking Mint...' : 'Check Quote'}</span>
              </PrimaryActionButton>
            )}
          </div>
        </>
      )}
    </BottomSheet>
  );
};
