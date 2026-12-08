import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowDown, Check, Loader2 } from 'lucide-react';
import { SovereignStampOverlay } from '../../components/shared/SovereignStampOverlay';
import { PageHeader } from '../../components/shared/PageHeader';
import { useWalletStore } from '../../store/wallet';
import { useCurrencyStore } from '../../store/currencyStore';
import { useTransferAvailability } from '../../hooks/useTransferAvailability';
import { useReviewQuoteRefresh } from '../../hooks/useReviewQuoteRefresh';
import {
  cancelConversion,
  checkStableConversion,
  executeStableConversion,
  executeFundingReturn,
  getActiveConversion,
  quoteFundingReturn,
  quoteStableConversion,
  recoverPendingConversion,
} from '../../services/stableBalanceService';
import { conversionCost, decodeQuote, formatUnits, parseUnits, USD_DECIMALS, conservativeOutput } from '../../services/stableBalanceModel';
import { dollarAmount, estimateTransferOutput, percentageAmount, TransferMinimumError } from '../../services/transferAmount';
import type { StableDirection, StableOperation } from '../../services/stableBalanceModel';
import type { PrepareSendPaymentResponse } from '@breeztech/breez-sdk-spark/web';
import { subscribeToSparkEvents } from '../../services/sparkService';
import { TransferPendingError, TransferFailedError, transferErrorDetails, transferErrorMessage, transferRetrySeconds } from '../../services/transferError';
import { TransferEntry } from './TransferEntry';
import { TransferReview } from './TransferReview';
import { TransferProgress } from './TransferProgress';
import '../../components/home/TransferFundsForm.css';

export interface TransferFundsScreenProps {
  initialDirection?: StableDirection;
  mintUrl: string;
  cashuBalance: number;
  stableBalance: bigint | null;
  onClose: () => void;
  onDone: () => void;
  onChange: () => void;
}

const stages: Record<string, string> = {
  funding: 'Preparing your Bitcoin',
  funded: 'Your Bitcoin is ready',
  converting: 'Your transfer is processing',
  settling: 'Adding Bitcoin to your balance',
  returning: 'Returning Bitcoin to your balance',
};

function money(units: bigint, dollars: boolean): string {
  if (!dollars) return `${units.toLocaleString()} sats`;
  const [whole, fraction = ''] = formatUnits(units, USD_DECIMALS).split('.');
  return `$${whole}.${fraction.padEnd(2, '0')}`;
}

export function TransferFundsScreen({
  initialDirection = 'toUsd',
  mintUrl,
  cashuBalance,
  stableBalance,
  onClose,
  onDone,
  onChange,
}: TransferFundsScreenProps) {
  const [direction, setDirection] = useState<StableDirection>(initialDirection);
  const [amount, setAmount] = useState('');
  const [selectedPercent, setSelectedPercent] = useState<number | null>(null);
  const [operation, setOperation] = useState<StableOperation | null>(null);
  const [showSuccess, setShowSuccess] = useState(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [progressDetails, setProgressDetails] = useState('');
  const [checkingProgress, setCheckingProgress] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [quoteRetryAt, setQuoteRetryAt] = useState(0);
  const quoteRetrySeconds = Math.max(0, Math.ceil((quoteRetryAt - now) / 1000));
  const busyRef = useRef(false);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const usdRate = useCurrencyStore((s) => s.rates.USD);
  const fetchRates = useCurrencyStore((s) => s.fetchRates);

  useEffect(() => {
    let live = true;
    void getActiveConversion()
      .then((op) => {
        if (live) {
          setOperation(op);
          if (op) setDirection(op.direction);
        }
      })
      .catch((e) => {
        if (live) setError(transferErrorDetails(e));
      })
      .finally(() => {
        if (live) setBusy(false);
      });
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    if (operation || busy) return;
    const update = () => {
      if (!document.hidden) void fetchRates();
    };
    update();
    const timer = setInterval(update, 3000);
    document.addEventListener('visibilitychange', update);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', update);
    };
  }, [operation, busy, fetchRates]);

  const applyReviewQuote = useCallback((next: StableOperation) => {
    setOperation(next);
    setError('');
  }, []);
  const reviewRefresh = useReviewQuoteRefresh(operation, !busy, cashuBalance, busyRef, applyReviewQuote);
  const reviewRetrySeconds = Math.max(0, Math.ceil((reviewRefresh.retryAt - now) / 1000));
  const needsClockTick =
    Boolean(operation && ['quoted', 'returnQuoted'].includes(operation.stage)) ||
    quoteRetryAt > now ||
    reviewRefresh.retryAt > now;

  useEffect(() => {
    if (!needsClockTick) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [needsClockTick]);

  const run = async (work: () => Promise<StableOperation | void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError('');
    setProgressDetails('');
    try {
      const next = (await work()) ?? (await getActiveConversion());
      setOperation(next);
      if (next?.stage === 'complete') setShowSuccess(true);
    } catch (e) {
      if (e instanceof TransferPendingError) {
        setProgressDetails(e.message);
        if (e.operation) setOperation(e.operation);
      } else {
        const retry = transferRetrySeconds(transferErrorDetails(e));
        if (retry !== null && !operation) {
          const started = Date.now();
          setNow(started);
          setQuoteRetryAt(started + retry * 1000);
        }
        setError(
          e instanceof TransferMinimumError
            ? `Enter at least ${money(e.minimum, direction === 'toSats')}${e.includesFees ? ', including fees' : ', plus fees'}.`
            : transferErrorDetails(e),
        );
      }
      try {
        const saved = await getActiveConversion();
        if (saved || !(e instanceof TransferPendingError)) setOperation(saved);
      } catch {
        /* Keep the saved stage visible. */
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
      void useWalletStore.getState().refreshWallet();
      onChange();
    }
  };

  const monitoredId = operation?.id;
  const monitoredStage = operation?.stage;
  useEffect(() => {
    if (busy || error || !monitoredId || !monitoredStage || !['funding', 'converting', 'settling', 'returning'].includes(monitoredStage)) return;
    let live = true;
    let attempts = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const schedule = (delayMs?: number) => {
      if (!live) return;
      if (timer) clearTimeout(timer);
      const wait = delayMs ?? Math.min(15000, 1000 * 2 ** Math.min(attempts++, 4));
      timer = setTimeout(() => {
        timer = null;
        void check();
      }, wait);
    };
    const check = async () => {
      if (!live) return;
      if (document.hidden || busyRef.current) {
        schedule(1000);
        return;
      }
      busyRef.current = true;
      setCheckingProgress(true);
      let failed = false;
      try {
        const next = await checkStableConversion(monitoredId);
        if (!live) return;
        setOperation(next);
        setProgressDetails('');
        if (next.stage === 'complete') setShowSuccess(true);
        if (['complete', 'refunded', 'funded'].includes(next.stage)) {
          void useWalletStore.getState().refreshWallet();
          onChangeRef.current();
        }
      } catch (failure) {
        if (!live) return;
        if (failure instanceof TransferFailedError) {
          failed = true;
          setError(transferErrorDetails(failure));
        } else setProgressDetails(transferErrorDetails(failure));
      } finally {
        busyRef.current = false;
        if (live) {
          setCheckingProgress(false);
          if (!failed) schedule();
        }
      }
    };
    const wake = () => {
      if (live && !document.hidden && !busyRef.current) {
        schedule(150);
      }
    };
    const onVisibilityChange = () => {
      if (!document.hidden) wake();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    const unsubscribeSpark = subscribeToSparkEvents((event) => {
      if (event.type === 'paymentSucceeded' || event.type === 'paymentMetadataUpdated') {
        wake();
      }
    });
    schedule(300);
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      unsubscribeSpark();
    };
  }, [monitoredId, monitoredStage, busy, error]);

  const toDollars = direction === 'toUsd';
  const sourceDecimals = toDollars ? 0 : USD_DECIMALS;
  const sourceBalance = toDollars ? BigInt(cashuBalance) : stableBalance;
  let sourceAmount = 0n;
  try {
    sourceAmount = parseUnits(amount, sourceDecimals);
  } catch {
    /* Empty or incomplete input. */
  }
  const estimate = estimateTransferOutput(direction, sourceAmount, usdRate);
  const insufficient = sourceBalance !== null && sourceAmount > sourceBalance;
  const availability = useTransferAvailability({ enabled: !busy && !operation, direction, mintUrl, sourceAmount });
  const suggestedMinimum = availability.minimum;
  const displayEstimate = estimate === null ? null : conservativeOutput(estimate);
  const constraintMessage = availability.limitsFailed
    ? 'Limits will be checked with your quote.'
    : !availability.limitsReady
      ? 'Checking transfer limits…'
      : availability.minimum
        ? `Minimum ${money(availability.minimum, !toDollars)} + fees. Maximum ${sourceBalance === null ? 'not available' : money(sourceBalance, !toDollars)}.`
        : `Maximum ${sourceBalance === null ? 'not available' : money(sourceBalance, !toDollars)}. Minimum checked with your quote.`;
  let amountMessage = '';
  if (insufficient) amountMessage = `Enter ${money(sourceBalance!, !toDollars)} or less.`;
  else if (suggestedMinimum !== null && sourceBalance !== null && suggestedMinimum > sourceBalance)
    amountMessage = `Your balance is below ${money(suggestedMinimum, !toDollars)} plus fees. Add funds or switch balances.`;
  else if (availability.belowMinimum) amountMessage = `Enter at least ${money(availability.minimum!, !toDollars)}, plus fees.`;
  else amountMessage = 'Includes a 3% movement allowance and the remaining balance will be moved back to your wallet.';
  const canReview =
    sourceAmount > 0n &&
    estimate !== null &&
    estimate > 0n &&
    sourceBalance !== null &&
    !insufficient &&
    !availability.belowMinimum;

  const setInput = (value: string) => {
    if (
      value.length > 18 ||
      !/^\d*(?:\.\d*)?$/.test(value) ||
      (toDollars && value.includes('.')) ||
      (value.split('.')[1]?.length ?? 0) > USD_DECIMALS
    )
      return;
    setAmount(value.startsWith('.') ? '0' + value : value);
    setSelectedPercent(null);
    setError('');
  };

  const isReturn =
    operation?.stage === 'returnQuoted' ||
    operation?.stage === 'returning' ||
    (operation?.stage === 'complete' && !!operation.return_quote_id);
  const isReview = operation?.stage === 'quoted' || operation?.stage === 'returnQuoted';
  const protectedReview = !!operation?.protection_bps && !isReturn;
  const expired = operation?.stage === 'quoted' && operation.expires_at * 1000 <= now;
  const done = operation?.stage === 'complete' || operation?.stage === 'refunded';
  const quote = operation ? decodeQuote<PrepareSendPaymentResponse>(isReturn ? operation.return_quote_json : operation.quote_json) : null;
  const exactOutput = operation ? money(isReturn ? BigInt(operation.return_amount) : BigInt(operation.output_amount), !isReturn && toDollars) : '';
  const output = operation && !isReturn && toDollars ? dollarAmount(BigInt(operation.output_amount)) : exactOutput;
  const debit = operation
    ? money(
        isReview && !protectedReview && !toDollars && quote?.conversionEstimate
          ? conversionCost(quote.conversionEstimate)
          : BigInt(operation.max_debit),
        !toDollars,
      )
    : '';
  const conversion = quote?.conversionEstimate;
  const estimatedCost = conversion && conversion.amountIn > 0n && conversion.fee >= 0n ? conversionCost(conversion) : null;
  const estimatedSpend =
    !isReturn && protectedReview && estimatedCost !== null
      ? toDollars
        ? money(estimatedCost, false)
        : dollarAmount(estimatedCost)
      : null;
  const reviewFeeText =
    isReturn && quote?.paymentMethod.type === 'bolt11Invoice'
      ? `${quote.paymentMethod.lightningFeeSats + (quote.paymentMethod.sparkTransferFeeSats ?? 0)} sats`
      : !isReturn && conversion && conversion.fee >= 0n
        ? toDollars
          ? `${conversion.fee > 0n ? dollarAmount(conversion.fee) : '$0.00'} + mint reserve`
          : conversion.fee > 0n
            ? dollarAmount(conversion.fee)
            : '$0.00'
        : 'Included in total';
  const bufferAmount =
    !isReturn && protectedReview && estimatedCost !== null && operation
      ? toDollars
        ? BigInt(operation.funding_sats) > estimatedCost
          ? BigInt(operation.funding_sats) - estimatedCost
          : 0n
        : BigInt(operation.max_debit) > estimatedCost
          ? BigInt(operation.max_debit) - estimatedCost
          : 0n
      : 0n;
  const bufferText =
    bufferAmount > 0n
      ? `${toDollars ? money(bufferAmount, false) : dollarAmount(bufferAmount)} (refundable)`
      : null;
  const liveRate =
    conversion && conversion.amountIn > 0n && conversion.amountOut > 0n
      ? dollarAmount(
          toDollars
            ? (conversion.amountOut * 100000000n) / conversion.amountIn
            : (conversion.amountIn * 100000000n) / conversion.amountOut,
        )
      : null;
  const errorMessage =
    !operation && quoteRetryAt > 0 && transferRetrySeconds(error) !== null
      ? quoteRetrySeconds > 0
        ? `The mint is busy. Try again in ${quoteRetrySeconds} seconds. No money was moved.`
        : 'You can try again now. No money was moved.'
      : transferErrorMessage(error, operation && !['quoted', 'cancelled'].includes(operation.stage) ? 'pending' : 'review');

  const edit = () =>
    operation
      ? void run(async () => {
          if (operation.stage === 'quoted') setAmount(formatUnits(BigInt(operation.max_debit), sourceDecimals));
          await cancelConversion(operation);
        })
      : onClose();
  const review = () =>
    void run(() => {
      if (Date.now() < quoteRetryAt) throw new Error('Wait for the mint’s retry delay before requesting another quote.');
      if (!canReview || estimate === null) throw new Error('Enter an amount within your available balance.');
      return quoteStableConversion(direction, conservativeOutput(estimate), mintUrl, cashuBalance, sourceAmount, { protected: true });
    });

  const entryActionLabel = busy ? 'Getting rate and fees…' : quoteRetrySeconds > 0 ? `Try again in ${quoteRetrySeconds}s` : 'Review transfer';
  const confirmationActionLabel = busy
    ? 'Transferring…'
    : reviewRefresh.refreshing
      ? 'Updating rate…'
      : expired
        ? 'Review expired'
        : isReturn
          ? 'Confirm return'
          : 'Confirm transfer';
  const progressActionLabel = busy || checkingProgress ? 'Checking…' : operation?.stage === 'funded' ? 'Continue transfer' : 'Check progress';

  const percentDisabled: Record<number, boolean> = {};
  for (const percent of [25, 50, 75, 100]) {
    percentDisabled[percent] =
      busy ||
      sourceBalance === null ||
      sourceBalance === 0n ||
      (suggestedMinimum !== null && sourceBalance !== null && percentageAmount(sourceBalance, percent) < suggestedMinimum);
  }

  return (
    <main className={`transfer-screen ${!operation ? 'is-entry' : ''} flex-grow w-full max-w-[480px] md:max-w-[600px] mx-auto px-container-padding md:px-10`}>
      <PageHeader
        sticky={false}
        className="transfer-page-header"
        title={operation?.stage === 'refunded' ? 'Transfer returned' : done ? 'Transfer complete' : isReview ? 'Review transfer' : operation ? 'Your transfer' : 'Transfer funds'}
        subtitle={done ? 'Return to your wallet to see your balance' : isReview ? 'Check your amount and fees' : operation ? 'View the progress of your transfer' : 'Move between Bitcoin and dollars'}
        onBack={isReview ? edit : onClose}
        backDisabled={busy || reviewRefresh.refreshing}
      />
      <div className="transfer-content">
        {!operation && (
          <TransferEntry
            toDollars={toDollars}
            amount={amount}
            busy={busy}
            mintUrl={mintUrl}
            canReview={canReview}
            quoteRetrySeconds={quoteRetrySeconds}
            entryActionLabel={entryActionLabel}
            sourceBalanceText={sourceBalance === null ? 'Balance unavailable' : toDollars ? money(sourceBalance, false) : dollarAmount(sourceBalance)}
            destinationBalanceText={
              toDollars
                ? stableBalance === null
                  ? 'Balance unavailable'
                  : `Balance: ${dollarAmount(stableBalance)}`
                : `Balance: ${cashuBalance.toLocaleString()} sats`
            }
            displayEstimateText={
              displayEstimate === null
                ? '—'
                : toDollars
                  ? `≈ ${dollarAmount(displayEstimate)}`
                  : `≈ ${displayEstimate.toLocaleString()} sats`
            }
            constraintMessage={constraintMessage}
            amountMessage={amountMessage}
            hasAmountError={insufficient || availability.belowMinimum}
            selectedPercent={selectedPercent}
            percentDisabled={percentDisabled}
            showRefreshBalance={sourceBalance === null}
            showRefreshRate={!usdRate}
            onInputChange={setInput}
            onSwitchDirection={() => {
              setDirection(toDollars ? 'toSats' : 'toUsd');
              setAmount('');
              setSelectedPercent(null);
              setError('');
            }}
            onSelectPercent={(percent) => {
              setAmount(formatUnits(percentageAmount(sourceBalance!, percent), sourceDecimals));
              setSelectedPercent(percent);
              setError('');
            }}
            onRefreshBalance={onChange}
            onRefreshRate={() => void fetchRates()}
            onReview={review}
          />
        )}
        {operation && (
          <>
            <div className="transfer-receipt">
              <div className={`transfer-receipt-symbol ${done ? 'is-done' : ''}`}>
                {done ? <Check size={26} /> : busy ? <Loader2 className="animate-spin" size={25} /> : <ArrowDown size={25} />}
              </div>
              <p className="transfer-receipt-label">
                {operation.stage === 'refunded'
                  ? toDollars
                    ? 'Returning funds to your Bitcoin balance'
                    : 'Your money has been returned'
                  : done
                    ? isReturn
                      ? 'Returned to Bitcoin'
                      : 'Added to your balance'
                    : isReturn
                      ? 'Return to Bitcoin'
                      : protectedReview && !done
                        ? 'You receive at least'
                        : 'You receive'}
              </p>
              <p className="transfer-receipt-amount">{operation.stage === 'refunded' ? 'Transfer cancelled' : output}</p>
              <p className="transfer-receipt-currency">{isReturn || !toDollars ? 'Bitcoin balance' : 'Dollar balance'}</p>
            </div>
            {isReview && (
              <TransferReview
                toDollars={toDollars}
                isReturn={isReturn}
                protectedReview={protectedReview}
                estimatedSpend={estimatedSpend}
                debit={debit}
                maxDebitLabel={!isReturn && !protectedReview && !toDollars ? money(BigInt(operation.max_debit), true) : undefined}
                feeText={reviewFeeText}
                bufferText={bufferText}
                liveRate={liveRate}
                statusHint={
                  !isReturn
                    ? protectedReview
                      ? expired
                        ? 'Review expired. Get a new quote before confirming.'
                        : `Fixed review · ${Math.max(0, Math.ceil((operation.expires_at * 1000 - now) / 1000))}s to confirm`
                      : reviewRefresh.refreshing
                        ? 'Updating rate and fees…'
                        : reviewRefresh.error
                          ? reviewRetrySeconds > 0
                            ? `Couldn’t update the rate. Retrying in ${reviewRetrySeconds}s…`
                            : 'Couldn’t update the rate. Check again before confirming.'
                          : `Live quote · updates in ${Math.max(0, Math.ceil((operation.expires_at * 1000 - 40000 - now) / 1000))}s`
                    : null
                }
                refreshErrorDetails={!isReturn && reviewRefresh.error ? transferErrorDetails(reviewRefresh.error) : null}
                guidanceText={
                  protectedReview
                    ? toDollars
                      ? 'A 3% movement allowance is included in your maximum. Unused sats remain yours and return automatically when at least 100 sats are available.'
                      : 'Your maximum includes a 3% movement allowance. Any unused dollars stay in your Dollar balance.'
                    : isReturn
                      ? 'Return your Bitcoin without completing the transfer. A small amount may remain to cover fees.'
                      : toDollars
                        ? 'Only this amount moves. The rest of your Bitcoin stays in your balance.'
                        : 'The rate may move slightly before the transfer completes.'
                }
                aboutText={
                  !isReturn
                    ? `${
                        protectedReview
                          ? `Minimum received: ${exactOutput}. We recheck the provider price within your approved spending limit. If it no longer fits, we stop safely rather than spend more. Network or provider failures can still delay a transfer.`
                          : `Exact amount: ${exactOutput}. Provider slippage is limited to 0.1%.`
                      } Your Dollar balance is held as a dollar-linked digital asset, rather than a bank deposit. Its value depends on it maintaining its link to the dollar.`
                    : null
                }
                busy={busy}
                refreshing={reviewRefresh.refreshing}
                expired={!!expired}
                hasRefreshError={!!reviewRefresh.error}
                reviewRetrySeconds={reviewRetrySeconds}
                confirmationActionLabel={confirmationActionLabel}
                onConfirm={() => void run(() => (isReturn ? executeFundingReturn(operation.id) : executeStableConversion(operation.id)))}
                onRetryQuote={reviewRefresh.retry}
                onEdit={edit}
              />
            )}
            {!isReview && (
              <TransferProgress
                done={done}
                stageMessage={stages[operation.stage] ?? 'Your transfer is saved'}
                autoChecking={!error && ['funding', 'converting', 'settling', 'returning'].includes(operation.stage)}
                progressDetails={progressDetails}
                busy={busy}
                checkingProgress={checkingProgress}
                progressActionLabel={progressActionLabel}
                canReturnFunding={operation.stage === 'funded'}
                canRecover={operation.stage === 'converting'}
                onPrimaryProgress={() =>
                  void run(() => (operation.stage === 'funded' ? executeStableConversion(operation.id) : checkStableConversion(operation.id)))
                }
                onQuoteReturn={() => void run(() => quoteFundingReturn(operation.id))}
                onRecover={() => void run(() => recoverPendingConversion(operation.id))}
                onClose={onClose}
                onDone={onDone}
              />
            )}
          </>
        )}
        {error && (
          <div className="transfer-error" role="alert">
            <p>{errorMessage}</p>
            <details>
              <summary>Technical details</summary>
              <p>{error}</p>
            </details>
          </div>
        )}
      </div>
      <SovereignStampOverlay
        status={showSuccess ? 'success' : null}
        amountDisplay={output}
        currency=""
        title={isReturn ? 'Bitcoin returned' : 'Transfer complete'}
        badgeLabel={isReturn ? 'Returned' : 'Converted'}
        actionLabel="Back to wallet"
        onDismiss={() => {
          setShowSuccess(false);
          onDone();
        }}
      />
    </main>
  );
}
