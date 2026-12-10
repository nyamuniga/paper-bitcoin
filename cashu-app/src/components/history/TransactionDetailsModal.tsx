import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { X, ArrowDownLeft, ArrowUpRight, Banknote, CheckCircle, AlertCircle, XCircle, Copy, Check, Clock, Download, ExternalLink } from 'lucide-react';
import { Transaction } from './TransactionCard';
import { toast } from 'react-hot-toast';
import { SafeQRCode } from '../shared/SafeQRCode';
import { useUrEncoder } from '../../hooks/useUrEncoder';
import { BottomSheet } from '../shared/BottomSheet';
import { EcashReceiveInvoice } from '../home/EcashReceiveInvoice';
import { MintName } from '../shared/MintName';
import { MintIcon } from '../shared/MintIcon';
import { IconButton } from '../shared/IconButton';
import { openMempoolTx, openMempoolAddress } from '../../utils/mempool';
import { writeClipboardText } from '../../utils/clipboard';
import { useTransactionStore } from '../../store/transactionStore';
import { useWalletStore } from '../../store/wallet';
import { useAddressBookStore } from '../../store/addressBookStore';
import { useCurrencyStore } from '../../store/currencyStore';
import { formatCompactFiatEstimate } from '../../services/currencyService';
import { findMatchingContact, customContactName } from '../../services/contactLookup';
import { getGlobalNostrPrivateKey } from '../../hooks/useNostr';
import { invoke } from '@tauri-apps/api/core';

interface TransactionDetailsModalProps {
  tx: Transaction;
  onClose: () => void;
  onRecover?: () => void;
  onCheckClaimed?: () => void;
  onRetryReceiveEcash?: () => void;
  onClaimSavedNote?: () => void;
  onRetryMint?: (txId: string) => void;
  onCheckIssue?: (txId: string) => void;
  onDownloadNote?: (txId: string, amount: number, serial?: string) => void;
}

export const TransactionDetailsModal: React.FC<TransactionDetailsModalProps> = ({
  tx,
  onClose,
  onRecover,
  onCheckClaimed,
  onRetryReceiveEcash,
  onClaimSavedNote,
  onRetryMint,
  onCheckIssue,
  onDownloadNote
}) => {
  const navigate = useNavigate();
  const preferredCurrency = useCurrencyStore((s) => s.preferredCurrency);
  const rates = useCurrencyStore((s) => s.rates);
  const fiatEstimate = formatCompactFiatEstimate(tx.amount, preferredCurrency, rates);
  const isRequest = 'EcashRequest' in tx.tx_type;
  const [invoiceActionsContainer, setInvoiceActionsContainer] = useState<HTMLDivElement | null>(null);
  const [requestStatus, setRequestStatus] = useState<'pending' | 'received' | 'paid'>(tx.tx_type.EcashRequest?.status ?? 'pending');
  const status = isRequest ? requestStatus === 'paid' ? 'Success' : 'Pending' : tx.status;
  const isMint = 'Mint' in tx.tx_type;
  const isIssue = 'Issue' in tx.tx_type;
  const isMelt = 'Melt' in tx.tx_type;
  const isRedeem = 'Redeem' in tx.tx_type;
  const isDeferredRedeem = isRedeem && status === 'Pending' && Boolean(tx.tx_type.Redeem?.claim_deferred);
  const isSend = 'Send' in tx.tx_type;
  const isReceiveEcash = 'ReceiveEcash' in tx.tx_type;
  const isDeferredReceive = isReceiveEcash && status === 'Pending' && Boolean(tx.tx_type.ReceiveEcash.claim_deferred);
  const [claimingSaved, setClaimingSaved] = useState(false);
  const [reclaimingNote, setReclaimingNote] = useState(false);
  const isReceiveLightning = 'ReceiveLightning' in tx.tx_type;
  const isSendOnchain = 'SendOnchain' in tx.tx_type;
  const isReceiveOnchain = 'ReceiveOnchain' in tx.tx_type;
  const isReceive = isRequest || isReceiveEcash || isReceiveLightning || isReceiveOnchain;
  const isInflow = isMint || isRedeem || isReceive || tx.momo_direction === 'RWF_TO_SATS';

  const onchainTxid = isSendOnchain
    ? tx.tx_type.SendOnchain.txid
    : isReceiveOnchain
      ? tx.tx_type.ReceiveOnchain.txid
      : null;

  const onchainAddress = isSendOnchain
    ? tx.tx_type.SendOnchain.address
    : isReceiveOnchain
      ? tx.tx_type.ReceiveOnchain.address || tx.tx_type.ReceiveOnchain.boarding_address
      : null;

  const quoteId = isMint
    ? tx.tx_type.Mint.quote_id
    : (isMelt
      ? tx.tx_type.Melt.quote_id
      : (isIssue
        ? tx.tx_type.Issue.quote_id
        : (isReceiveLightning ? tx.tx_type.ReceiveLightning.quote_id : '')));

  const contacts = useAddressBookStore((s) => s.contacts);
  const isMomo = tx.momo_direction === 'RWF_TO_SATS' || tx.momo_direction === 'SATS_TO_RWF';

  const inlineTokenString = isSend
    ? (tx.tx_type.Send?.token_string ?? null)
    : (isReceiveEcash ? (tx.tx_type.ReceiveEcash?.token_string ?? null) : null);
  const inlineInvoice = isMelt
    ? (tx.tx_type.Melt?.invoice ?? null)
    : (isReceiveLightning ? (tx.tx_type.ReceiveLightning?.invoice ?? null) : null);
  const inlineRecipient = isMelt ? (tx.tx_type.Melt?.recipient ?? null) : null;

  const expectsOnDemandDetail =
    (!inlineTokenString &&
      ((isSend && Boolean(tx.tx_type.Send?.has_token)) ||
        (isReceiveEcash && Boolean(tx.tx_type.ReceiveEcash?.has_token)))) ||
    (!inlineInvoice &&
      ((isMelt && Boolean(tx.tx_type.Melt?.has_invoice)) ||
        (isReceiveLightning && Boolean(tx.tx_type.ReceiveLightning?.has_invoice))));

  const [loadedDetail, setLoadedDetail] = useState<{
    id: string;
    token_string: string | null;
    proof_count: number | null;
    note_serial: string | null;
    invoice: string | null;
    recipient: string | null;
  } | null>(null);

  useEffect(() => {
    if (!expectsOnDemandDetail) return;
    let cancelled = false;
    invoke<{
      id: string;
      token_string?: string | null;
      proof_count?: number | null;
      note_serial?: string | null;
      invoice?: string | null;
      recipient?: string | null;
    }>('get_transaction_detail', { txId: tx.id })
      .then((detail) => {
        if (!cancelled) {
          setLoadedDetail({
            id: detail.id,
            token_string: detail.token_string ?? null,
            proof_count: detail.proof_count ?? null,
            note_serial: detail.note_serial ?? null,
            invoice: detail.invoice ?? null,
            recipient: detail.recipient ?? null,
          });
        }
      })
      .catch(() => {
        // Non-fatal in browser fixtures without native backend.
      });
    return () => {
      cancelled = true;
    };
  }, [tx.id, expectsOnDemandDetail]);

  const tokenString =
    inlineTokenString ?? (loadedDetail?.id === tx.id ? loadedDetail.token_string : null);
  const lightningInvoice = !isMomo
    ? (inlineInvoice ?? (loadedDetail?.id === tx.id ? loadedDetail.invoice : null))
    : null;
  const lightningRecipient = !isMomo && isMelt
    ? (inlineRecipient ?? (loadedDetail?.id === tx.id ? loadedDetail.recipient : null))
    : null;
  const momoPhone = isMomo ? (tx.momo_phone_number?.trim() || null) : null;

  const momoContact = momoPhone ? findMatchingContact(contacts, 'momo', momoPhone) : null;
  const momoContactName = customContactName(momoContact, 'momo', momoPhone);
  const lightningContact = lightningRecipient
    ? findMatchingContact(contacts, 'lightning', lightningRecipient)
    : null;
  const lightningContactName = customContactName(lightningContact, 'lightning', lightningRecipient);
  const onchainContact = onchainAddress
    ? findMatchingContact(contacts, 'onchain', onchainAddress)
    : null;
  const onchainContactName = customContactName(onchainContact, 'onchain', onchainAddress);
  const meltProofCount: number | null = isMelt
    ? (typeof tx.tx_type.Melt?.proof_count === 'number'
        ? tx.tx_type.Melt.proof_count
        : Array.isArray(tx.tx_type.Melt?.proofs)
          ? tx.tx_type.Melt.proofs.length
          : (loadedDetail?.id === tx.id ? loadedDetail.proof_count : null))
    : null;
  const issueNoteSerial: string | undefined =
    tx.tx_type?.Issue?.serial ??
    tx.tx_type?.Issue?.note?.serial ??
    (loadedDetail?.id === tx.id ? (loadedDetail.note_serial ?? undefined) : undefined);

  const [copied, setCopied] = useState(false);

  const { currentFrame, isAnimated, currentFrameIndex, totalFrames } = useUrEncoder(tokenString, 150, 250);

  const getTxLabel = () => {
    if (tx.momo_direction === 'RWF_TO_SATS') return 'MoMo Top Up';
    if (tx.momo_direction === 'SATS_TO_RWF') return 'MoMo Cash Out';
    if (isRequest) return 'Ecash request';
    if (isMint) return 'Lightning Deposit';
    if (isReceiveEcash) return 'Received Ecash';
    if (isReceiveLightning) return 'Lightning Deposit';
    if (isReceiveOnchain) return 'Bitcoin Deposit';
    if (isIssue) return 'Exported Note';
    if (isDeferredRedeem) return 'Saved Note';
    if (isRedeem) return 'Redeemed Note';
    if (isSend) return 'Sent Ecash';
    if (isSendOnchain) return 'Bitcoin Payment';
    return isMelt ? 'Lightning Payment' : 'Transaction';
  };

  const formatCompactDate = (timestamp: number) => {
    const d = new Date(timestamp * 1000);
    const dateStr = d.toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });
    const timeStr = d.toLocaleTimeString(undefined, {
      hour: 'numeric',
      minute: '2-digit',
    });
    return `${dateStr} · ${timeStr}`;
  };

  const copyToClipboard = async (text: string, label: string = 'Copied!') => {
    try {
      await writeClipboardText(text);
      toast.success(label);
    } catch {
      toast.error('Failed to copy');
    }
  };

  const handleCopyToken = async () => {
    if (!tokenString) return;
    try {
      await writeClipboardText(tokenString);
      setCopied(true);
      toast.success('Token copied!');
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error('Failed to copy');
    }
  };

  const hasActions = Boolean(
    isRequest || (isDeferredReceive && onRetryReceiveEcash) || (isDeferredRedeem && onClaimSavedNote) ||
    (!isRequest && !isDeferredRedeem && status === 'Pending' && (onRecover || (isMint && onRetryMint) || (isIssue && onCheckIssue))) ||
    (isIssue && status === 'Success' && onDownloadNote) ||
    (isSend && status === 'Success' && Boolean(tokenString)) ||
    (status !== 'Pending' && (isSend || isIssue || isRedeem) && onCheckClaimed) ||
    (status === 'Failed' && isReceiveEcash && onRetryReceiveEcash)
  );

  return (
    <BottomSheet
      onClose={onClose}
      aria-label="Transaction details"
      className="bg-surface-container-high/98 backdrop-blur-2xl rounded-t-[2rem] sm:rounded-3xl w-full max-w-md border-t border-x sm:border border-outline-variant/20 shadow-[0_16px_48px_-8px_rgba(0,0,0,0.7)] overflow-hidden flex flex-col relative"
    >
      {({ dragHandleProps, closeButtonProps }) => (
        <>
          <div className="absolute inset-0 texture-overlay opacity-20 pointer-events-none"></div>

          {/* Drag Handle for mobile */}
          <div
            {...dragHandleProps}
            className="w-full flex justify-center pt-3 pb-1 relative z-10 cursor-grab active:cursor-grabbing sm:hidden"
          >
            <div className="w-12 h-1.5 bg-white/25 rounded-full transition-colors"></div>
          </div>

          {/* Top Control Bar (No name/title on top) */}
          <div
            {...dragHandleProps}
            className="flex items-center justify-end px-5 pt-2 pb-1 relative z-10"
          >
            <button
              {...closeButtonProps}
              className="w-8 h-8 flex items-center justify-center rounded-full bg-surface-container/70 text-on-surface-variant hover:text-on-surface hover:bg-surface-bright transition-colors border border-outline-variant/20 cursor-pointer"
            >
              <X size={18} />
            </button>
          </div>

          {/* Scrollable Content */}
          <div className={`px-6 pt-1 flex-1 flex flex-col gap-5 relative z-10 overflow-y-auto ${hasActions ? 'pb-4' : 'pb-6 sm:pb-5'}`}>
            {/* Hero Section: Icon + Amount + Status Label */}
            <div className="flex flex-col items-center text-center">
              {/* Visual Icon Badge */}
              <div className={`w-14 h-14 rounded-full flex items-center justify-center border mb-3 shadow-md ${status === 'Pending'
                  ? 'bg-[#f2a93b]/10 border-[#f2a93b]/25 text-[#f2a93b]'
                  : status === 'Failed' || status === 'FailedMintError'
                    ? 'bg-[#f87171]/10 border-[#f87171]/25 text-[#f87171]'
                    : isInflow
                      ? 'bg-[#0e291d] border-[#1c442f] text-[#34d399]'
                      : isIssue
                        ? 'bg-[#10241b] border-[#1b3829] text-primary'
                        : 'bg-[#10241b] border-[#1b3829] text-on-surface-variant'
                }`}>
                {status === 'Pending' ? (
                  <Clock className="w-7 h-7 stroke-[2.25]" />
                ) : status === 'Failed' || status === 'FailedMintError' ? (
                  <X className="w-7 h-7 stroke-[2.5]" />
                ) : isInflow ? (
                  <ArrowDownLeft className="w-7 h-7 stroke-[2.25]" />
                ) : isIssue ? (
                  <Banknote className="w-7 h-7 stroke-[2]" />
                ) : (
                  <ArrowUpRight className="w-7 h-7 stroke-[2.25]" />
                )}
              </div>

              {/* Hero Amount */}
              <div className="flex items-baseline justify-center">
                <span className="font-display-hero text-3xl sm:text-4xl font-extrabold tracking-tight text-white">
                  {isRequest && status === 'Pending' ? '' : isInflow ? '+' : isIssue ? '' : '-'}₿{tx.amount.toLocaleString()}
                </span>
              </div>
              {fiatEstimate && (
                <span className="mt-1 text-[13px] font-mono font-medium text-on-surface-variant">
                  {fiatEstimate}
                </span>
              )}

              {/* Status Label Pill (right below amount) */}
              <div className="mt-2.5">
                <span className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold tracking-wide border shadow-sm ${status === 'Success'
                    ? 'bg-emerald-950/60 border-emerald-500/30 text-emerald-400'
                    : status === 'Pending'
                      ? 'bg-amber-950/60 border-amber-500/30 text-amber-400'
                      : 'bg-rose-950/60 border-rose-500/30 text-rose-400'
                  }`}>
                  {status === 'Success' && <CheckCircle size={13} className="stroke-[2.5]" />}
                  {status === 'Pending' && <AlertCircle size={13} className="stroke-[2.5]" />}
                  {status === 'Failed' && <XCircle size={13} className="stroke-[2.5]" />}
                  {status === 'FailedMintError' && <AlertCircle size={13} className="stroke-[2.5]" />}
                  <span>{isRequest ? requestStatus === 'paid' ? 'Paid' : requestStatus === 'received' ? 'Claim needed' : 'Awaiting payment' : status === 'FailedMintError' ? 'Mint Error' : status}</span>
                </span>
              </div>

                {/* MoMo Transfer Pending / Recovery Box (Cash Out & Top Up) */ }
            {tx.momo_tx_id && status === 'Pending' && (tx.momo_direction === 'SATS_TO_RWF' || tx.momo_direction === 'RWF_TO_SATS') && (
                <div className="mt-3.5 bg-amber-500/10 border border-amber-500/25 p-4 rounded-2xl flex flex-col gap-2 text-left w-full shadow-sm">
                  <div className="flex items-center gap-2 text-amber-300 font-semibold text-xs uppercase tracking-wider">
                    <AlertCircle size={15} className="text-amber-400 flex-shrink-0" />
                    <span>
                      {tx.momo_direction === 'SATS_TO_RWF'
                        ? 'Mobile Money Payout Pending'
                        : 'Mobile Money Top Up Pending'}
                    </span>
                  </div>
                  <p className="text-xs text-amber-200/90 leading-relaxed font-sans">
                    {tx.momo_recovery_message ||
                      (tx.momo_direction === 'SATS_TO_RWF'
                        ? 'Bitcoin funding was sent, but the Mobile Money RWF payout is not confirmed yet.'
                        : 'This Mobile Money top-up has not completed yet. Open it to check status or claim your Bitcoin.')}
                  </p>
                  <p className="text-[11px] text-amber-200/70 font-mono break-all">
                    MoMo ID: {tx.momo_tx_id}
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      const store = useTransactionStore.getState();
                      if (store.activeTransaction?.id !== tx.momo_tx_id) {
                        store.saveActiveTransaction();
                        store.resumeTransaction(tx.momo_tx_id!);
                      }
                      onClose();
                      navigate(tx.momo_direction === 'SATS_TO_RWF' ? '/cash-out' : '/top-up');
                    }}
                    className="mt-1 w-full py-2.5 bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 rounded-xl font-bold text-xs transition-colors border border-amber-500/30 cursor-pointer"
                  >
                    {tx.momo_direction === 'SATS_TO_RWF'
                      ? 'Open Transfer & Check / Retry Payout'
                      : 'Open Transfer & Check Status'}
                  </button>
                </div>
              )}

              {/* Mint Settlement Error Explanation Box */}
              {status === 'FailedMintError' && (
                <div className="mt-3.5 bg-rose-500/10 border border-rose-500/25 p-4 rounded-2xl flex flex-col gap-1.5 text-left w-full shadow-sm">
                  <div className="flex items-center gap-2 text-rose-300 font-semibold text-xs uppercase tracking-wider">
                    <AlertCircle size={15} className="text-rose-400 flex-shrink-0" />
                    <span>Mint Settlement Issue</span>
                  </div>
                  <p className="text-xs text-rose-200/90 leading-relaxed font-sans">
                    The mint marked your proofs as spent, but the external Lightning invoice was not confirmed as paid. Please contact the mint operator with the Quote ID or Invoice below.
                  </p>
                </div>
              )}

              {/* QR Code for Sent Ecash (right below status label) */}
              {(isSend || isReceiveEcash) && tokenString && (
                <div className="mt-4 flex flex-col items-center">
                  <div
                    onClick={handleCopyToken}
                    className="relative cursor-pointer group/qr active:scale-[0.98] transition-transform"
                    title="Click to copy token"
                  >
                    <div className="bg-white p-3.5 rounded-2xl shadow-xl relative min-w-[196px] min-h-[196px] flex items-center justify-center transition-all group-hover/qr:shadow-[0_0_25px_rgba(255,184,116,0.35)]">
                      <SafeQRCode
                        value={currentFrame || (tokenString && tokenString.length < 1500 ? tokenString : '')}
                        size={170}
                      />
                      {isAnimated && (
                        <div className="absolute bottom-2 right-2 bg-black/70 text-white text-[11px] px-2 py-0.5 rounded-full font-mono backdrop-blur-sm">
                          {currentFrameIndex + 1}/{totalFrames}
                        </div>
                      )}
                      {copied && (
                        <div className="absolute inset-0 bg-black/80 rounded-2xl flex flex-col items-center justify-center text-emerald-400 gap-1.5 backdrop-blur-[2px]">
                          <Check size={28} className="stroke-[2.5]" />
                          <span className="text-xs font-bold font-mono tracking-wide">Copied!</span>
                        </div>
                      )}
                    </div>
                    <div className="absolute inset-0 bg-primary/20 rounded-2xl blur-xl -z-10 animate-pulse group-hover/qr:bg-primary/30"></div>
                  </div>
                  <p className="text-[11px] text-on-surface-variant/60 font-mono mt-2">
                    {copied ? '✓ Token copied to clipboard' : 'Click QR code to copy token'}
                  </p>
                </div>
              )}
            </div>

            {isRequest && <EcashReceiveInvoice mintUrl={tx.mint_url} invoiceId={tx.tx_type.EcashRequest.id} actionsContainer={invoiceActionsContainer} embedded onStatusChange={setRequestStatus} onPaid={() => setRequestStatus('paid')} />}

            {/* Details Card: Payment Type, Date, Mint Name, Fee */}
            <div className="bg-surface-container/60 rounded-2xl border border-outline-variant/20 p-4 flex flex-col gap-3.5 shadow-sm">
              {isRequest && tx.tx_type.EcashRequest.description && <><div className="flex justify-between items-center gap-4"><span className="text-label-caps font-label-caps text-on-surface-variant">DESCRIPTION</span><span className="text-body-md text-on-surface text-right break-words min-w-0">{tx.tx_type.EcashRequest.description}</span></div><div className="border-b border-outline-variant/15" /></>}
              {/* Payment Type */}
              <div className="flex justify-between items-center gap-4">
                <span className="text-label-caps font-label-caps text-on-surface-variant flex-shrink-0">TYPE</span>
                <span className="text-body-md font-medium text-on-surface text-right">{getTxLabel()}</span>
              </div>

              {momoPhone && (
                <>
                  <div className="border-b border-outline-variant/15"></div>
                  <div className="flex justify-between items-center gap-4">
                    <span className="text-label-caps font-label-caps text-on-surface-variant flex-shrink-0">
                      {tx.momo_direction === 'SATS_TO_RWF' ? 'RECIPIENT' : 'MOMO NUMBER'}
                    </span>
                    <div className="text-right min-w-0">
                      {momoContactName ? (
                        <>
                          <span className="text-body-md font-medium text-on-surface block truncate">{momoContactName}</span>
                          <span className="text-xs font-mono text-on-surface-variant block truncate">{momoPhone}</span>
                        </>
                      ) : (
                        <span className="text-body-md font-mono font-medium text-on-surface truncate block">{momoPhone}</span>
                      )}
                    </div>
                  </div>
                </>
              )}

              {lightningRecipient && (
                <>
                  <div className="border-b border-outline-variant/15"></div>
                  <div className="flex justify-between items-center gap-4">
                    <span className="text-label-caps font-label-caps text-on-surface-variant flex-shrink-0">RECIPIENT</span>
                    <div className="text-right min-w-0">
                      {lightningContactName ? (
                        <>
                          <span className="text-body-md font-medium text-on-surface block truncate">{lightningContactName}</span>
                          <span className="text-xs font-mono text-on-surface-variant block truncate">{lightningRecipient}</span>
                        </>
                      ) : (
                        <span className="text-body-md font-mono font-medium text-on-surface truncate block">{lightningRecipient}</span>
                      )}
                    </div>
                  </div>
                </>
              )}

              {!momoPhone && !lightningRecipient && onchainContactName && (
                <>
                  <div className="border-b border-outline-variant/15"></div>
                  <div className="flex justify-between items-center gap-4">
                    <span className="text-label-caps font-label-caps text-on-surface-variant flex-shrink-0">
                      {isSendOnchain ? 'RECIPIENT' : 'CONTACT'}
                    </span>
                    <span className="text-body-md font-medium text-on-surface text-right truncate">{onchainContactName}</span>
                  </div>
                </>
              )}

              <div className="border-b border-outline-variant/15"></div>

              {/* Compact Date and Time */}
              <div className="flex justify-between items-center gap-4">
                <span className="text-label-caps font-label-caps text-on-surface-variant flex-shrink-0">DATE</span>
                <span className="text-body-md font-medium text-on-surface text-right">{formatCompactDate(tx.timestamp)}</span>
              </div>

              <div className="border-b border-outline-variant/15"></div>

              {/* Mint (Mint Name instead of raw URL) */}
              <div className="flex justify-between items-center gap-4">
                <span className="text-label-caps font-label-caps text-on-surface-variant flex-shrink-0">MINT</span>
                <div className="flex items-center gap-2 max-w-[65%] justify-end">
                  {tx.mint_url && (
                    <MintIcon
                      mintUrl={tx.mint_url}
                      className="w-5 h-5 rounded-full bg-primary/15 border border-primary/25"
                      textClassName="text-[10px] text-primary font-bold"
                    />
                  )}
                  <span className="text-body-md font-medium text-on-surface truncate text-right">
                    {tx.mint_url ? <MintName mintUrl={tx.mint_url} /> : 'Local Wallet'}
                  </span>
                </div>
              </div>

              {tx.fee > 0 && (
                <>
                  <div className="border-b border-outline-variant/15"></div>
                  <div className="flex justify-between items-center gap-4">
                    <span className="text-label-caps font-label-caps text-on-surface-variant flex-shrink-0">FEE</span>
                    <span className="text-body-md font-medium text-on-surface text-right">₿{tx.fee.toLocaleString()}</span>
                  </div>
                </>
              )}

              {isMelt && meltProofCount !== null && (
                <>
                  <div className="border-b border-outline-variant/15"></div>
                  <div className="flex justify-between items-center gap-4">
                    <span className="text-label-caps font-label-caps text-on-surface-variant flex-shrink-0">PROOFS MELTED</span>
                    <span className="text-body-md font-medium text-on-surface text-right">{meltProofCount}</span>
                  </div>
                </>
              )}

              {isSendOnchain && tx.tx_type.SendOnchain && (
                <>
                  <div className="border-b border-outline-variant/15"></div>
                  <div className="flex justify-between items-center gap-4">
                    <span className="text-label-caps font-label-caps text-on-surface-variant flex-shrink-0">SPARK NETWORK FEE</span>
                    <span className="text-body-md font-medium text-on-surface text-right">₿{tx.tx_type.SendOnchain.ark_fee.toLocaleString()}</span>
                  </div>
                  <div className="border-b border-outline-variant/15"></div>
                  <div className="flex justify-between items-center gap-4">
                    <span className="text-label-caps font-label-caps text-on-surface-variant flex-shrink-0">LIGHTNING ROUTING FEE</span>
                    <span className="text-body-md font-medium text-on-surface text-right">₿{tx.tx_type.SendOnchain.cashu_fee.toLocaleString()}</span>
                  </div>
                </>
              )}
            </div>

            {/* Transaction Identifiers */}
            <div className="flex flex-col gap-2.5">
              {/* Transaction ID */}
              <div className="flex items-center justify-between p-3.5 rounded-2xl bg-surface-container/60 border border-outline-variant/20 shadow-sm">
                <div className="flex flex-col min-w-0 pr-2">
                  <span className="text-[10px] font-semibold tracking-wider text-on-surface-variant uppercase">{isRequest ? 'Request ID' : 'Transaction ID'}</span>
                  <span className="font-mono text-xs text-on-surface truncate">{isRequest ? tx.tx_type.EcashRequest.id : tx.id}</span>
                </div>
                <IconButton
                  type="button"
                  onClick={() => copyToClipboard(isRequest ? tx.tx_type.EcashRequest.id : tx.id, isRequest ? 'Request ID copied' : 'Transaction ID copied')}
                  className="p-2 rounded-xl bg-surface-container-high/80 hover:bg-surface-bright text-on-surface-variant hover:text-on-surface transition-colors flex-shrink-0 border border-outline-variant/20"
                  aria-label={isRequest ? 'Copy Request ID' : 'Copy Transaction ID'}
                  title={isRequest ? 'Copy Request ID' : 'Copy Transaction ID'}
                >
                  <Copy size={14} aria-hidden="true" />
                </IconButton>
              </div>

              {/* Token (single-line, same box style as txid, right below it) */}
              {(isSend || isReceiveEcash) && tokenString && (
                <div className="flex items-center justify-between p-3.5 rounded-2xl bg-surface-container/60 border border-outline-variant/20 shadow-sm">
                  <div className="flex flex-col min-w-0 pr-2">
                    <span className="text-[10px] font-semibold tracking-wider text-on-surface-variant uppercase">Token</span>
                    <span className="font-mono text-xs text-on-surface truncate">
                      {tokenString.length > 28 ? `${tokenString.slice(0, 14)}...${tokenString.slice(-10)}` : tokenString}
                    </span>
                  </div>
                  <IconButton
                    type="button"
                    onClick={handleCopyToken}
                    className="p-2 rounded-xl bg-surface-container-high/80 hover:bg-surface-bright text-on-surface-variant hover:text-on-surface transition-colors flex-shrink-0 border border-outline-variant/20"
                    aria-label="Copy Token"
                    title="Copy Token"
                  >
                    {copied ? <Check size={14} className="text-emerald-400" aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                  </IconButton>
                </div>
              )}

              {momoPhone && (
                <div className="flex items-center justify-between p-3.5 rounded-2xl bg-surface-container/60 border border-outline-variant/20 shadow-sm">
                  <div className="flex flex-col min-w-0 pr-2">
                    <span className="text-[10px] font-semibold tracking-wider text-on-surface-variant uppercase">
                      {tx.momo_direction === 'SATS_TO_RWF' ? 'Recipient Phone' : 'Mobile Money Phone'}
                    </span>
                    <span className="font-mono text-xs text-on-surface truncate">
                      {momoContactName ? `${momoContactName} · ${momoPhone}` : momoPhone}
                    </span>
                  </div>
                  <IconButton
                    type="button"
                    onClick={() => copyToClipboard(momoPhone, 'Phone number copied')}
                    className="p-2 rounded-xl bg-surface-container-high/80 hover:bg-surface-bright text-on-surface-variant hover:text-on-surface transition-colors flex-shrink-0 border border-outline-variant/20"
                    aria-label="Copy Phone Number"
                    title="Copy Phone Number"
                  >
                    <Copy size={14} aria-hidden="true" />
                  </IconButton>
                </div>
              )}

              {lightningRecipient && (
                <div className="flex items-center justify-between p-3.5 rounded-2xl bg-surface-container/60 border border-outline-variant/20 shadow-sm">
                  <div className="flex flex-col min-w-0 pr-2">
                    <span className="text-[10px] font-semibold tracking-wider text-on-surface-variant uppercase">
                      {lightningRecipient.includes('@') ? 'Lightning Address' : 'LNURL'}
                    </span>
                    <span className="font-mono text-xs text-on-surface truncate">
                      {lightningContactName ? `${lightningContactName} · ${lightningRecipient}` : lightningRecipient}
                    </span>
                  </div>
                  <IconButton
                    type="button"
                    onClick={() => copyToClipboard(lightningRecipient, 'Lightning address copied')}
                    className="p-2 rounded-xl bg-surface-container-high/80 hover:bg-surface-bright text-on-surface-variant hover:text-on-surface transition-colors flex-shrink-0 border border-outline-variant/20"
                    aria-label="Copy Lightning Address"
                    title="Copy Lightning Address"
                  >
                    <Copy size={14} aria-hidden="true" />
                  </IconButton>
                </div>
              )}

              {lightningInvoice && (
                <div className="flex items-center justify-between p-3.5 rounded-2xl bg-surface-container/60 border border-outline-variant/20 shadow-sm">
                  <div className="flex flex-col min-w-0 pr-2">
                    <span className="text-[10px] font-semibold tracking-wider text-on-surface-variant uppercase">
                      Lightning Invoice
                    </span>
                    <span className="font-mono text-xs text-on-surface truncate">
                      {lightningInvoice.length > 32
                        ? `${lightningInvoice.slice(0, 18)}...${lightningInvoice.slice(-10)}`
                        : lightningInvoice}
                    </span>
                  </div>
                  <IconButton
                    type="button"
                    onClick={() => copyToClipboard(lightningInvoice, 'Invoice copied')}
                    className="p-2 rounded-xl bg-surface-container-high/80 hover:bg-surface-bright text-on-surface-variant hover:text-on-surface transition-colors flex-shrink-0 border border-outline-variant/20"
                    aria-label="Copy Lightning Invoice"
                    title="Copy Lightning Invoice"
                  >
                    <Copy size={14} aria-hidden="true" />
                  </IconButton>
                </div>
              )}

              {quoteId && quoteId !== lightningInvoice && (
                <div className="flex items-center justify-between p-3.5 rounded-2xl bg-surface-container/60 border border-outline-variant/20 shadow-sm">
                  <div className="flex flex-col min-w-0 pr-2">
                    <span className="text-[10px] font-semibold tracking-wider text-on-surface-variant uppercase">
                      {quoteId.startsWith('lnbc') || quoteId.startsWith('lntb') ? 'Invoice' : 'Quote ID'}
                    </span>
                    <span className="font-mono text-xs text-on-surface truncate">{quoteId}</span>
                  </div>
                  <IconButton
                    type="button"
                    onClick={() => copyToClipboard(quoteId, quoteId.startsWith('lnbc') || quoteId.startsWith('lntb') ? 'Invoice copied' : 'Quote ID copied')}
                    className="p-2 rounded-xl bg-surface-container-high/80 hover:bg-surface-bright text-on-surface-variant hover:text-on-surface transition-colors flex-shrink-0 border border-outline-variant/20"
                    aria-label={quoteId.startsWith('lnbc') || quoteId.startsWith('lntb') ? 'Copy Invoice' : 'Copy Quote ID'}
                    title="Copy"
                  >
                    <Copy size={14} aria-hidden="true" />
                  </IconButton>
                </div>
              )}

              {onchainTxid && (
                <div className="flex items-center justify-between p-3.5 rounded-2xl bg-surface-container/60 border border-outline-variant/20 shadow-sm">
                  <div className="flex flex-col min-w-0 pr-2">
                    <span className="text-[10px] font-semibold tracking-wider text-on-surface-variant uppercase">Bitcoin TxID</span>
                    <span className="font-mono text-xs text-on-surface truncate">{onchainTxid}</span>
                  </div>
                  <div className="flex items-center gap-1.5 flex-shrink-0">
                    <button
                      onClick={() => openMempoolTx(onchainTxid)}
                      className="p-2 rounded-xl bg-surface-container-high/80 hover:bg-surface-bright text-primary transition-colors flex-shrink-0 cursor-pointer border border-outline-variant/20"
                      title="View on Mempool.space"
                    >
                      <ExternalLink size={14} />
                    </button>
                    <IconButton
                      type="button"
                      onClick={() => copyToClipboard(onchainTxid, 'TxID copied')}
                      className="p-2 rounded-xl bg-surface-container-high/80 hover:bg-surface-bright text-on-surface-variant hover:text-on-surface transition-colors flex-shrink-0 border border-outline-variant/20"
                      aria-label="Copy TxID"
                      title="Copy TxID"
                    >
                      <Copy size={14} aria-hidden="true" />
                    </IconButton>
                  </div>
                </div>
              )}

              {onchainAddress && (
                <div className="flex items-center justify-between p-3.5 rounded-2xl bg-surface-container/60 border border-outline-variant/20 shadow-sm">
                  <div className="flex flex-col min-w-0 pr-2">
                    <span className="text-[10px] font-semibold tracking-wider text-on-surface-variant uppercase">
                      {isSendOnchain ? 'Recipient Address' : 'Bitcoin Deposit Address'}
                    </span>
                    <span className="font-mono text-xs text-on-surface truncate">{onchainAddress}</span>
                  </div>
                  <div className="flex items-center gap-1.5 flex-shrink-0">
                    <button
                      onClick={() => openMempoolAddress(onchainAddress)}
                      className="p-2 rounded-xl bg-surface-container-high/80 hover:bg-surface-bright text-primary transition-colors flex-shrink-0 cursor-pointer border border-outline-variant/20"
                      title="View on Mempool.space"
                    >
                      <ExternalLink size={14} />
                    </button>
                    <IconButton
                      type="button"
                      onClick={() => copyToClipboard(onchainAddress, 'Address copied')}
                      className="p-2 rounded-xl bg-surface-container-high/80 hover:bg-surface-bright text-on-surface-variant hover:text-on-surface transition-colors flex-shrink-0 border border-outline-variant/20"
                      aria-label="Copy Address"
                      title="Copy Address"
                    >
                      <Copy size={14} aria-hidden="true" />
                    </IconButton>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Action Buttons Sticky Footer (Always visible at the bottom) */}
          {hasActions && (
            <div ref={isRequest ? setInvoiceActionsContainer : undefined} className="px-6 pt-3 pb-6 sm:pb-5 bg-surface-container-high/95 backdrop-blur-xl relative z-20 flex flex-col gap-2">
              {isIssue && status === 'Success' && onDownloadNote && (
                <>
                  <button
                    onClick={() => onDownloadNote(tx.id, tx.amount, issueNoteSerial)}
                    className="w-full py-3 bg-surface-container-highest hover:bg-surface-bright text-primary rounded-xl font-bold text-body-md transition-colors border border-outline-variant/30 flex items-center justify-center gap-2 cursor-pointer shadow-sm active:scale-[0.99]"
                  >
                    <Download className="w-4 h-4" />
                    Download SVG / PDF
                  </button>
                  <button
                    type="button"
                    disabled={reclaimingNote}
                    onClick={async () => {
                      setReclaimingNote(true);
                      try {
                        const sats = await invoke<number>('reclaim_issued_note', { txId: tx.id });
                        toast.success(`Reclaimed ₿${sats.toLocaleString()} back to wallet`);
                        await useWalletStore.getState().refreshWallet();
                        onClose();
                      } catch (err: unknown) {
                        toast.error(err instanceof Error ? err.message : String(err));
                      } finally {
                        setReclaimingNote(false);
                      }
                    }}
                    className="w-full py-3 bg-surface-container-highest hover:bg-surface-bright text-on-surface rounded-xl font-bold text-body-md transition-colors border border-outline-variant/20 flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
                  >
                    <ArrowDownLeft className="w-4 h-4 text-primary" />
                    {reclaimingNote ? 'Reclaiming…' : 'Reclaim Note to Wallet'}
                  </button>
                </>
              )}

              {isMint && status === 'Pending' && onRetryMint && (
                <button
                  onClick={() => onRetryMint(tx.id)}
                  className="w-full py-3 bg-teal-500/20 hover:bg-teal-500/30 text-teal-300 rounded-xl font-bold text-body-md transition-colors border border-teal-500/30 flex items-center justify-center gap-2 cursor-pointer shadow-sm active:scale-[0.99]"
                >
                  <Clock className="w-4 h-4" />
                  Retry Mint
                </button>
              )}

              {isIssue && status === 'Pending' && onCheckIssue && (
                <button
                  onClick={() => onCheckIssue(tx.id)}
                  className="w-full py-3 bg-primary/20 hover:bg-primary/30 text-primary rounded-xl font-bold text-body-md transition-colors border border-primary/30 flex items-center justify-center gap-2 cursor-pointer shadow-sm active:scale-[0.99]"
                >
                  <CheckCircle className="w-4 h-4" />
                  Check Status & Resume
                </button>
              )}

              {!isRequest && !isDeferredReceive && !isDeferredRedeem && status === 'Pending' && onRecover && !isMint && !isIssue && (
                <button
                  onClick={onRecover}
                  className="w-full py-3 bg-primary/20 hover:bg-primary/30 text-primary rounded-xl font-bold text-body-md transition-colors border border-primary/30 flex items-center justify-center gap-2 cursor-pointer shadow-sm active:scale-[0.99]"
                >
                  <CheckCircle className="w-4 h-4" />
                  {isReceiveEcash
                    ? 'Check Status & Claim'
                    : isReceiveLightning
                      ? 'Check Status'
                      : isReceiveOnchain
                        ? 'Check Status'
                        : isSendOnchain
                          ? 'Check Status'
                          : isRedeem
                            ? 'Check Status & Recover'
                            : isMelt
                              ? 'Check Status & Refund'
                              : 'Check Status & Recover'}
                </button>
              )}

              {isDeferredReceive && onRetryReceiveEcash && <button
                type="button"
                disabled={claimingSaved}
                onClick={async () => { setClaimingSaved(true); try { await onRetryReceiveEcash(); } finally { setClaimingSaved(false); } }}
                className="w-full min-h-11 rounded-2xl bg-primary text-on-primary font-bold cursor-pointer disabled:opacity-40"
              >{claimingSaved ? 'Claiming…' : 'Claim now'}</button>}

              {isDeferredRedeem && onClaimSavedNote && (
                <button
                  type="button"
                  disabled={claimingSaved}
                  onClick={async () => { setClaimingSaved(true); try { await onClaimSavedNote(); } finally { setClaimingSaved(false); } }}
                  className="w-full min-h-11 rounded-2xl bg-primary text-on-primary font-bold cursor-pointer disabled:opacity-40"
                >
                  {claimingSaved ? 'Claiming Note…' : 'Claim Note'}
                </button>
              )}

              {isSend && status === 'Success' && tokenString && (
                <button
                  type="button"
                  disabled={reclaimingNote}
                  onClick={async () => {
                    setReclaimingNote(true);
                    try {
                      let nostrKey = getGlobalNostrPrivateKey();
                      if (!nostrKey) {
                        nostrKey = await invoke<string | null>('get_custom_nostr_key').catch(() => null);
                      }
                      const sats = await invoke<number>('receive_ecash', {
                        tokenString,
                        nostrKey: nostrKey || undefined,
                      });
                      toast.success(`Reclaimed ₿${sats.toLocaleString()} back to wallet`);
                      await useWalletStore.getState().refreshWallet();
                      onClose();
                    } catch (err: unknown) {
                      toast.error(err instanceof Error ? err.message : String(err));
                    } finally {
                      setReclaimingNote(false);
                    }
                  }}
                  className="w-full py-3 bg-surface-container-highest hover:bg-surface-bright text-on-surface rounded-xl font-bold text-body-md transition-colors border border-outline-variant/20 flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
                >
                  <ArrowDownLeft className="w-4 h-4 text-primary" />
                  {reclaimingNote ? 'Reclaiming…' : 'Reclaim to Wallet'}
                </button>
              )}

              {((status !== 'Pending' && (isSend || isIssue || isRedeem)) || isDeferredReceive || isDeferredRedeem) && onCheckClaimed && (
                <button
                  onClick={onCheckClaimed}
                  disabled={claimingSaved}
                  className="w-full py-3 bg-surface-container-highest hover:bg-surface-bright text-on-surface rounded-xl font-bold text-body-md transition-colors border border-outline-variant/20 flex items-center justify-center gap-2 cursor-pointer shadow-sm active:scale-[0.99]"
                >
                  <CheckCircle className="w-4 h-4 text-emerald-400" />
                  {isRedeem ? 'Check Note Spend Status' : isIssue ? 'Check if Note Claimed' : 'Check if Claimed'}
                </button>
              )}

              {status === 'Failed' && isReceiveEcash && onRetryReceiveEcash && (
                <button
                  onClick={onRetryReceiveEcash}
                  className="w-full py-3 bg-primary/20 hover:bg-primary/30 text-primary rounded-xl font-bold text-body-md transition-colors border border-primary/30 flex items-center justify-center gap-2 cursor-pointer shadow-sm active:scale-[0.99]"
                >
                  <ArrowDownLeft className="w-4 h-4 stroke-[2.25]" />
                  Retry Claim
                </button>
              )}
            </div>
          )}
        </>
      )}
    </BottomSheet>
  );
};
