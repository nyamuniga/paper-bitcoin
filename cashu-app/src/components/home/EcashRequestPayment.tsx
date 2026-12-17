import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { invoke } from '@tauri-apps/api/core';
import { nip19 } from 'nostr-tools';
import {
  parseFlexibleCashuRequest,
  selectFlexibleRequestMint,
  selectRequestMint,
  qrRequestTransport,
  paymentRequestKey,
  withRequestAmount,
  type CashuPaymentRequest,
  type FlexibleCashuPaymentRequest,
} from '../../services/cashuRequests';
import { deliverQrPayment } from '../../services/qrPayment';
import { loadEcashInvoice, saveInvoicePayment } from '../../services/savedEcashInvoices';
import {
  getEcashPaymentQuote,
  resumeEcashPayment,
  sendEcashRequestPayment,
  validateEcashPayment,
  type EcashPaymentQuote as Quote,
  type PreparedEcashPayment as PreparedPayment,
} from '../../services/ecashNativeAdapter';
import { useWalletStore } from '../../store/wallet';
import { useNostrStore } from '../../store/nostrStore';
import { getGlobalNostrPrivateKey, markOpenCashuTokenClaimed } from '../../hooks/useNostr';
import { useSwappableAmount } from '../../hooks/useSwappableAmount';
import { AmountDisplay } from '../shared/AmountDisplay';
import { NumberPad } from '../shared/NumberPad';
import { MintBalancePicker } from '../shared/MintBalancePicker';
import { FullScreenLoader } from '../shared/FullScreenLoader';
import { MintName } from '../shared/MintName';

interface Merchant {
  raw: string;
  request: CashuPaymentRequest;
  mint: string;
  quote?: Quote;
  prepared?: PreparedPayment;
  key: string;
  fromAmountless?: boolean;
}

interface PendingAmountEntry {
  raw: string;
  request: FlexibleCashuPaymentRequest;
  acceptedMints: string[];
  mint: string;
}
interface Props {
  mintUrl: string;
  paused: boolean;
  onPrepared: (payment: PreparedPayment, amount: number) => void;
  onSelfClaimed?: (amount: number) => void;
  onBusy: (busy: boolean) => void;
  onStartRequest: () => void;
  onDismiss?: () => void;
  initialRequest?: string;
  requestKey?: number;
}

const secondaryButton = 'w-full min-h-11 px-4 py-2 rounded-xl text-[#a3b5aa] text-sm font-semibold hover:bg-surface-bright focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer flex items-center justify-center gap-2';
const sats = (amount: number) => `${amount.toLocaleString()} ${amount === 1 ? 'sat' : 'sats'}`;

export function EcashRequestPayment({ mintUrl, paused, onPrepared, onSelfClaimed, onBusy, onStartRequest, onDismiss, initialRequest, requestKey }: Props) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [merchant, setMerchant] = useState<Merchant | null>(null);
  const [amountEntry, setAmountEntry] = useState<PendingAmountEntry | null>(null);
  const [enteredAmount, setEnteredAmount] = useState('');
  const sequence = useRef(0);
  const working = useRef(false);
  const alive = useRef(false);
  const balances = useWalletStore(s => s.mintBalances);
  const swappable = useSwappableAmount({
    satsValue: enteredAmount,
    onSatsChange: setEnteredAmount,
  });

  const acceptedBalances = useMemo(() => {
    if (!amountEntry) return {};
    const filtered: Record<string, number> = {};
    for (const url of amountEntry.acceptedMints) {
      if (url in balances) filtered[url] = balances[url];
    }
    return filtered;
  }, [amountEntry, balances]);

  const stop = () => {
    sequence.current++;
    working.current = false;
    setBusy(false);
    setMessage('');
  };

  useEffect(() => {
    alive.current = true;
    const visibility = () => { if (document.hidden) stop(); };
    document.addEventListener('visibilitychange', visibility);
    return () => {
      alive.current = false;
      sequence.current++;
      document.removeEventListener('visibilitychange', visibility);
    };
  }, []);

  useEffect(() => { if (paused) stop(); }, [paused]);
  useEffect(() => {
    onBusy(busy || merchant !== null || amountEntry !== null || Boolean(error));
  }, [busy, merchant, amountEntry, error, onBusy]);

  const run = async (label: string, action: (id: number) => Promise<void>) => {
    if (working.current) return;
    working.current = true;
    const id = ++sequence.current;
    setBusy(true);
    setError('');
    setMessage(label);
    try { await action(id); }
    catch (e) {
      if (alive.current && id === sequence.current) { setError(String(e)); setMessage(''); }
    } finally {
      if (alive.current && id === sequence.current) { working.current = false; setBusy(false); }
    }
  };
  const current = (id: number) => alive.current && id === sequence.current;
  const reviewRequest = async (raw: string, id: number) => {
    if (!current(id)) return;
    const parsed = parseFlexibleCashuRequest(raw);
    qrRequestTransport(parsed); // Reject unsupported transports before preparing funds.
    if (parsed.amount === null) {
      const { mint, acceptedMints } = selectFlexibleRequestMint(parsed, balances, mintUrl);
      if (!current(id)) return;
      setMerchant(null);
      setEnteredAmount('');
      setAmountEntry({ raw, request: parsed, acceptedMints, mint });
      setMessage('');
      return;
    }
    const request = withRequestAmount(parsed, parsed.amount);
    const key = paymentRequestKey(request);
    const [byKey, byRaw] = key !== raw
      ? await Promise.all([resumeEcashPayment(key), resumeEcashPayment(raw)])
      : [await resumeEcashPayment(key), null];
    const prepared = byKey || byRaw;
    if (!current(id)) return;
    setAmountEntry(null);
    if (prepared) {
      setMerchant({ raw, request, mint: prepared.mint_url, prepared, key });
      onPrepared(prepared, request.amount);
      setMessage('');
      return;
    }
    const mint = selectRequestMint(request, balances, mintUrl);
    const quote = await getEcashPaymentQuote(mint, request.amount);
    if (!current(id)) return;
    setMerchant({ raw, request, mint, quote, key });
    setMessage('');
  };

  const reviewEnteredAmount = () => {
    if (!amountEntry) return;
    const typedSats = parseInt(enteredAmount, 10) || 0;
    const available = balances[amountEntry.mint] ?? 0;
    if (typedSats <= 0 || typedSats > available) return;
    const selected = amountEntry;
    return run('Quoting payment…', async id => {
      const fixed = withRequestAmount(selected.request, typedSats);
      const quote = await getEcashPaymentQuote(selected.mint, fixed.amount);
      if (!current(id)) return;
      // Use a fresh per-attempt key for reusable amountless requests so repeated payments never collide.
      const key = selected.request.id
        ? paymentRequestKey(fixed)
        : `cashu-open:${crypto.randomUUID()}`;
      setMerchant({
        raw: selected.raw,
        request: fixed,
        mint: selected.mint,
        quote,
        key,
        fromAmountless: true,
      });
      setMessage('');
    });
  };

  const reviewQr = (raw: string) => {
    onStartRequest();
    return run('Loading payment…', id => reviewRequest(raw, id));
  };
  useEffect(() => {
    if (!initialRequest) return;
    const timer = setTimeout(() => { void reviewQr(initialRequest); }, 0);
    return () => clearTimeout(timer);
  }, [initialRequest, requestKey]);

  const payMerchant = () => {
    if (!merchant) return;
    const selected = merchant;
    return run('Preparing payment. Your token will be kept in History if delivery is interrupted.', async id => {
      let prepared = selected.prepared;
      if (!prepared) {
        if (!selected.quote) throw new Error('Scan the merchant request again.');
        const result = await sendEcashRequestPayment({
          mintUrl: selected.mint, amount: selected.request.amount, pubkey: selected.request.pubkey,
          paymentRequest: selected.key, paymentMaxTotal: selected.quote.total,
        });
        prepared = { token: result.token_v4, token_v3: result.token_v3, tx_id: result.tx_id, mint_url: selected.mint };
        void useWalletStore.getState().refreshWallet().catch(() => {});
        if (!current(id)) return;
        setMerchant({ ...selected, prepared });
        onPrepared(prepared, selected.request.amount);
      }
      await validateEcashPayment(prepared.token, selected.request.amount);
      if (!current(id)) return;
      if (!prepared.token_v3) throw new Error('The saved payment has no delivery token. Recover it in History.');
      setMessage('Delivering payment…');
      const transport = qrRequestTransport(selected.request);

      let ownPubkeyHex: string | null = null;
      const currentNpub = useNostrStore.getState().npub;
      if (currentNpub) {
        try {
          const decoded = nip19.decode(currentNpub);
          if (decoded.type === 'npub' && typeof decoded.data === 'string') {
            ownPubkeyHex = decoded.data;
          }
        } catch {
          ownPubkeyHex = null;
        }
      }
      const isSelfOpenRequest = !selected.request.id && Boolean(ownPubkeyHex && transport.pubkey === ownPubkeyHex);
      if (isSelfOpenRequest) {
        // Prevent the global background NIP-17 inbox from racing with our immediate self-claim.
        markOpenCashuTokenClaimed(prepared.token_v3);
      }

      await deliverQrPayment(prepared.token_v3, selected.request.id, transport);

      // Same-wallet settlement: if paying an invoice or open Cashu Request owned by THIS wallet,
      // claim it immediately so the user does not stall waiting on an unmounted Receive screen.
      if (selected.request.id) {
        const ownInvoice = await loadEcashInvoice(selected.request.id).catch(() => null);
        if (ownInvoice && ownInvoice.status !== 'paid') {
          setMessage('Claiming your invoice payment…');
          await saveInvoicePayment(ownInvoice.id, prepared.token_v3).catch(() => undefined);
          await invoke<number>('receive_ecash', {
            tokenString: prepared.token_v3,
            expectedMint: ownInvoice.mint,
            expectedAmount: ownInvoice.amount,
            expectedInvoiceId: ownInvoice.id,
            nostrKey: getGlobalNostrPrivateKey() || undefined,
          });
          void useWalletStore.getState().refreshWallet().catch(() => {});
          if (current(id)) {
            setMerchant(null);
            setAmountEntry(null);
            setEnteredAmount('');
            setMessage('');
            onSelfClaimed?.(selected.request.amount);
            return;
          }
        }
      } else if (isSelfOpenRequest) {
        setMessage('Claiming your Cashu request payment…');
        await invoke<number>('receive_ecash', {
          tokenString: prepared.token_v3,
          nostrKey: getGlobalNostrPrivateKey() || undefined,
        });
        void useWalletStore.getState().refreshWallet().catch(() => {});
        if (current(id)) {
          setMerchant(null);
          setAmountEntry(null);
          setEnteredAmount('');
          setMessage('');
          onSelfClaimed?.(selected.request.amount);
          return;
        }
      }

      if (current(id)) setMessage('Payment sent. Waiting for the recipient to claim it.');
    });
  };

  const qrDisabled = paused || busy;

  if (!initialRequest && !merchant && !amountEntry && !error && !busy) return null;

  const waitingForClaim = !busy && !error && Boolean(message);
  const showOverlayLoader = busy || waitingForClaim;

  const typedAmountSats = parseInt(enteredAmount, 10) || 0;
  const amountEntryBalance = amountEntry ? (balances[amountEntry.mint] ?? 0) : 0;
  const amountEntryInsufficient = typedAmountSats > amountEntryBalance;
  const canReviewAmount = typedAmountSats > 0 && !amountEntryInsufficient && !qrDisabled;

  return <section className="ecash-request-review flex flex-col flex-1 min-h-0 gap-3 sm:gap-4" aria-label="Review ecash payment">
    {showOverlayLoader && (
      <FullScreenLoader
        title={waitingForClaim ? 'Waiting for Recipient...' : merchant ? 'Sending Payment...' : 'Loading Invoice...'}
        message={message || (merchant ? 'Preparing and delivering your ecash payment.' : 'Fetching payment details from the mint.')}
      />
    )}
    <div className="flex-1 min-h-0 overflow-y-auto flex flex-col gap-3 sm:gap-4">
      {!merchant && amountEntry && (
        <div className="flex-1 min-h-0 flex flex-col gap-3">
          <div className="shrink-0 flex flex-col gap-2">
            <MintBalancePicker
              mintUrl={amountEntry.mint}
              balances={acceptedBalances}
              onSelect={(nextMint) => setAmountEntry((prev) => (prev ? { ...prev, mint: nextMint } : prev))}
              disabled={qrDisabled}
            />
            {amountEntry.request.description && (
              <p className="text-xs text-center text-on-surface-variant break-words">
                {amountEntry.request.description}
              </p>
            )}
          </div>
          <div className="ecash-page-amount flex flex-col items-center justify-center gap-1">
            <AmountDisplay
              amount={enteredAmount}
              compact
              primaryDisplay={swappable.primaryDisplay}
              secondaryDisplay={swappable.secondaryDisplay}
              inputMode={swappable.inputMode}
              onToggleCurrency={swappable.canSwap ? swappable.toggleMode : undefined}
              currencyCode={swappable.currencyCode}
            />
            {amountEntryInsufficient && (
              <p className="text-error text-[12px] font-label-caps text-center">
                Insufficient balance (₿{amountEntryBalance.toLocaleString()} available)
              </p>
            )}
          </div>
          <div className="ecash-number-pad" role="group" aria-label="Cashu request amount keypad">
            <NumberPad
              value={swappable.keypadValue}
              onChange={swappable.onKeypadChange}
              allowDecimal={swappable.allowDecimal}
              disabled={qrDisabled}
              compact
            />
          </div>
        </div>
      )}
      {merchant && <>
        <div className="text-center py-2">
          <p className="text-[13px] text-[#a3b5aa] mb-0.5">You pay</p>
          <strong className="block text-[clamp(26px,6dvh,42px)] font-bold leading-tight text-primary tabular-nums break-words">
            ₿{merchant.request.amount.toLocaleString()}
          </strong>
          {merchant.request.description && <p className="text-sm text-on-surface mt-1.5 break-words">{merchant.request.description}</p>}
        </div>
        <dl className="text-[14px] text-[#a3b5aa]">
          <div className="flex items-center justify-between gap-4 py-2.5">
            <dt className="shrink-0">From mint</dt>
            <dd className="min-w-0 text-right text-[#f7f4eb]">
              <MintName mintUrl={merchant.mint} className="truncate block" />
            </dd>
          </div>
          {merchant.quote && <>
            <div className="flex items-center justify-between gap-4 py-2.5">
              <dt>Fees</dt>
              <dd className="text-right text-[#f7f4eb] tabular-nums">
                {merchant.quote.receiver_fee + merchant.quote.sender_fee === 0 ? 'No fees' : sats(merchant.quote.receiver_fee + merchant.quote.sender_fee)}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-4 py-2.5 mt-1.5 border-t border-[#33453a] font-semibold text-[#f7f4eb]">
              <dt>Total you pay</dt>
              <dd className="text-right tabular-nums">₿{merchant.quote.total.toLocaleString()}</dd>
            </div>
          </>}
        </dl>
        <p className="text-[12px] leading-[1.6] text-[#a3b5aa]">
          {merchant.prepared && !message
            ? 'This payment is saved in History. Retrying sends the same token without charging you again.'
            : 'Confirming sends this ecash payment directly to the recipient.'}
        </p>
        <details className="group text-xs text-[#a3b5aa]">
          <summary className="min-h-8 sm:min-h-9 flex items-center gap-2 cursor-pointer focus-visible:outline-2 focus-visible:outline-primary">Payment details<ChevronDown size={14} aria-hidden="true" className="transition-transform group-open:rotate-180"/></summary>
          <dl className="space-y-2 pb-2">
            <div><dt className="font-medium text-on-surface">Mint address</dt><dd className="break-all mt-1">{merchant.mint}</dd></div>
            {merchant.quote && <><div className="flex justify-between gap-4"><dt>Recipient fee allowance</dt><dd className="shrink-0">{sats(merchant.quote.receiver_fee)}</dd></div><div className="flex justify-between gap-4"><dt>Mint fee</dt><dd className="shrink-0">{sats(merchant.quote.sender_fee)}</dd></div></>}
          </dl>
        </details>
      </>}
      {error && (
        <div role="alert" className="rounded-2xl border border-error/30 bg-error/10 px-4 py-3 text-sm text-error break-words [overflow-wrap:anywhere]">
          {error}
        </div>
      )}
    </div>
    {!merchant && amountEntry && (
      <div className="flex-none pt-2">
        <button
          type="button"
          className="btn-gradient w-full min-h-12 py-3 px-4 rounded-2xl text-on-primary text-base font-semibold transition-all duration-200 flex items-center justify-center gap-2 cursor-pointer hover:opacity-90 active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-primary focus-visible:outline-offset-2 disabled:opacity-50 disabled:cursor-not-allowed"
          disabled={!canReviewAmount}
          onClick={() => void reviewEnteredAmount()}
        >
          Review Payment
        </button>
      </div>
    )}
    {merchant && (
      <div className="flex-none pt-2">
        <button
          type="button"
          className="btn-gradient w-full min-h-12 py-3 px-4 rounded-2xl text-on-primary text-base font-semibold transition-all duration-200 flex items-center justify-center gap-2 cursor-pointer hover:opacity-90 active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-primary focus-visible:outline-offset-2 disabled:opacity-50 disabled:cursor-not-allowed"
          disabled={qrDisabled || (!merchant.quote && !merchant.prepared)}
          onClick={payMerchant}
        >
          {merchant.prepared ? 'Retry delivery' : `Pay ${sats(merchant.quote!.total)}`}
        </button>
      </div>
    )}
    {!merchant && !amountEntry && error && (
      <div className="flex-none pt-2">
        <button type="button" className={secondaryButton} onClick={() => { stop(); setError(''); onDismiss?.(); }}>Back</button>
      </div>
    )}
  </section>;
}
