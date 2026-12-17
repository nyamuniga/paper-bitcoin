import React, { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ChevronRight } from 'lucide-react';
import { useHistory } from '../../hooks/useHistory';
import { Transaction, TransactionCard } from '../history/TransactionCard';
import { TransactionDetailsModal } from '../history/TransactionDetailsModal';
import { RecentTransactionsSkeleton } from '../shared/Skeleton';

export const RecentTransactions: React.FC = () => {
  const navigate = useNavigate();
  const {
    transactions,
    loading,
    handleCheckIssue,
    handleRecoverPendingTransaction,
    handleCheckTokenSpendStatus,
    handleRetryReceiveEcash,
    handleRetryMint,
    handleDownloadNote,
  } = useHistory();
  const [selectedTx, setSelectedTx] = useState<Transaction | null>(null);

  const recentTxs = transactions.slice(0, 3);

  const handleRowClick = (tx: Transaction) => {
    setSelectedTx(tx);
  };

  const activeSelectedTx = selectedTx
    ? transactions.find((tx) => tx.id === selectedTx.id) ?? null
    : null;

  return (
    <section className="flex-1 min-h-0 flex flex-col gap-3 md:gap-4 overflow-hidden">
      {/* Header */}
      <div className="flex justify-between items-center px-1 shrink-0">
        <h2 className="text-[10px] font-mono font-bold text-[#627d70] tracking-widest uppercase">
          RECENT ACTIVITY
        </h2>
        {(loading || recentTxs.length > 0) && (
          <Link
            to="/history"
            className="text-[#f2a93b] font-display-hero text-[11px] font-bold tracking-wider hover:opacity-85 transition-opacity duration-200 inline-flex items-center gap-0.5 shrink-0"
          >
            VIEW ALL
            <ChevronRight size={13} className="stroke-[2.5]" />
          </Link>
        )}
      </div>

      <div data-recent-txs-scroll className="flex-1 min-h-0 overflow-y-auto overscroll-contain pb-24">
        {loading ? (
          <RecentTransactionsSkeleton count={3} />
        ) : transactions.length === 0 ? (
          <div className="text-center text-[#627d70] py-8 text-body-md font-sans obsidian-card rounded-2xl border border-outline-variant/40">
            No recent activity
          </div>
        ) : (
          <div className="flex flex-col gap-3.5 md:gap-5">
            {recentTxs.map((tx) => (
              <TransactionCard
                key={tx.id}
                tx={tx}
                compact
                onClick={() => handleRowClick(tx)}
              />
            ))}
          </div>
        )}
      </div>

      {activeSelectedTx && (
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
          onRetryMint={handleRetryMint}
          onCheckIssue={(txId) => handleCheckIssue(txId, navigate)}
          onDownloadNote={handleDownloadNote}
        />
      )}
    </section>
  );
};
