import React from 'react';
import {
  AlertTriangle,
  BookmarkCheck,
  CheckCircle,
  Loader2,
  Trash2,
  XCircle,
} from 'lucide-react';
import {
  summarizeBatchSweep,
  type BatchSweepState,
} from '../../services/merchantBatchSweep';
import { useCurrencyStore } from '../../store/currencyStore';

interface BatchSweepTrayProps {
  state: BatchSweepState;
  notice: string | null;
  onClear: () => void;
  onDone: () => void;
}

export const BatchSweepTray: React.FC<BatchSweepTrayProps> = ({
  state,
  notice,
  onClear,
  onDone,
}) => {
  const summary = summarizeBatchSweep(state);
  const preferredCurrency = useCurrencyStore((s) => s.preferredCurrency);
  useCurrencyStore((s) => s.rates);
  const convertSats = useCurrencyStore((s) => s.convert);
  const fiatTotal = convertSats(summary.creditedSats);
  const showFiat = preferredCurrency !== 'BTC' && fiatTotal.value > 0;

  return (
    <div className="mt-4 rounded-2xl bg-surface-container-high border border-outline-variant/30 p-4 space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div>
          <div className="text-xs font-bold uppercase tracking-wider text-primary">
            Merchant Batch Sweep
          </div>
          <div className="text-sm font-bold text-on-surface mt-0.5">
            {summary.totalScanned} {summary.totalScanned === 1 ? 'note' : 'notes'} · ₿
            {summary.creditedSats.toLocaleString()} claimed
            {showFiat ? (
              <span className="text-on-surface-variant font-normal ml-1.5">
                (≈ {fiatTotal.formatted})
              </span>
            ) : null}
          </div>
          {summary.remainingSats > 0 && (
            <div className="text-[11px] text-amber-400 mt-0.5">
              ₿{summary.remainingSats.toLocaleString()} queued in History for offline mint recovery
            </div>
          )}
        </div>
        <div className="flex items-center gap-1.5 flex-shrink-0">
          {summary.totalScanned > 0 && (
            <button
              type="button"
              onClick={onClear}
              aria-label="Clear batch list"
              className="p-2 rounded-xl bg-surface-container-highest text-on-surface-variant hover:text-error border border-outline-variant/30 cursor-pointer"
            >
              <Trash2 size={14} />
            </button>
          )}
          <button
            type="button"
            onClick={onDone}
            className="px-3 py-2 rounded-xl bg-primary text-on-primary text-xs font-bold cursor-pointer"
          >
            Done
          </button>
        </div>
      </div>

      {notice && (
        <div className="rounded-xl px-3 py-2 bg-primary/10 border border-primary/30 text-xs text-primary font-medium">
          {notice}
        </div>
      )}

      {state.items.length === 0 ? (
        <p className="text-xs text-on-surface-variant">
          Scan peeled Private QRs back-to-back. Each note sweeps into your local wallet automatically—or saves offline if mints are unreachable.
        </p>
      ) : (
        <div className="max-h-52 overflow-y-auto space-y-2 pr-1">
          {state.items.map((item) => (
            <div
              key={item.validationHash}
              className="rounded-xl px-3 py-2.5 bg-surface-container-lowest border border-outline-variant/20 flex items-center justify-between gap-2"
            >
              <div className="flex items-center gap-2 min-w-0">
                {item.status === 'sweeping' ? (
                  <Loader2 size={15} className="animate-spin text-primary flex-shrink-0" />
                ) : item.status === 'claimed' ? (
                  <CheckCircle size={15} className="text-emerald-400 flex-shrink-0" />
                ) : item.status === 'saved_offline' ? (
                  <BookmarkCheck size={15} className="text-primary flex-shrink-0" />
                ) : item.status === 'partial' ? (
                  <AlertTriangle size={15} className="text-amber-400 flex-shrink-0" />
                ) : (
                  <XCircle size={15} className="text-error flex-shrink-0" />
                )}
                <div className="min-w-0">
                  <div className="text-xs font-mono font-bold text-on-surface truncate">
                    {item.serial}
                  </div>
                  <div className="text-[11px] text-on-surface-variant truncate">
                    {item.message}
                  </div>
                </div>
              </div>
              <div className="text-right flex-shrink-0 font-mono text-xs font-bold text-on-surface">
                ₿{item.amountSats.toLocaleString()}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
