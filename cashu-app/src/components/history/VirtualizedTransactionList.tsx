import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Transaction, TransactionCard } from './TransactionCard';
import { computeVirtualWindow } from '../../services/virtualWindow';

interface VirtualizedTransactionListProps {
  transactions: Transaction[];
  onSelect: (tx: Transaction) => void;
}

const VIRTUALIZE_THRESHOLD = 40;
const ROW_GAP_PX = 16; // Tailwind gap-4
const DEFAULT_ROW_HEIGHT_MOBILE = 80;
const DEFAULT_ROW_HEIGHT_DESKTOP = 88;
const OVERSCAN_ROWS = 6;

const getInitialColumns = () =>
  typeof window !== 'undefined' && window.matchMedia('(min-width: 768px)').matches ? 2 : 1;

export const VirtualizedTransactionList: React.FC<VirtualizedTransactionListProps> = ({
  transactions,
  onSelect,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const sampleRowRef = useRef<HTMLDivElement | null>(null);
  const [columns, setColumns] = useState<number>(getInitialColumns);
  const [measuredRowHeight, setMeasuredRowHeight] = useState<number | null>(null);
  const [viewport, setViewport] = useState(() => ({
    scrollY: typeof window !== 'undefined' ? window.scrollY : 0,
    viewportHeight: typeof window !== 'undefined' ? window.innerHeight : 900,
    containerTop: 140,
  }));

  const shouldVirtualize = transactions.length > VIRTUALIZE_THRESHOLD;
  const nowMs = useMemo(() => Date.now(), [transactions]);

  // Track responsive 1-col (< 768px) vs 2-col (>= 768px) breakpoint matching md:grid-cols-2.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mq = window.matchMedia('(min-width: 768px)');
    const onChange = () => {
      setColumns(mq.matches ? 2 : 1);
      setMeasuredRowHeight(null);
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  // Measure actual card height once per breakpoint so scroll height stays exact across font sizes.
  useLayoutEffect(() => {
    if (!shouldVirtualize) return;
    const sampleEl = sampleRowRef.current;
    if (!sampleEl) return;

    const updateHeight = () => {
      const h = Math.round(sampleEl.getBoundingClientRect().height);
      if (h > 40) {
        setMeasuredRowHeight((prev) => (prev === h ? prev : h));
      }
    };
    updateHeight();

    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(updateHeight);
    observer.observe(sampleEl);
    return () => observer.disconnect();
  }, [shouldVirtualize, columns, transactions.length > 0]);

  // Sync window scroll + container offset using rAF throttling so scrolling stays locked at 60/120fps.
  useEffect(() => {
    if (!shouldVirtualize || typeof window === 'undefined') return;

    let rafId: number | null = null;
    const syncViewport = () => {
      rafId = null;
      if (document.documentElement.classList.contains('has-bottom-sheet-open')) {
        return;
      }
      const el = containerRef.current;
      const containerTop = el ? el.getBoundingClientRect().top + window.scrollY : 140;
      const nextScrollY = window.scrollY;
      const nextHeight = window.innerHeight;
      setViewport((prev) =>
        prev.scrollY === nextScrollY &&
        prev.viewportHeight === nextHeight &&
        Math.abs(prev.containerTop - containerTop) < 1
          ? prev
          : { scrollY: nextScrollY, viewportHeight: nextHeight, containerTop },
      );
    };

    const scheduleSync = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(syncViewport);
    };

    syncViewport();
    window.addEventListener('scroll', scheduleSync, { passive: true });
    window.addEventListener('resize', scheduleSync, { passive: true });
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      window.removeEventListener('scroll', scheduleSync);
      window.removeEventListener('resize', scheduleSync);
    };
  }, [shouldVirtualize]);

  if (!shouldVirtualize) {
    return (
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {transactions.map((tx) => (
          <TransactionCard key={tx.id} tx={tx} onSelect={onSelect} nowMs={nowMs} />
        ))}
      </div>
    );
  }

  const rowHeight =
    measuredRowHeight ?? (columns === 2 ? DEFAULT_ROW_HEIGHT_DESKTOP : DEFAULT_ROW_HEIGHT_MOBILE);
  const windowState = computeVirtualWindow({
    itemCount: transactions.length,
    columns,
    rowHeight,
    gap: ROW_GAP_PX,
    scrollY: viewport.scrollY,
    containerTop: viewport.containerTop,
    viewportHeight: viewport.viewportHeight,
    overscanRows: OVERSCAN_ROWS,
  });

  const rows: React.ReactNode[] = [];
  for (let row = windowState.startRow; row <= windowState.endRow; row++) {
    const rowStartIndex = row * columns;
    const rowEndIndex = Math.min(transactions.length, rowStartIndex + columns);
    const topPx = row * windowState.rowStride;
    const isFirstRenderedRow = row === windowState.startRow;

    rows.push(
      <div
        key={row}
        ref={isFirstRenderedRow ? sampleRowRef : undefined}
        className="absolute inset-x-0 top-0 grid grid-cols-1 md:grid-cols-2 gap-4"
        style={{ transform: `translate3d(0, ${topPx}px, 0)` }}
      >
        {transactions.slice(rowStartIndex, rowEndIndex).map((tx) => (
          <TransactionCard key={tx.id} tx={tx} onSelect={onSelect} nowMs={nowMs} />
        ))}
      </div>,
    );
  }

  return (
    <div
      ref={containerRef}
      className="relative w-full"
      style={{ height: `${windowState.totalHeight}px` }}
    >
      {rows}
    </div>
  );
};
