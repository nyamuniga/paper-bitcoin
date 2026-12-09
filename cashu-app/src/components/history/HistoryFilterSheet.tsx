import React from 'react';
import { X, RotateCcw } from 'lucide-react';
import { BottomSheet } from '../shared/BottomSheet';
import {
  DEFAULT_HISTORY_FILTERS,
  countActiveHistoryFilters,
  type HistoryCategoryFilter,
  type HistoryDirectionFilter,
  type HistoryFilterState,
  type HistoryStatusFilter,
  type HistoryTimeframeFilter,
} from '../../services/historyFilters';

interface HistoryFilterSheetProps {
  filters: HistoryFilterState;
  matchCount: number;
  onChange: (next: HistoryFilterState) => void;
  onReset: () => void;
  onClose: () => void;
}

const DIRECTION_OPTIONS: ReadonlyArray<{ id: HistoryDirectionFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'in', label: 'Received' },
  { id: 'out', label: 'Sent' },
];

const CATEGORY_OPTIONS: ReadonlyArray<{ id: HistoryCategoryFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'ecash', label: 'Ecash' },
  { id: 'lightning', label: 'Lightning' },
  { id: 'bitcoin', label: 'Bitcoin' },
  { id: 'momo', label: 'MoMo' },
  { id: 'notes', label: 'Notes' },
];

const STATUS_OPTIONS: ReadonlyArray<{ id: HistoryStatusFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'Success', label: 'Completed' },
  { id: 'Pending', label: 'Pending' },
  { id: 'Failed', label: 'Failed' },
];

const TIMEFRAME_OPTIONS: ReadonlyArray<{ id: HistoryTimeframeFilter; label: string }> = [
  { id: 'all', label: 'All time' },
  { id: '24h', label: '24h' },
  { id: '7d', label: '7 days' },
  { id: '30d', label: '30 days' },
];

function pillClass(active: boolean): string {
  return active
    ? 'px-3.5 py-2 rounded-xl text-xs font-semibold border transition-colors cursor-pointer bg-selection-container border-selection-outline text-primary shadow-sm'
    : 'px-3.5 py-2 rounded-xl text-xs font-medium border transition-colors cursor-pointer bg-surface-container/70 border-outline-variant/25 text-on-surface-muted hover:text-on-surface hover:bg-surface-bright/40';
}

export const HistoryFilterSheet: React.FC<HistoryFilterSheetProps> = ({
  filters,
  matchCount,
  onChange,
  onReset,
  onClose,
}) => {
  const activeCount = countActiveHistoryFilters(filters);

  return (
    <BottomSheet
      onClose={onClose}
      aria-label="Filter transactions"
      className="bg-surface-container-high/98 backdrop-blur-2xl rounded-t-[2rem] sm:rounded-3xl w-full max-w-md border-t border-x sm:border border-outline-variant/20 shadow-[0_16px_48px_-8px_rgba(0,0,0,0.7)] overflow-hidden flex flex-col relative"
    >
      {({ close, closeButtonProps, dragHandleProps }) => (
        <>
          <div className="absolute inset-0 texture-overlay opacity-20 pointer-events-none"></div>

          <div
            {...dragHandleProps}
            className="w-full flex justify-center pt-3 pb-1 relative z-10 cursor-grab active:cursor-grabbing sm:hidden"
          >
            <div className="w-12 h-1.5 bg-white/25 rounded-full transition-colors"></div>
          </div>

          <div
            {...dragHandleProps}
            className="flex items-center justify-between px-6 pt-3 pb-3 border-b border-outline-variant/15 relative z-10"
          >
            <div>
              <h2 className="text-headline-sm font-display-hero font-bold text-on-surface">
                Filter History
              </h2>
              <p className="text-xs text-on-surface-muted mt-0.5">
                {matchCount.toLocaleString()} {matchCount === 1 ? 'transaction' : 'transactions'}
              </p>
            </div>
            <button
              {...closeButtonProps}
              className="w-8 h-8 flex items-center justify-center rounded-full bg-surface-container/70 text-on-surface-variant hover:text-on-surface hover:bg-surface-bright transition-colors border border-outline-variant/20 cursor-pointer"
            >
              <X size={18} />
            </button>
          </div>

          <div className="px-6 py-5 flex-1 overflow-y-auto flex flex-col gap-5 relative z-10">
            <fieldset className="flex flex-col gap-2.5">
              <legend className="text-[11px] font-label-caps text-on-surface-variant uppercase tracking-wider">
                Direction
              </legend>
              <div className="flex flex-wrap gap-2">
                {DIRECTION_OPTIONS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={filters.direction === opt.id}
                    onClick={() => onChange({ ...filters, direction: opt.id })}
                    className={pillClass(filters.direction === opt.id)}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </fieldset>

            <fieldset className="flex flex-col gap-2.5">
              <legend className="text-[11px] font-label-caps text-on-surface-variant uppercase tracking-wider">
                Type
              </legend>
              <div className="flex flex-wrap gap-2">
                {CATEGORY_OPTIONS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={filters.category === opt.id}
                    onClick={() => onChange({ ...filters, category: opt.id })}
                    className={pillClass(filters.category === opt.id)}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </fieldset>

            <fieldset className="flex flex-col gap-2.5">
              <legend className="text-[11px] font-label-caps text-on-surface-variant uppercase tracking-wider">
                Status
              </legend>
              <div className="flex flex-wrap gap-2">
                {STATUS_OPTIONS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={filters.status === opt.id}
                    onClick={() => onChange({ ...filters, status: opt.id })}
                    className={pillClass(filters.status === opt.id)}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </fieldset>

            <fieldset className="flex flex-col gap-2.5">
              <legend className="text-[11px] font-label-caps text-on-surface-variant uppercase tracking-wider">
                Timeframe
              </legend>
              <div className="flex flex-wrap gap-2">
                {TIMEFRAME_OPTIONS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={filters.timeframe === opt.id}
                    onClick={() => onChange({ ...filters, timeframe: opt.id })}
                    className={pillClass(filters.timeframe === opt.id)}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </fieldset>
          </div>

          <div className="px-6 pt-3 pb-6 sm:pb-5 bg-surface-container-high/95 border-t border-outline-variant/15 relative z-20 flex items-center gap-3">
            {activeCount > 0 && (
              <button
                type="button"
                onClick={() => {
                  onReset();
                  onChange(DEFAULT_HISTORY_FILTERS);
                }}
                className="shrink-0 min-h-11 px-4 py-2.5 rounded-2xl bg-surface-container-highest hover:bg-surface-bright text-on-surface-muted hover:text-on-surface border border-outline-variant/25 text-sm font-semibold flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
              >
                <RotateCcw size={14} aria-hidden="true" />
                Reset
              </button>
            )}
            <button
              type="button"
              onClick={close}
              className="btn-gradient flex-1 min-h-11 py-2.5 px-4 rounded-2xl text-on-primary text-sm font-bold flex items-center justify-center cursor-pointer hover:opacity-90 active:scale-[0.98] transition-all"
            >
              Show {matchCount.toLocaleString()} {matchCount === 1 ? 'result' : 'results'}
            </button>
          </div>
        </>
      )}
    </BottomSheet>
  );
};
