import type { Transaction } from '../components/history/TransactionCard';

export type HistoryDirectionFilter = 'all' | 'in' | 'out';
export type HistoryCategoryFilter = 'all' | 'ecash' | 'lightning' | 'bitcoin' | 'momo' | 'notes';
export type HistoryStatusFilter = 'all' | 'Success' | 'Pending' | 'Failed';
export type HistoryTimeframeFilter = 'all' | '24h' | '7d' | '30d';

export interface HistoryFilterState {
  direction: HistoryDirectionFilter;
  category: HistoryCategoryFilter;
  status: HistoryStatusFilter;
  timeframe: HistoryTimeframeFilter;
}

export const DEFAULT_HISTORY_FILTERS: HistoryFilterState = {
  direction: 'all',
  category: 'all',
  status: 'all',
  timeframe: 'all',
};

export function countActiveHistoryFilters(filters: HistoryFilterState): number {
  let count = 0;
  if (filters.direction !== 'all') count++;
  if (filters.category !== 'all') count++;
  if (filters.status !== 'all') count++;
  if (filters.timeframe !== 'all') count++;
  return count;
}

function isInflowTx(tx: Transaction): boolean {
  if (tx.momo_direction === 'RWF_TO_SATS') return true;
  if (tx.momo_direction === 'SATS_TO_RWF') return false;
  return (
    'Mint' in tx.tx_type ||
    'Redeem' in tx.tx_type ||
    'EcashRequest' in tx.tx_type ||
    'ReceiveEcash' in tx.tx_type ||
    'ReceiveLightning' in tx.tx_type ||
    'ReceiveOnchain' in tx.tx_type
  );
}

function matchesCategory(tx: Transaction, category: HistoryCategoryFilter): boolean {
  if (category === 'all') return true;
  const isMomo = tx.momo_direction === 'RWF_TO_SATS' || tx.momo_direction === 'SATS_TO_RWF';
  if (category === 'momo') return isMomo;
  if (category === 'ecash') {
    return 'Send' in tx.tx_type || 'ReceiveEcash' in tx.tx_type || 'EcashRequest' in tx.tx_type;
  }
  if (category === 'lightning') {
    return !isMomo && ('Mint' in tx.tx_type || 'Melt' in tx.tx_type || 'ReceiveLightning' in tx.tx_type);
  }
  if (category === 'bitcoin') {
    return 'SendOnchain' in tx.tx_type || 'ReceiveOnchain' in tx.tx_type;
  }
  if (category === 'notes') {
    return 'Issue' in tx.tx_type || 'Redeem' in tx.tx_type;
  }
  return true;
}

function matchesStatus(tx: Transaction, status: HistoryStatusFilter): boolean {
  if (status === 'all') return true;
  if (status === 'Failed') {
    return tx.status === 'Failed' || tx.status === 'FailedMintError';
  }
  return tx.status === status;
}

function timeframeCutoffSec(timeframe: HistoryTimeframeFilter, nowSec: number): number | null {
  if (timeframe === '24h') return nowSec - 86_400;
  if (timeframe === '7d') return nowSec - 7 * 86_400;
  if (timeframe === '30d') return nowSec - 30 * 86_400;
  return null;
}

/** Single-pass O(N) filter for thousands of transactions without intermediate allocations. */
export function filterHistoryTransactions(
  transactions: readonly Transaction[],
  filters: HistoryFilterState,
  nowSec = Math.floor(Date.now() / 1000),
): Transaction[] {
  if (countActiveHistoryFilters(filters) === 0) {
    return transactions as Transaction[];
  }
  const cutoff = timeframeCutoffSec(filters.timeframe, nowSec);
  const result: Transaction[] = [];
  for (let i = 0; i < transactions.length; i++) {
    const tx = transactions[i];
    if (cutoff !== null && tx.timestamp < cutoff) continue;
    if (!matchesStatus(tx, filters.status)) continue;
    if (!matchesCategory(tx, filters.category)) continue;
    if (filters.direction !== 'all') {
      const inflow = isInflowTx(tx);
      if (filters.direction === 'in' && !inflow) continue;
      if (filters.direction === 'out' && inflow) continue;
    }
    result.push(tx);
  }
  return result;
}
