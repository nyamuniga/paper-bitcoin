import { useState } from 'react';
import {
  Loader2,
  Gauge,
  Shield,
  Coins,
  Wallet,
  Zap,
  Lock,
  Unlock,
  QrCode,
  AlertTriangle,
  CheckCircle2,
  Clock,
} from 'lucide-react';
import { PageHeader } from '../shared/PageHeader';
import { formatMintUrl } from '../../utils/format';
import { MintIcon } from '../shared/MintIcon';
import { MintName } from '../shared/MintName';
import { SlidingSegmentedControl } from '../shared/SlidingSegmentedControl';
import { FormField } from '../shared/FormField';
import { IconButton } from '../shared/IconButton';
import { LazyQrScanner as Scanner } from '../shared/LazyQrScanner';
import { readClipboardText } from '../../utils/clipboard';
import {
  formatShortPubkey,
  parseNoteP2pkPubkey,
  type LocktimePreset,
} from '../../services/noteP2pk';

interface IssueSummaryStepProps {
  sats: string;
  quantity: number;
  setQuantity: (qty: number) => void;
  mintUrls: string[];
  strategy: 'dynamic' | 'static';
  setStrategy: (strategy: 'dynamic' | 'static') => void;
  fundMethod: 'lightning' | 'wallet';
  setFundMethod: (method: 'lightning' | 'wallet') => void;
  p2pkEnabled: boolean;
  setP2pkEnabled: (enabled: boolean) => void;
  signAsIssuer: boolean;
  setSignAsIssuer: (enabled: boolean) => void;
  p2pkRecipient: string;
  setP2pkRecipient: (val: string) => void;
  p2pkRefundEnabled: boolean;
  setP2pkRefundEnabled: (enabled: boolean) => void;
  p2pkLocktimePreset: LocktimePreset;
  setP2pkLocktimePreset: (preset: LocktimePreset) => void;
  p2pkError: string | null;
  p2pkValid: boolean;
  checkingNut11: boolean;
  nut11Support: Record<string, boolean>;
  unsupportedNut11Mints: string[];
  hasIssuerNostrKey: boolean;
  loading: boolean;
  onIssue: () => void;
  onBack: () => void;
}

export const IssueSummaryStep: React.FC<IssueSummaryStepProps> = ({
  sats,
  quantity,
  setQuantity,
  mintUrls,
  strategy,
  setStrategy,
  fundMethod,
  setFundMethod,
  p2pkEnabled,
  setP2pkEnabled,
  signAsIssuer,
  setSignAsIssuer,
  p2pkRecipient,
  setP2pkRecipient,
  p2pkRefundEnabled,
  setP2pkRefundEnabled,
  p2pkLocktimePreset,
  setP2pkLocktimePreset,
  p2pkError,
  p2pkValid,
  checkingNut11,
  nut11Support,
  unsupportedNut11Mints,
  hasIssuerNostrKey,
  loading,
  onIssue,
  onBack,
}) => {
  const [showPubkeyScanner, setShowPubkeyScanner] = useState(false);
  const amount = parseInt(sats) || 0;
  const parsedRecipient = p2pkEnabled ? parseNoteP2pkPubkey(p2pkRecipient) : null;
  const issueDisabled =
    loading ||
    (p2pkEnabled && (!p2pkValid || checkingNut11 || unsupportedNut11Mints.length > 0));

  return (
    <main className="flex-grow w-full max-w-[480px] md:max-w-[600px] mx-auto px-container-padding pt-6 pb-0 -mb-8 flex flex-col">
      <PageHeader title="Confirm & Create" subtitle="Step 3 of 3" onBack={onBack} />

      <div className="flex-1 flex flex-col gap-6 pb-6">
        {/* Unified Card: Amount, Mint, Funding Method, Strategy, Optional P2PK Lock */}
        <div className="bg-surface-container-high rounded-2xl sm:rounded-[28px] p-5 sm:p-6 relative overflow-hidden border border-outline-variant/30 shadow-[0_8px_32px_rgba(0,0,0,0.4)]">
          <div className="relative z-10 flex flex-col gap-5">

            {/* 1. Centered Hero: Icon + Amount + Badge */}
            <div className="flex flex-col items-center text-center pt-1">
              <div className="w-14 h-14 rounded-full flex items-center justify-center border mb-3 shadow-md bg-surface-container-highest border-outline-variant/40 text-primary">
                {p2pkEnabled ? (
                  <Lock className="w-7 h-7 stroke-[2.25] text-primary" />
                ) : (
                  <Coins className="w-7 h-7 stroke-[2.25] text-primary" />
                )}
              </div>

              <div className="flex items-baseline justify-center">
                <span className="font-display-hero text-3xl sm:text-4xl font-extrabold tracking-tight text-on-surface">
                  ₿{(amount * quantity).toLocaleString()}
                </span>
              </div>
              {quantity > 1 && (
                <div className="text-xs text-on-surface-variant font-mono mt-1">
                  {quantity} notes × ₿{amount.toLocaleString()} each
                </div>
              )}

              <div className="mt-2.5">
                <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold tracking-wide border shadow-sm bg-primary/10 border-primary/25 text-primary">
                  <span className="w-1.5 h-1.5 rounded-full bg-primary" />
                  {quantity > 1
                    ? `Batch Print Sheet (${quantity} Notes)`
                    : p2pkEnabled
                      ? 'P2PK Locked Note'
                      : 'Physical Note'}
                </span>
              </div>
            </div>

            {/* Batch Quantity Selector */}
            <div className="pt-3 border-t border-outline-variant/20">
              <div className="flex flex-col gap-0.5 sm:flex-row sm:items-center sm:justify-between sm:gap-2 mb-2.5">
                <span className="text-[11px] font-bold uppercase tracking-wider text-on-surface-variant shrink-0">
                  Quantity
                </span>
                <span className="text-[11px] text-on-surface-variant leading-snug">
                  {quantity > 1 ? '4 notes per A4/Letter sheet · Wallet funded' : 'Single note'}
                </span>
              </div>
              <div className="grid grid-cols-5 gap-2">
                {[1, 2, 4, 8, 12].map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => setQuantity(preset)}
                    className={`py-2 rounded-xl text-xs font-bold border transition-colors cursor-pointer ${
                      quantity === preset
                        ? 'bg-primary text-on-primary border-primary'
                        : 'bg-surface-container-lowest text-on-surface-variant border-outline-variant/30 hover:text-on-surface'
                    }`}
                  >
                    ×{preset}
                  </button>
                ))}
              </div>
            </div>

            {/* Optional Issuer Attestation (Wallet-funded notes) */}
            {fundMethod === 'wallet' && hasIssuerNostrKey && (
              <div className="pt-3 border-t border-outline-variant/20 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-xs font-bold text-on-surface">
                    Sign with my Nostr identity
                  </div>
                  <div className="text-[11px] text-on-surface-variant mt-0.5">
                    Lets recipients verify offline that you printed this note.
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={signAsIssuer}
                  onClick={() => setSignAsIssuer(!signAsIssuer)}
                  className={`flex-shrink-0 w-11 h-6 rounded-full transition-colors p-0.5 cursor-pointer ${
                    signAsIssuer ? 'bg-primary' : 'bg-surface-container-highest border border-outline-variant/40'
                  }`}
                >
                  <span
                    className={`block w-5 h-5 rounded-full bg-white shadow transition-transform ${
                      signAsIssuer ? 'translate-x-5' : 'translate-x-0'
                    }`}
                  />
                </button>
              </div>
            )}

            <div className="border-b border-outline-variant/20" />

            {/* 2. Target Mints */}
            <div className="flex flex-col gap-2.5">
              <span className="text-[10px] font-mono font-bold tracking-widest text-on-surface-variant uppercase">
                TARGET MINT{mintUrls.length > 1 ? `S (${mintUrls.length})` : ''}
              </span>
              <div className="flex flex-col gap-2">
                {mintUrls.map((url, i) => {
                  const nut11State = nut11Support[url];
                  return (
                    <div
                      key={i}
                      className="flex items-center gap-3 p-2.5 rounded-xl bg-surface-container border border-outline-variant/25"
                    >
                      <MintIcon
                        mintUrl={url}
                        className="w-8 h-8 rounded-full bg-primary/15 border border-primary/25 flex items-center justify-center flex-shrink-0"
                        textClassName="text-primary text-[11px] font-bold"
                      />
                      <div className="flex flex-col min-w-0 flex-1">
                        <MintName
                          mintUrl={url}
                          className="text-body-md font-semibold text-on-surface truncate"
                        />
                        <span className="font-mono text-[11px] text-on-surface-variant truncate">
                          {formatMintUrl(url)}
                        </span>
                      </div>
                      {p2pkEnabled && (
                        <div className="shrink-0">
                          {checkingNut11 ? (
                            <Loader2 className="w-4 h-4 animate-spin text-on-surface-variant" />
                          ) : nut11State === true ? (
                            <span className="inline-flex items-center gap-1 text-[10px] font-mono font-bold px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-400 border border-emerald-500/30">
                              <CheckCircle2 size={11} />
                              P2PK
                            </span>
                          ) : nut11State === false ? (
                            <span className="inline-flex items-center gap-1 text-[10px] font-mono font-bold px-2 py-0.5 rounded-full bg-error/15 text-error border border-error/30">
                              <AlertTriangle size={11} />
                              No NUT-11
                            </span>
                          ) : null}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="border-b border-outline-variant/20" />

            {/* 3. Funding Method */}
            <div className="flex flex-col gap-2">
              <span className="text-[10px] font-mono font-bold tracking-widest text-on-surface-variant uppercase">
                FUNDING METHOD
              </span>
              <div className="bg-surface-container border border-outline-variant/25 rounded-2xl p-3 flex flex-col gap-2.5">
                <SlidingSegmentedControl<'lightning' | 'wallet'>
                  value={fundMethod}
                  onChange={setFundMethod}
                  options={[
                    { id: 'lightning', label: 'External', icon: <Zap size={15} /> },
                    { id: 'wallet', label: 'Local', icon: <Wallet size={15} /> },
                  ]}
                />

                <div className="flex items-center gap-2 px-1">
                  <div className="w-1.5 h-1.5 rounded-full bg-primary/70 shrink-0" />
                  <p className="text-[12px] text-on-surface-variant font-sans leading-snug">
                    {fundMethod === 'lightning'
                      ? 'Pay note invoice using any external Lightning wallet.'
                      : 'Deduct amount directly from your current eCash balance.'}
                  </p>
                </div>
              </div>
            </div>

            <div className="border-b border-outline-variant/20" />

            {/* 4. Strategy Selection */}
            {fundMethod === 'lightning' && (
              <>
                <div className="flex flex-col gap-2">
                  <span className="text-[10px] font-mono font-bold tracking-widest text-on-surface-variant uppercase">
                    FEE RESERVE STRATEGY
                  </span>
                  <div className="bg-surface-container border border-outline-variant/25 rounded-2xl p-3 flex flex-col gap-2.5">
                    <SlidingSegmentedControl<'dynamic' | 'static'>
                      value={strategy}
                      onChange={setStrategy}
                      options={[
                        { id: 'dynamic', label: 'Dynamic', icon: <Gauge size={15} /> },
                        { id: 'static', label: 'Static', icon: <Shield size={15} /> },
                      ]}
                    />

                    <div className="flex items-center gap-2 px-1">
                      <div className="w-1.5 h-1.5 rounded-full bg-primary/70 shrink-0" />
                      <p className="text-[12px] text-on-surface-variant font-sans leading-snug">
                        {strategy === 'dynamic'
                          ? 'Lower fee reserve. Adapts to network fees, best for regular or immediate use.'
                          : 'Full fee reserve. Guarantees redemption anytime, recommended for cold storage.'}
                      </p>
                    </div>
                  </div>
                </div>

                <div className="border-b border-outline-variant/20" />
              </>
            )}

            {/* 5. Optional Recipient Lock (P2PK) */}
            <div className="flex flex-col gap-2">
              <span className="text-[10px] font-mono font-bold tracking-widest text-on-surface-variant uppercase">
                RECIPIENT LOCK (OPTIONAL)
              </span>
              <div className="bg-surface-container border border-outline-variant/25 rounded-2xl p-3 flex flex-col gap-3">
                <SlidingSegmentedControl<'unlocked' | 'locked'>
                  ariaLabel="Note lock mode"
                  value={p2pkEnabled ? 'locked' : 'unlocked'}
                  onChange={(mode) => setP2pkEnabled(mode === 'locked')}
                  options={[
                    { id: 'unlocked', label: 'Bearer', icon: <Unlock size={15} /> },
                    { id: 'locked', label: 'P2PK Lock', icon: <Lock size={15} /> },
                  ]}
                />

                <div className="flex items-center gap-2 px-1">
                  <div className="w-1.5 h-1.5 rounded-full bg-primary/70 shrink-0" />
                  <p className="text-[12px] text-on-surface-variant font-sans leading-snug">
                    {p2pkEnabled
                      ? 'Anyone can verify this note offline, but only the recipient key can redeem funds.'
                      : 'Open bearer note. Anyone who scratches the seal can redeem it.'}
                  </p>
                </div>

                {p2pkEnabled && (
                  <div className="flex flex-col gap-3 pt-1 border-t border-outline-variant/20">
                    {unsupportedNut11Mints.length > 0 && (
                      <div
                        role="alert"
                        className="p-3 rounded-xl bg-error/10 border border-error/30 text-error text-xs flex items-start gap-2"
                      >
                        <AlertTriangle size={15} className="shrink-0 mt-0.5" />
                        <span>
                          P2PK requires NUT-11 support on every selected mint. Go back and remove:{' '}
                          <strong className="font-mono">
                            {unsupportedNut11Mints.map(formatMintUrl).join(', ')}
                          </strong>
                        </span>
                      </div>
                    )}

                    <FormField
                      label="Recipient Public Key (npub or hex)"
                      hint={
                        parsedRecipient
                          ? `Locked to ${formatShortPubkey(parsedRecipient.compressedHex)}`
                          : 'Paste recipient npub1..., hex pubkey, or npub Lightning Address'
                      }
                      error={p2pkRecipient.trim() && !parsedRecipient ? p2pkError : null}
                      labelClassName="text-[11px] font-mono font-bold tracking-wider text-on-surface-variant uppercase"
                      hintClassName="text-[11px] text-on-surface-variant"
                      errorClassName="text-[11px] text-error"
                    >
                      {(control) => (
                        <div className="flex items-center gap-2">
                          <input
                            {...control}
                            type="text"
                            value={p2pkRecipient}
                            onChange={(e) => setP2pkRecipient(e.target.value)}
                            placeholder="npub1... or 02..."
                            autoCapitalize="none"
                            autoCorrect="off"
                            spellCheck={false}
                            className="flex-1 min-w-0 bg-surface-container-lowest border border-outline-variant/40 rounded-xl px-3 py-2.5 text-xs font-mono text-on-surface placeholder:text-on-surface-variant/50 focus:outline-none focus:border-primary focus:ring-1 focus:ring-primary/40"
                          />
                          <button
                            type="button"
                            onClick={async () => {
                              try {
                                const text = await readClipboardText();
                                if (text) setP2pkRecipient(text.trim());
                              } catch {
                                /* Clipboard unavailable */
                              }
                            }}
                            className="px-2.5 py-2.5 rounded-xl bg-surface-container-highest hover:bg-surface-bright text-on-surface text-xs font-bold border border-outline-variant/30 transition-colors cursor-pointer shrink-0"
                          >
                            Paste
                          </button>
                          <IconButton
                            type="button"
                            aria-label="Scan recipient public key QR"
                            title="Scan public key QR"
                            onClick={() => setShowPubkeyScanner(true)}
                            className="shrink-0 bg-surface-container-highest border border-outline-variant/30 text-primary"
                          >
                            <QrCode size={16} />
                          </IconButton>
                        </div>
                      )}
                    </FormField>

                    {/* Optional Locktime & Issuer Refund */}
                    <div className="flex flex-col gap-2 pt-2 border-t border-outline-variant/15">
                      <label className="flex items-center justify-between gap-3 cursor-pointer select-none">
                        <div className="flex items-center gap-2 min-w-0">
                          <Clock size={14} className="text-primary shrink-0" />
                          <span className="text-xs font-semibold text-on-surface">
                            Allow issuer refund after expiry
                          </span>
                        </div>
                        <input
                          type="checkbox"
                          checked={p2pkRefundEnabled}
                          disabled={!hasIssuerNostrKey}
                          onChange={(e) => setP2pkRefundEnabled(e.target.checked)}
                          className="w-4 h-4 accent-primary cursor-pointer disabled:opacity-40"
                        />
                      </label>

                      {!hasIssuerNostrKey && (
                        <p className="text-[11px] text-on-surface-variant">
                          Configure your Nostr key in Settings &gt; Nostr to enable expiry refunds.
                        </p>
                      )}

                      {p2pkRefundEnabled && hasIssuerNostrKey && (
                        <div className="flex flex-col gap-2 pt-1">
                          <SlidingSegmentedControl<'30d' | '90d' | '365d'>
                            ariaLabel="Refund expiry period"
                            value={p2pkLocktimePreset === 'none' ? '90d' : p2pkLocktimePreset}
                            onChange={(val) => setP2pkLocktimePreset(val)}
                            options={[
                              { id: '30d', label: '30 Days' },
                              { id: '90d', label: '90 Days' },
                              { id: '365d', label: '1 Year' },
                            ]}
                          />
                          <p className="text-[11px] text-on-surface-variant">
                            If unclaimed after expiry, your wallet key can reclaim the note from History.
                          </p>
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>

          </div>
        </div>
      </div>

      {/* QR Scanner Overlay for recipient pubkey */}
      {showPubkeyScanner && (
        <div className="fixed inset-0 z-[100] bg-background/95 backdrop-blur-md flex flex-col items-center justify-center p-4">
          <div className="w-full max-w-md flex flex-col gap-6">
            <div className="rounded-2xl overflow-hidden border-2 border-primary relative shadow-[0_0_30px_rgba(255,184,116,0.3)] aspect-square bg-black">
              <Scanner
                onScan={(result) => {
                  if (result && result.length > 0) {
                    setP2pkRecipient(result[0].rawValue.trim());
                    setShowPubkeyScanner(false);
                  }
                }}
                onError={(e) => console.error(e)}
              />
            </div>
            <button
              type="button"
              onClick={() => setShowPubkeyScanner(false)}
              className="btn-gradient w-full py-4 rounded-2xl text-label-caps font-label-caps text-on-primary shadow-lg hover:opacity-90 active:scale-[0.98] transition-all cursor-pointer"
            >
              Cancel Scanner
            </button>
          </div>
        </div>
      )}

      {/* Sticky Bottom Navigation */}
      <div className="sticky bottom-0 z-30 mt-auto bg-surface/95 backdrop-blur-md -mx-container-padding px-container-padding md:-mx-10 md:px-10 pt-3.5 pb-[calc(1rem+env(safe-area-inset-bottom,0px))] border-t border-outline-variant/20 shadow-[0_-8px_24px_rgba(0,0,0,0.4)]">
        <button
          onClick={onIssue}
          disabled={issueDisabled}
          className="w-full py-3.5 sm:py-4 rounded-2xl btn-gradient text-on-primary font-extrabold text-[15px] sm:text-[16px] shadow-lg hover:opacity-90 active:scale-[0.98] transition-all disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2 cursor-pointer"
        >
          {loading ? (
            <Loader2 className="animate-spin w-5 h-5 text-on-primary" />
          ) : quantity > 1 ? (
            p2pkEnabled ? `Create ${quantity} Locked Notes` : `Create ${quantity} Notes`
          ) : p2pkEnabled ? (
            'Create Locked Note'
          ) : (
            'Create Note'
          )}
        </button>
      </div>
    </main>
  );
};
