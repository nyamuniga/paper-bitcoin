import { useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTransactionStore } from '../store/transactionStore';
import { useWalletStore } from '../store/wallet';
import { startActiveMomoProcessing } from '../services/momoProcessingAdapter';
import { startSavedMomoProcessing } from '../services/savedMomoRecoveryAdapter';
import { startWalletReconciliation } from '../services/walletReconciliationAdapter';
import { recoverInterruptedMomo } from '../services/momoRecovery';
import { checkStableConversion } from '../services/stableBalanceService';
import type { TransactionDetails } from '../types/momo';

const isMomoDirection = (tx: TransactionDetails) =>
  tx.direction === 'RWF_TO_SATS' || tx.direction === 'SATS_TO_RWF';

function collectMomoOperations(
  activeTransaction: TransactionDetails | null,
  history: TransactionDetails[],
): TransactionDetails[] {
  const seen = new Set<string>();
  const combined: TransactionDetails[] = [];
  for (const tx of [activeTransaction, ...history]) {
    if (!tx || !tx.id || !isMomoDirection(tx) || seen.has(tx.id)) continue;
    seen.add(tx.id);
    combined.push(tx);
  }
  return combined.slice(0, 100);
}

function safetySignature(ops: TransactionDetails[]): string {
  return JSON.stringify(
    ops.map((tx) => [
      tx.id,
      tx.status,
      tx.currentPhase,
      tx.momoSubmission ?? null,
      Boolean(tx.invoicePaid),
      tx.mintQuoteId ?? null,
      tx.payoutReferenceId ?? null,
      tx.invoice ?? null,
    ]),
  );
}

export const TransactionProcessor = () => {
  const { activeTransaction } = useTransactionStore();
  const refreshWallet = useWalletStore((s) => s.refreshWallet);

  useEffect(() => {
    let cancelled = false;
    let lastSerialized = '';
    let lastSafetySig = '';
    let pendingSave: TransactionDetails[] | null = null;
    let coalesceTimer: ReturnType<typeof setTimeout> | null = null;
    let saving = false;

    const flushSave = async () => {
      if (coalesceTimer) {
        clearTimeout(coalesceTimer);
        coalesceTimer = null;
      }
      if (saving || cancelled) return;
      saving = true;
      try {
        while (pendingSave && !cancelled) {
          const batch = pendingSave;
          pendingSave = null;
          await invoke<void>('save_momo_operations', { operations: batch });
        }
      } catch (err: unknown) {
        console.warn('Could not persist MoMo journal to encrypted wallet:', err);
      } finally {
        saving = false;
      }
    };

    const scheduleSave = (active: TransactionDetails | null, history: TransactionDetails[]) => {
      const ops = collectMomoOperations(active, history);
      const serialized = JSON.stringify(ops);
      if (serialized === lastSerialized) return;
      lastSerialized = serialized;
      pendingSave = ops;

      const sig = safetySignature(ops);
      const isSafetyBarrier = sig !== lastSafetySig;
      lastSafetySig = sig;

      if (isSafetyBarrier) {
        void flushSave();
      } else if (!coalesceTimer) {
        coalesceTimer = setTimeout(() => {
          coalesceTimer = null;
          void flushSave();
        }, 250);
      }
    };

    // Hydrate any MoMo operations preserved in the encrypted Rust wallet (e.g. if WebView localStorage was lost).
    invoke<TransactionDetails[]>('momo_operations')
      .then((persisted) => {
        if (cancelled || !Array.isArray(persisted) || persisted.length === 0) return;
        const store = useTransactionStore.getState();
        const existingIds = new Set<string>([
          ...(store.activeTransaction ? [store.activeTransaction.id] : []),
          ...store.history.map((t) => t.id),
        ]);
        const missing = persisted
          .filter((tx) => tx && typeof tx.id === 'string' && isMomoDirection(tx) && !existingIds.has(tx.id))
          .map((tx) => recoverInterruptedMomo(tx) ?? tx);
        if (missing.length > 0) {
          useTransactionStore.setState((state) => ({
            history: [...missing, ...state.history],
          }));
        }
        const current = useTransactionStore.getState();
        scheduleSave(current.activeTransaction, current.history);
      })
      .catch(() => {
        // Wallet may not be unlocked yet or running in a browser-only fixture.
      });

    const unsubscribe = useTransactionStore.subscribe((state) => {
      scheduleSave(state.activeTransaction, state.history);
    });

    return () => {
      if (coalesceTimer) {
        clearTimeout(coalesceTimer);
        coalesceTimer = null;
      }
      if (pendingSave && !saving) {
        const finalBatch = pendingSave;
        pendingSave = null;
        void invoke<void>('save_momo_operations', { operations: finalBatch }).catch(() => {});
      }
      cancelled = true;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (!activeTransaction) return;
    return startActiveMomoProcessing(activeTransaction.id, activeTransaction.currentPhase, refreshWallet);
  }, [activeTransaction?.id, activeTransaction?.currentPhase, refreshWallet]);

  useEffect(() => startSavedMomoProcessing(), []);

  useEffect(() => startWalletReconciliation(refreshWallet), [refreshWallet]);

  // Background check for any unfinished Sats <-> USD conversion on startup (lazy-loads Spark only if needed).
  useEffect(() => {
    let cancelled = false;
    invoke<Array<{ id: string; stage: string }>>('stable_operations')
      .then(async (ops) => {
        if (cancelled || !Array.isArray(ops)) return;
        const active = ops.find((op) =>
          ['funding', 'converting', 'settling', 'returning'].includes(op.stage),
        );
        if (!active || cancelled) return;
        await checkStableConversion(active.id).catch(() => undefined);
        if (!cancelled) await refreshWallet();
      })
      .catch(() => {
        // Wallet may not be unlocked yet or running in a browser-only fixture.
      });
    return () => {
      cancelled = true;
    };
  }, [refreshWallet]);

  return null;
};
