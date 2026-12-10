import React from 'react';
import { Banknote, ArrowDownLeft, ArrowUpRight, Clock, X } from 'lucide-react';
import type { WalletTransactionSummary } from '../../types/wallet';
import { useCurrencyStore } from '../../store/currencyStore';
import { formatCompactFiatEstimate } from '../../services/currencyService';

export interface Transaction extends WalletTransactionSummary {
  tx_type: any;
  amount: number;
  fee: number;
  mint_url: string;
  momo_direction?: string;
  momo_tx_id?: string;
  momo_phone_number?: string;
  momo_recovery_message?: string;
}

interface TransactionCardProps {
  tx: Transaction;
  onClick?: () => void;
  onSelect?: (tx: Transaction) => void;
  compact?: boolean;
  nowMs?: number;
}

const formatTimeAgo = (timestamp: number, nowMs: number) => {
  const dateMs = timestamp * 1000;
  const diffMs = nowMs - dateMs;
  const diffMins = Math.floor(diffMs / 60000);
  const diffHours = Math.floor(diffMs / 3600000);
  const diffDays = Math.floor(diffMs / 86400000);

  if (diffMins < 1) return 'Just now';
  if (diffMins < 60) return `${diffMins}m ago`;
  if (diffHours < 24) return `${diffHours}h ago`;
  if (diffDays === 1) return '1d ago';
  if (diffDays < 7) return `${diffDays}d ago`;
  return new Date(dateMs).toLocaleDateString([], { month: 'short', day: 'numeric' });
};

export const TransactionCard = React.memo(({ tx, onClick, onSelect, compact = false, nowMs }: TransactionCardProps) => {
  const preferredCurrency = useCurrencyStore((s) => s.preferredCurrency);
  const rates = useCurrencyStore((s) => s.rates);
  const fiatEstimate = formatCompactFiatEstimate(tx.amount, preferredCurrency, rates);

  const isRequest = 'EcashRequest' in tx.tx_type;
  const isMint = 'Mint' in tx.tx_type;
  const isIssue = 'Issue' in tx.tx_type;
  const isMelt = 'Melt' in tx.tx_type;
  const isRedeem = 'Redeem' in tx.tx_type;
  const isDeferredRedeem = isRedeem && tx.status === 'Pending' && Boolean(tx.tx_type.Redeem?.claim_deferred);
  const partialClaimedSats =
    isRedeem && tx.status === 'Pending' && !isDeferredRedeem
      ? Number(tx.tx_type.Redeem?.claimed_amount_sats ?? 0)
      : 0;
  const isSend = 'Send' in tx.tx_type;
  const isReceiveEcash = 'ReceiveEcash' in tx.tx_type;
  const isReceiveLightning = 'ReceiveLightning' in tx.tx_type;
  const isSendOnchain = 'SendOnchain' in tx.tx_type;
  const isReceiveOnchain = 'ReceiveOnchain' in tx.tx_type;
  const isReceive = isRequest || isReceiveEcash || isReceiveLightning || isReceiveOnchain;

  const isInflow = isMint || isRedeem || isReceive || tx.momo_direction === 'RWF_TO_SATS';
  const interactive = Boolean(onSelect || onClick);
  const handleActivate = interactive ? () => (onSelect ? onSelect(tx) : onClick?.()) : undefined;

  const getTxTitle = () => {
    if (tx.momo_direction === 'RWF_TO_SATS') return 'MoMo Top Up';
    if (tx.momo_direction === 'SATS_TO_RWF') return 'MoMo Cash Out';
    if (isRequest) return 'Requested Ecash';
    if (isMint) return 'Received Lightning';
    if (isReceiveEcash) return 'Received Ecash';
    if (isReceiveLightning) return 'Received Lightning';
    if (isReceiveOnchain) return 'Received Bitcoin';
    if (isIssue) return 'Exported Note';
    if (isDeferredRedeem) return 'Saved Note';
    if (isRedeem) return 'Redeemed Note';
    if (isSend) return 'Sent Ecash';
    if (isMelt) return 'Sent Lightning';
    if (isSendOnchain) return 'Sent Bitcoin';
    return 'Transaction';
  };

  const getIconInfo = () => {
    if (tx.status === 'Pending') {
      return {
        bg: 'bg-[#f2a93b]/10 border-[#f2a93b]/20 text-[#f2a93b]',
        icon: <Clock className="w-4 h-4 stroke-[2.25]" />
      };
    }
    if (tx.status === 'Failed' || tx.status === 'FailedMintError') {
      return {
        bg: 'bg-[#f87171]/10 border-[#f87171]/20 text-[#f87171]',
        icon: <X className="w-4 h-4 stroke-[2.5]" />
      };
    }
    if (isInflow) {
      return {
        bg: 'bg-[#0e291d] border-[#1c442f] text-[#34d399]',
        icon: <ArrowDownLeft className="w-4 h-4 stroke-[2.5]" />
      };
    }
    if (isIssue) {
      return {
        bg: 'bg-[#10241b] border-[#1b3829] text-[#627d70]',
        icon: <Banknote className="w-4 h-4 stroke-[2]" />
      };
    }
    return {
      bg: 'bg-[#10241b] border-[#1b3829] text-[#627d70]',
      icon: <ArrowUpRight className="w-4 h-4 stroke-[2.25]" />
    };
  };

  const iconInfo = getIconInfo();

  const getAmountColor = () => {
    if (tx.status === 'Failed' || tx.status === 'FailedMintError') {
      return 'text-on-surface-variant/70 line-through decoration-rose-400/50';
    }
    if (tx.status === 'Pending') {
      return 'text-amber-400';
    }
    if (isInflow) {
      return 'text-[#34d399]';
    }
    return 'text-white';
  };

  const showInflowGlow = isInflow && tx.status === 'Success';

  return (
    <div
      onClick={handleActivate}
      role={interactive ? 'button' : undefined}
      tabIndex={interactive ? 0 : undefined}
      onKeyDown={event => {if (handleActivate && (event.key === 'Enter' || event.key === ' ')) {event.preventDefault();handleActivate();}}}
      className={`tx-card-surface ${showInflowGlow ? 'tx-card-surface-inflow border-primary/20' : 'border-outline-variant'} rounded-2xl ${compact ? 'p-3.5 sm:p-4' : 'p-4 sm:p-5'} border group hover:border-outline-variant/60 hover:bg-surface-container-high/40 active:scale-[0.99] transition-[border-color,background-color,transform] duration-150 cursor-pointer relative overflow-hidden`}
    >
      <div className="relative z-10 flex justify-between items-center gap-3">
        <div className={`flex items-center ${compact ? 'gap-3' : 'gap-3.5'} min-w-0`}>
          <div className={`${compact ? 'w-9 h-9' : 'w-10 h-10'} rounded-full flex items-center justify-center border shadow-sm flex-shrink-0 transition-transform group-hover:scale-105 ${iconInfo.bg}`}>
            {iconInfo.icon}
          </div>
          <div className="min-w-0">
            <h3 className={`font-display-hero ${compact ? 'text-[13px] sm:text-[14px]' : 'text-body-md'} font-semibold text-on-surface truncate group-hover:text-primary transition-colors`}>
              {getTxTitle()}
            </h3>
            <div className={`flex items-center gap-1.5 mt-0.5 ${compact ? 'text-[11px]' : 'text-[12px]'} font-sans text-on-surface-variant`}>
              {tx.status === 'Pending' && (
                <span className="text-amber-400 font-medium">
                  {isRequest
                    ? tx.tx_type.EcashRequest.status === 'received'
                      ? 'Claim needed'
                      : 'Awaiting payment'
                    : isDeferredRedeem
                      ? 'Claim needed'
                      : partialClaimedSats > 0
                        ? `Partial (₿${partialClaimedSats.toLocaleString()} claimed)`
                        : 'Pending'} ·
                </span>
              )}
              {tx.status === 'Failed' && (
                <span className="text-rose-400 font-medium">Failed ·</span>
              )}
              {tx.status === 'FailedMintError' && (
                <span className="text-rose-400 font-medium">Mint Error ·</span>
              )}
              <span>{formatTimeAgo(tx.timestamp, nowMs ?? Date.now())}</span>
            </div>
          </div>
        </div>
        <div className="text-right flex-shrink-0">
          <span className={`font-mono ${compact ? 'text-[13px] sm:text-[14px]' : 'text-body-md'} block font-bold ${getAmountColor()}`}>
            {isRequest && tx.status === 'Pending' ? '' : isInflow ? '+' : isIssue ? '' : '-'}₿{tx.amount.toLocaleString()}
          </span>
          {fiatEstimate && (
            <span className="text-[10px] font-mono text-on-surface-variant/60 block mt-0.5">
              {fiatEstimate}
            </span>
          )}
        </div>
      </div>
    </div>
  );
});
TransactionCard.displayName = 'TransactionCard';
