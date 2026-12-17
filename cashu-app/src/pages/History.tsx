import { useCallback, useEffect, useMemo, useState } from 'react';
import { SlidersHorizontal, X, Search } from 'lucide-react';
import { Transaction } from '../components/history/TransactionCard';
import { VirtualizedTransactionList } from '../components/history/VirtualizedTransactionList';
import { HistoryFilterSheet } from '../components/history/HistoryFilterSheet';
import { TransactionCardSkeleton } from '../components/shared/Skeleton';
import { PageHeader } from '../components/shared/PageHeader';
import { IconButton } from '../components/shared/IconButton';
import { RestoreQuoteModal } from '../components/settings/RestoreQuoteModal';
import { useHistory } from '../hooks/useHistory';
import { useCurrencyStore } from '../store/currencyStore';
import { TransactionDetailsModal } from '../components/history/TransactionDetailsModal';
import {
  DEFAULT_HISTORY_FILTERS,
  countActiveHistoryFilters,
  filterHistoryTransactions,
  type HistoryFilterState,
} from '../services/historyFilters';

import { useNavigate } from 'react-router-dom';

const DIRECTION_LABELS: Record<Exclude<HistoryFilterState['direction'], 'all'>, string> = {
  in: 'Received',
  out: 'Sent',
};

const CATEGORY_LABELS: Record<Exclude<HistoryFilterState['category'], 'all'>, string> = {
  ecash: 'Ecash',
  lightning: 'Lightning',
  bitcoin: 'Bitcoin',
  momo: 'MoMo',
  notes: 'Notes',
};

const STATUS_LABELS: Record<Exclude<HistoryFilterState['status'], 'all'>, string> = {
  Success: 'Completed',
  Pending: 'Pending',
  Failed: 'Failed',
};

const TIMEFRAME_LABELS: Record<Exclude<HistoryFilterState['timeframe'], 'all'>, string> = {
  '24h': 'Last 24h',
  '7d': 'Last 7 days',
  '30d': 'Last 30 days',
};

export default function History() {
  const navigate = useNavigate();
  const preferredCurrency = useCurrencyStore((s) => s.preferredCurrency);
  const rates = useCurrencyStore((s) => s.rates);
  const fetchRates = useCurrencyStore((s) => s.fetchRates);

  useEffect(() => {
    if (preferredCurrency !== 'BTC' && !rates[preferredCurrency]) {
      void fetchRates();
    }
  }, [preferredCurrency, rates, fetchRates]);

  const [selectedTx, setSelectedTx] = useState<Transaction | null>(null);
  const [filters, setFilters] = useState<HistoryFilterState>(DEFAULT_HISTORY_FILTERS);
  const [showFilters, setShowFilters] = useState(false);
  const [showRestoreQuote, setShowRestoreQuote] = useState(false);

  const {
    transactions,
    loading,
    handleRetryMint,
    handleRecoverPendingTransaction,
    handleCheckIssue,
    handleDownloadNote,
    handleCheckTokenSpendStatus,
    handleRetryReceiveEcash,
    handleClaimSavedNote
  } = useHistory();

  const handleCardClick = useCallback((tx: Transaction) => {
    setSelectedTx(tx);
  }, []);

  const resetFilters = useCallback(() => {
    setFilters(DEFAULT_HISTORY_FILTERS);
  }, []);

  const activeFilterCount = countActiveHistoryFilters(filters);
  const filteredTransactions = useMemo(
    () => filterHistoryTransactions(transactions, filters),
    [transactions, filters],
  );

  const activeChips: Array<{ key: string; label: string; clear: () => void }> = [];
  if (filters.direction !== 'all') {
    activeChips.push({
      key: 'direction',
      label: DIRECTION_LABELS[filters.direction],
      clear: () => setFilters((prev) => ({ ...prev, direction: 'all' })),
    });
  }
  if (filters.category !== 'all') {
    activeChips.push({
      key: 'category',
      label: CATEGORY_LABELS[filters.category],
      clear: () => setFilters((prev) => ({ ...prev, category: 'all' })),
    });
  }
  if (filters.status !== 'all') {
    activeChips.push({
      key: 'status',
      label: STATUS_LABELS[filters.status],
      clear: () => setFilters((prev) => ({ ...prev, status: 'all' })),
    });
  }
  if (filters.timeframe !== 'all') {
    activeChips.push({
      key: 'timeframe',
      label: TIMEFRAME_LABELS[filters.timeframe],
      clear: () => setFilters((prev) => ({ ...prev, timeframe: 'all' })),
    });
  }

  return (
    <main className="flex-1 w-full max-w-[1200px] mx-auto px-container-padding md:px-10 py-6">
      <PageHeader
        title="History"
        subtitle={
          activeFilterCount > 0
            ? `Showing ${filteredTransactions.length.toLocaleString()} of ${transactions.length.toLocaleString()} transactions`
            : 'Recent and pending activity'
        }
        hideBack
        rightAction={
          <div className="flex items-center gap-2">
            <IconButton
              type="button"
              onClick={() => setShowRestoreQuote(true)}
              aria-label="Restore transaction from Quote ID"
              title="Restore by Quote ID"
              className="w-9 h-9 sm:w-10 sm:h-10 rounded-full flex items-center justify-center transition-all active:scale-95 border bg-[#0c1b14] hover:bg-[#12261d] text-[#8b9e94] hover:text-[#f7f4eb] border-[#1e3c2e] shadow-sm"
            >
              <Search className="w-4 h-4 sm:w-5 sm:h-5" aria-hidden="true" />
            </IconButton>
            <button
              type="button"
              onClick={() => setShowFilters(true)}
              aria-label={activeFilterCount > 0 ? `Filter history (${activeFilterCount} active)` : 'Filter history'}
              className={`relative w-9 h-9 sm:w-10 sm:h-10 rounded-full flex items-center justify-center transition-all active:scale-95 border cursor-pointer ${
                activeFilterCount > 0
                  ? 'bg-selection-container text-primary border-selection-outline shadow-sm'
                  : 'bg-[#0c1b14] hover:bg-[#12261d] text-[#8b9e94] hover:text-[#f7f4eb] border-[#1e3c2e] shadow-sm'
              }`}
            >
              <SlidersHorizontal className="w-4 h-4 sm:w-5 sm:h-5" />
              {activeFilterCount > 0 && (
                <span className="absolute -top-1 -right-1 min-w-[17px] h-[17px] px-1 rounded-full bg-primary text-on-primary text-[10px] font-bold flex items-center justify-center leading-none shadow-sm">
                  {activeFilterCount}
                </span>
              )}
            </button>
          </div>
        }
      >
        {activeChips.length > 0 && (
          <div className="flex items-center gap-2 flex-wrap">
            {activeChips.map((chip) => (
              <button
                key={chip.key}
                type="button"
                onClick={chip.clear}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold bg-selection-container border border-selection-outline text-primary hover:opacity-85 transition-opacity cursor-pointer"
              >
                <span>{chip.label}</span>
                <X size={12} aria-hidden="true" />
              </button>
            ))}
            <button
              type="button"
              onClick={resetFilters}
              className="text-[11px] font-semibold text-on-surface-muted hover:text-on-surface px-1.5 py-1 cursor-pointer transition-colors"
            >
              Clear all
            </button>
          </div>
        )}
      </PageHeader>

      {loading ? (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {Array.from({ length: 6 }).map((_, i) => (
            <TransactionCardSkeleton key={i} />
          ))}
        </div>
      ) : transactions.length === 0 ? (
        <div className="text-center py-10 text-on-surface-variant bg-surface-container-high rounded-xl border border-outline-variant/10">
          No transactions yet.
        </div>
      ) : filteredTransactions.length === 0 ? (
        <div className="text-center py-10 px-4 text-on-surface-variant bg-surface-container-high rounded-2xl border border-outline-variant/15 flex flex-col items-center gap-3">
          <p className="text-sm font-medium text-on-surface-muted">
            No transactions match your current filters.
          </p>
          <button
            type="button"
            onClick={resetFilters}
            className="px-4 py-2 rounded-xl bg-selection-container border border-selection-outline text-primary text-xs font-semibold hover:opacity-90 transition-opacity cursor-pointer"
          >
            Clear filters
          </button>
        </div>
      ) : (
        <VirtualizedTransactionList transactions={filteredTransactions} onSelect={handleCardClick} />
      )}

      {showFilters && (
        <HistoryFilterSheet
          filters={filters}
          matchCount={filteredTransactions.length}
          onChange={setFilters}
          onReset={resetFilters}
          onClose={() => setShowFilters(false)}
        />
      )}

      <RestoreQuoteModal
        isOpen={showRestoreQuote}
        onClose={() => setShowRestoreQuote(false)}
      />

      {(() => {
        const activeSelectedTx = selectedTx
          ? transactions.find((tx) => tx.id === selectedTx.id) ?? null
          : null;
        if (!activeSelectedTx) return null;
        return (
          <TransactionDetailsModal
            tx={activeSelectedTx}
            onClose={() => setSelectedTx(null)}
            onRecover={() => handleRecoverPendingTransaction(activeSelectedTx.id)}
            onCheckClaimed={() => handleCheckTokenSpendStatus(activeSelectedTx.id)}
            onRetryReceiveEcash={
              'ReceiveEcash' in activeSelectedTx.tx_type
                ? () => handleRetryReceiveEcash(activeSelectedTx.id, activeSelectedTx.tx_type.ReceiveEcash?.token_string)
                : undefined
            }
            onClaimSavedNote={
              'Redeem' in activeSelectedTx.tx_type && activeSelectedTx.tx_type.Redeem?.claim_deferred
                ? () => handleClaimSavedNote(activeSelectedTx.id)
                : undefined
            }
            onRetryMint={handleRetryMint}
            onCheckIssue={(txId) => handleCheckIssue(txId, navigate)}
            onDownloadNote={handleDownloadNote}
          />
        );
      })()}
    </main>
  );
}
