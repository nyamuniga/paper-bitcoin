import { create } from 'zustand';
import { invoke } from '@tauri-apps/api/core';
import type { Transaction } from '../components/history/TransactionCard';
import type { WalletInfoResponse } from '../types/wallet';
import { listEcashInvoices, type EcashInvoiceSummary } from '../services/savedEcashInvoices';

interface WalletState {
  isInitialized: boolean;
  isLoading: boolean;
  balanceSats: number;
  balanceView: 'btc' | 'usd';
  setBalanceView: (view: 'btc' | 'usd') => void;
  mintBalances: Record<string, number>;
  transactions: Transaction[];
  ecashInvoices: EcashInvoiceSummary[];
  pendingTxs: number;
  hasUnreadTxs: boolean;
  latestTxId: string | null;
  lastUpdate: number;
  setInitialized: (val: boolean) => void;
  setBalance: (sats: number) => void;
  setMintBalances: (balances: Record<string, number>) => void;
  refreshWallet: () => Promise<void>;
  clearWalletState: () => void;
  markHistorySeen: () => void;
}

const LAST_SEEN_TX_ID_KEY = 'bitnotes_last_seen_tx_id';
const LAST_SEEN_TX_TIME_KEY = 'bitnotes_last_seen_tx_time';

function getLastSeenTxInfo(): { id: string | null; time: number } {
  try {
    const id = localStorage.getItem(LAST_SEEN_TX_ID_KEY);
    const timeVal = localStorage.getItem(LAST_SEEN_TX_TIME_KEY);
    const time = timeVal ? parseInt(timeVal, 10) || 0 : 0;
    return { id, time };
  } catch {
    return { id: null, time: 0 };
  }
}

function setLastSeenTxInfo(id: string | null, time: number): void {
  try {
    if (id) {
      localStorage.setItem(LAST_SEEN_TX_ID_KEY, id);
    }
    localStorage.setItem(LAST_SEEN_TX_TIME_KEY, time.toString());
  } catch (e) {
    console.error('Failed to save last seen tx info', e);
  }
}

let currentRefreshSeq = 0;
let inFlightRefresh: Promise<void> | null = null;
let queuedRefresh: Promise<void> | null = null;

export const useWalletStore = create<WalletState>()((set, get) => {
  const executeRefresh = async () => {
    const seq = currentRefreshSeq;
    const wasInitialized = get().isInitialized;
    set((state) => ({ isLoading: state.lastUpdate === 0 }));
    try {
      let res: WalletInfoResponse;
      let txs: Transaction[] | null = null;
      let invoices: EcashInvoiceSummary[] | null = null;

      if (wasInitialized) {
        const [infoRes, txsRes, invoicesRes] = await Promise.all([
          invoke<WalletInfoResponse>('wallet_info'),
          invoke<Transaction[]>('get_transactions').catch((e) => {
            console.error('Failed to load txs', e);
            return null;
          }),
          listEcashInvoices().catch(() => null),
        ]);
        res = infoRes;
        txs = infoRes.is_initialized ? txsRes : [];
        invoices = infoRes.is_initialized ? invoicesRes : [];
      } else {
        res = await invoke<WalletInfoResponse>('wallet_info');
        if (res.is_initialized) {
          const [txsRes, invoicesRes] = await Promise.all([
            invoke<Transaction[]>('get_transactions').catch((e) => {
              console.error('Failed to load txs', e);
              return null;
            }),
            listEcashInvoices().catch(() => null),
          ]);
          txs = txsRes;
          invoices = invoicesRes;
        } else {
          txs = [];
          invoices = [];
        }
      }

      let pendingCount = 0;
      let hasUnread = false;
      let newestTxId: string | null = null;
      const resolvedTxs = txs ?? get().transactions;
      const resolvedInvoices = invoices ?? get().ecashInvoices;

      if (res.is_initialized && txs !== null) {
        pendingCount = txs.filter((t) => t.status === 'Pending').length;

        const { id: lastSeenId, time: lastSeenTime } = getLastSeenTxInfo();
        const isFirstRun = localStorage.getItem(LAST_SEEN_TX_TIME_KEY) === null;
        const isCurrentlyViewingHistory =
          typeof window !== 'undefined' && window.location.pathname === '/history';

        if (txs.length > 0) {
          const newestTx = txs[0];
          newestTxId = newestTx.id;
          const newestTime = (newestTx.timestamp || 0) * 1000;

          if (isFirstRun || isCurrentlyViewingHistory) {
            setLastSeenTxInfo(newestTx.id, Math.max(newestTime, Date.now()));
            hasUnread = false;
          } else {
            // Unread if newest transaction is newer than lastSeenTime and its ID is not lastSeenId
            hasUnread = newestTime > lastSeenTime && newestTx.id !== lastSeenId;
          }
        } else {
          if (isFirstRun) {
            setLastSeenTxInfo(null, Date.now());
          }
          hasUnread = false;
        }
      }

      if (seq !== currentRefreshSeq) return;

      set({
        isInitialized: res.is_initialized,
        isLoading: false,
        balanceSats: res.balance_sats,
        mintBalances: res.mint_balances,
        transactions: res.is_initialized ? resolvedTxs : [],
        ecashInvoices: res.is_initialized ? resolvedInvoices : [],
        pendingTxs: pendingCount,
        hasUnreadTxs: hasUnread,
        latestTxId: newestTxId,
        lastUpdate: Date.now(),
      });
    } catch (e) {
      if (seq !== currentRefreshSeq) return;
      console.error('Failed to refresh wallet (likely locked):', e);
      set({
        isInitialized: false,
        isLoading: false,
        balanceSats: 0,
        mintBalances: {},
        transactions: [],
        ecashInvoices: [],
        pendingTxs: 0,
        hasUnreadTxs: false,
        latestTxId: null,
        lastUpdate: Date.now(),
      });
    }
  };

  return {
    isInitialized: false,
    isLoading: false,
    balanceSats: 0,
    balanceView: 'btc',
    setBalanceView: (balanceView) => set({ balanceView }),
    mintBalances: {},
    transactions: [],
    ecashInvoices: [],
    pendingTxs: 0,
    hasUnreadTxs: false,
    latestTxId: null,
    lastUpdate: 0,
    setInitialized: (val) => set({ isInitialized: val }),
    setBalance: (sats) => set({ balanceSats: sats }),
    setMintBalances: (balances) => set({ mintBalances: balances }),
    clearWalletState: () => {
      currentRefreshSeq++;
      inFlightRefresh = null;
      queuedRefresh = null;
      set({
        isInitialized: false,
        isLoading: false,
        balanceSats: 0,
        balanceView: 'btc',
        mintBalances: {},
        transactions: [],
        ecashInvoices: [],
        pendingTxs: 0,
        hasUnreadTxs: false,
        latestTxId: null,
        lastUpdate: 0,
      });
    },
    markHistorySeen: () => {
      const state = get();
      setLastSeenTxInfo(state.latestTxId, Date.now());
      set({ hasUnreadTxs: false });
    },
    refreshWallet: () => {
      if (!inFlightRefresh) {
        const run = executeRefresh().finally(() => {
          if (inFlightRefresh === run) {
            inFlightRefresh = null;
          }
        });
        inFlightRefresh = run;
        return run;
      }
      if (!queuedRefresh) {
        const current = inFlightRefresh;
        const seq = currentRefreshSeq;
        const trailing = current
          .catch(() => undefined)
          .then(() => {
            if (seq !== currentRefreshSeq) return;
            const run = executeRefresh().finally(() => {
              if (inFlightRefresh === run) {
                inFlightRefresh = null;
              }
            });
            inFlightRefresh = run;
            return run;
          })
          .finally(() => {
            if (queuedRefresh === trailing) {
              queuedRefresh = null;
            }
          });
        queuedRefresh = trailing;
      }
      return queuedRefresh;
    },
  };
});
