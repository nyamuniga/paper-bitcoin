import { useState, useEffect, useMemo } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { toast } from 'react-hot-toast';
import { useWalletStore } from '../store/wallet';
import { useTransactionStore } from '../store/transactionStore';
import { AppPhase } from '../types/momo';
import { getGlobalNostrPrivateKey } from './useNostr';
import { Transaction } from '../components/history/TransactionCard';
import { listEcashInvoices } from '../services/savedEcashInvoices';
import type { EcashInvoiceSummary } from '../services/savedEcashInvoices';
import { mergeEcashRequests } from '../services/ecashRequestHistory';
import { checkHistoryTransactionStatus } from '../services/walletReconciliationAdapter';
import { claimSavedNote } from '../services/noteNativeAdapter';

export const useHistory = () => {
  const storeTransactions = useWalletStore((s) => s.transactions);
  const storeInvoices = useWalletStore((s) => s.ecashInvoices);
  const lastUpdate = useWalletStore((s) => s.lastUpdate);
  const [fallbackTransactions, setFallbackTransactions] = useState<Transaction[] | null>(null);
  const [fallbackRequests, setFallbackRequests] = useState<EcashInvoiceSummary[] | null>(null);
  const [loading, setLoading] = useState(lastUpdate === 0 && storeTransactions.length === 0);
  const [refreshing, setRefreshing] = useState(false);
  const refreshWallet = useWalletStore((s) => s.refreshWallet);
  const momoHistory = useTransactionStore((state) => state.history);
  const activeTransaction = useTransactionStore((state) => state.activeTransaction);

  const rawTransactions = fallbackTransactions ?? storeTransactions;
  const requests = fallbackRequests ?? storeInvoices;

  const fetchHistory = async (forceNativeTransactions = true) => {
    if (forceNativeTransactions) setRefreshing(true);
    try {
      if (forceNativeTransactions) {
        const [txs, invoices] = await Promise.allSettled([
          invoke<Transaction[]>('get_transactions'),
          listEcashInvoices(),
        ]);
        if (txs.status === 'fulfilled') setFallbackTransactions(txs.value);
        else toast.error('Failed to load history');
        if (invoices.status === 'fulfilled') setFallbackRequests(invoices.value);
        else toast.error('Failed to load saved ecash requests');
      } else {
        setFallbackTransactions(null);
        setFallbackRequests(null);
      }
    } catch {
      toast.error('Failed to load saved ecash requests');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  };

  const transactions = useMemo(() => {
    const allMomoTxs = activeTransaction
      ? [activeTransaction, ...momoHistory.filter((t) => t.id !== activeTransaction.id)]
      : momoHistory;

    const merged = mergeEcashRequests(rawTransactions, requests);
    if (allMomoTxs.length === 0) return merged;

    const momoById = new Map<string, (typeof allMomoTxs)[number]>();
    const momoByMintQuoteId = new Map<string, (typeof allMomoTxs)[number]>();
    const cashoutMomoTxs: Array<(typeof allMomoTxs)[number]> = [];
    const topupMomoTxs: Array<(typeof allMomoTxs)[number]> = [];
    for (const m of allMomoTxs) {
      if (m.id && !momoById.has(m.id)) momoById.set(m.id, m);
      if (m.mintQuoteId && !momoByMintQuoteId.has(m.mintQuoteId)) {
        momoByMintQuoteId.set(m.mintQuoteId, m);
      }
      if (m.direction === 'SATS_TO_RWF') cashoutMomoTxs.push(m);
      else if (m.direction === 'RWF_TO_SATS') topupMomoTxs.push(m);
    }

    return merged.map((tx) => {
      let status = tx.status;
      let momo_direction: string | undefined = undefined;
      let momo_tx_id: string | undefined = undefined;
      let momo_phone_number: string | undefined = undefined;
      let momo_recovery_message: string | undefined = undefined;

      const isMint = 'Mint' in tx.tx_type;
      const isMelt = 'Melt' in tx.tx_type;
      const isReceiveLightning = 'ReceiveLightning' in tx.tx_type;
      const quoteId = isMint
        ? tx.tx_type.Mint.quote_id
        : isMelt
        ? tx.tx_type.Melt.quote_id
        : isReceiveLightning
        ? tx.tx_type.ReceiveLightning.quote_id
        : undefined;

      if (tx.status === 'Pending' || quoteId || isMelt || isReceiveLightning || isMint) {
        let momoTx =
          momoById.get(tx.id) ??
          (tx.id.startsWith('momo-cashout-') ? momoById.get(tx.id.slice('momo-cashout-'.length)) : undefined) ??
          momoByMintQuoteId.get(tx.id) ??
          (quoteId ? momoByMintQuoteId.get(quoteId) : undefined);

        if (!momoTx && isMelt && cashoutMomoTxs.length > 0) {
          const txMs = tx.timestamp * 1000;
          const tolerance = tx.amount * 0.05 + 100;
          momoTx = cashoutMomoTxs.find((t) => {
            const timeDiff = Math.abs((t.timestamp || Date.now()) - txMs);
            return timeDiff < 120000 && Math.abs(t.satsAmount - tx.amount) <= tolerance;
          });
        } else if (!momoTx && (isReceiveLightning || isMint) && topupMomoTxs.length > 0) {
          const txMs = tx.timestamp * 1000;
          momoTx = topupMomoTxs.find((t) => {
            const timeDiff = Math.abs((t.timestamp || Date.now()) - txMs);
            return timeDiff < 300000 && t.satsAmount > 0 && t.satsAmount === tx.amount;
          });
        }

        if (momoTx) {
          momo_direction = momoTx.direction;
          momo_tx_id = momoTx.id;
          momo_phone_number = momoTx.momoPhoneNumber || undefined;
          momo_recovery_message = momoTx.recoveryMessage;
          if (momoTx.direction === 'SATS_TO_RWF') {
            const payoutDone =
              momoTx.status === 'COMPLETED' ||
              momoTx.currentPhase === AppPhase.PAYOUT_COMPLETE ||
              momoTx.currentPhase === AppPhase.READY_TO_CLAIM;
            const payoutFailed =
              momoTx.currentPhase === AppPhase.PAYMENT_FAILED ||
              momoTx.currentPhase === AppPhase.PAYOUT_FAILED;
            if (payoutDone) {
              status = tx.status;
            } else if (payoutFailed) {
              status = 'Failed' as const;
            } else {
              // Never display green Success for a MoMo Cash Out while the RWF payout is not completed.
              status = 'Pending' as const;
            }
          } else if (
            tx.status === 'Pending' &&
            (momoTx.currentPhase === AppPhase.PAYMENT_FAILED ||
              momoTx.currentPhase === AppPhase.PAYOUT_FAILED)
          ) {
            status = 'Failed' as const;
          }
          return { ...tx, status, momo_direction, momo_tx_id, momo_phone_number, momo_recovery_message };
        }
      }
      return tx;
    });
  }, [rawTransactions, requests, momoHistory, activeTransaction]);

  useEffect(() => {
    // Reuse transactions + ecash invoices already fetched by refreshWallet().
    if (lastUpdate === 0) {
      void fetchHistory(true);
    } else {
      setFallbackTransactions(null);
      setFallbackRequests(null);
      setLoading(false);
    }
  }, [lastUpdate]);

  const handleRetryMint = async (txId: string) => {
    try {
      toast.loading('Retrying mint...', { id: txId });
      await invoke<void>('retry_mint', { txId });
      toast.success('Tokens minted safely!', { id: txId });
      await refreshWallet();
    } catch (e: unknown) {
      toast.error(String(e), { id: txId });
    }
  };

  const handleRecoverPendingTransaction = async (txId: string) => {
    try {
      toast.loading('Checking status...', { id: txId });
      const status = await checkHistoryTransactionStatus(txId, rawTransactions.find(transaction => transaction.id === txId));

      if (status === 'Success') {
        toast.success('Transaction was successful.', { id: txId });
      } else if (status === 'Failed') {
        toast.success('Transaction failed safely. No funds were lost.', { id: txId });
      } else if (status === 'FailedMintError') {
        toast.error('Mint seized proofs but did not pay the invoice!', { id: txId });
      } else if (status === 'Pending') {
        toast.error('Transaction is still pending.', { id: txId });
      }
      await refreshWallet();
    } catch (e: unknown) {
      toast.error(String(e), { id: txId });
    }
  };

  const handleCheckIssue = async (txId: string, navigate: (to: string, options?: { state?: Record<string, unknown> }) => void) => {
    try {
      toast.loading('Checking issue status...', { id: txId });
      const issued = await invoke<unknown>('check_issue_status', { txId });
      if (issued) {
        toast.success('Note issued successfully! You can now download its PDF from History.', { id: txId });
        navigate('/history');
      } else {
        toast.error('Issue is still pending.', { id: txId });
      }
      await refreshWallet();
    } catch (e: unknown) {
      toast.error(String(e), { id: txId });
    }
  };

  const handleDownloadNote = async (txId: string, amount: number, serial?: string) => {
    try {
      toast.loading('Generating PDF...', { id: txId });
      const filename = serial ? `note-${amount}-sats-${serial}.pdf` : `note-${amount}-sats.pdf`;

      const { save } = await import('@tauri-apps/plugin-dialog');
      const { writeFile } = await import('@tauri-apps/plugin-fs');
      const savePath = await save({
        title: 'Save Note PDF',
        defaultPath: filename,
        filters: [{ name: 'PDF Document', extensions: ['pdf'] }]
      });

      if (savePath) {
        const pdfBytes = await invoke<number[]>('get_note_pdf', { txId });
        await writeFile(savePath, new Uint8Array(pdfBytes));
        toast.success(`Successfully saved note!`, { id: txId, duration: 5000 });

        try {
          const { openPath } = await import('@tauri-apps/plugin-opener');
          await openPath(savePath);
        } catch (e) {

        }
      } else {
        toast.dismiss(txId);
      }
    } catch (e: unknown) {
      toast.error(`Failed to save: ${e}`, { id: txId });
    }
  };

  const handleCheckTokenSpendStatus = async (txId: string) => {
    try {
      toast.loading('Checking token status...', { id: txId });
      const status = await invoke<string>('check_token_spend_status', { txId });
      if (status === 'Spent') {
        toast.success('Tokens have been successfully claimed!', { id: txId });
      } else if (status === 'SpentElsewhere') {
        toast.error('This token was already claimed by another wallet.', { id: txId });
      } else if (status === 'Partially Spent') {
        toast.success('Some tokens were claimed, but some remain unspent.', { id: txId });
      } else {
        toast.error('Tokens are still unspent.', { id: txId });
      }
      await refreshWallet();
    } catch (e: unknown) {
      toast.error(`Error checking status: ${e}`, { id: txId });
    }
  };

  const handleRetryReceiveEcash = async (txId: string, tokenString?: string) => {
    try {
      toast.loading('Retrying claim...', { id: txId });
      let resolvedToken = tokenString;
      if (!resolvedToken) {
        const detail = await invoke<{ token_string?: string | null }>('get_transaction_detail', { txId });
        resolvedToken = detail.token_string ?? '';
      }
      if (!resolvedToken) {
        throw new Error('Saved token is unavailable for this transaction.');
      }
      let cleanToken = resolvedToken.trim();
      if (cleanToken.toLowerCase().startsWith('cashu://')) {
        cleanToken = cleanToken.substring(8).trim();
      } else if (cleanToken.toLowerCase().startsWith('cashu:')) {
        cleanToken = cleanToken.substring(6).trim();
      }

      let nostrKey = getGlobalNostrPrivateKey();
      if (!nostrKey) {
        try {
          const custom = await invoke<string | null>('get_custom_nostr_key');
          if (custom) {
            nostrKey = custom;
          }
        } catch {
          // ignore
        }
      }

      await invoke<void>('receive_ecash', {
        tokenString: cleanToken,
        nostrKey: nostrKey || undefined,
      });
      toast.success('Successfully claimed Ecash!', { id: txId });
      await refreshWallet();
    } catch (e: unknown) {
      toast.error(`Failed to claim: ${e}`, { id: txId });
    }
  };

  const handleClaimSavedNote = async (txId: string) => {
    try {
      toast.loading('Claiming saved note...', { id: txId });
      const outcome = await claimSavedNote(txId);
      if (outcome.status === 'complete') {
        toast.success(`Claimed ₿${outcome.credited_sats.toLocaleString()} into your wallet!`, { id: txId });
      } else if (outcome.status === 'partial') {
        toast.success(
          `Claimed ₿${outcome.credited_sats.toLocaleString()}; ₿${outcome.remaining_sats.toLocaleString()} pending offline mint recovery.`,
          { id: txId },
        );
      } else {
        toast.error('Backing mints are still offline. Saved for retry.', { id: txId });
      }
      await refreshWallet();
    } catch (e: unknown) {
      toast.error(`Failed to claim note: ${e}`, { id: txId });
    }
  };

  return {
    transactions,
    loading,
    refreshing,
    fetchHistory,
    handleRetryMint,
    handleRecoverPendingTransaction,
    handleCheckIssue,
    handleDownloadNote,
    handleCheckTokenSpendStatus,
    handleRetryReceiveEcash,
    handleClaimSavedNote
  };
};
