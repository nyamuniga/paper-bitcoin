export interface VirtualWindowInput {
  itemCount: number;
  columns: number;
  rowHeight: number;
  gap: number;
  scrollY: number;
  containerTop: number;
  viewportHeight: number;
  overscanRows?: number;
}

export interface VirtualWindowResult {
  totalRows: number;
  totalHeight: number;
  startRow: number;
  endRow: number;
  startIndex: number;
  endIndex: number;
  rowStride: number;
}

/**
 * Compute the visible row range for a window-scrolled uniform grid.
 * Pure math with zero DOM dependencies so it stays fast and deterministically testable.
 */
export function computeVirtualWindow({
  itemCount,
  columns,
  rowHeight,
  gap,
  scrollY,
  containerTop,
  viewportHeight,
  overscanRows = 6,
}: VirtualWindowInput): VirtualWindowResult {
  const safeColumns = Math.max(1, Math.floor(columns));
  const safeRowHeight = Math.max(1, rowHeight);
  const safeGap = Math.max(0, gap);
  const rowStride = safeRowHeight + safeGap;

  if (itemCount <= 0) {
    return {
      totalRows: 0,
      totalHeight: 0,
      startRow: 0,
      endRow: -1,
      startIndex: 0,
      endIndex: 0,
      rowStride,
    };
  }

  const totalRows = Math.ceil(itemCount / safeColumns);
  const totalHeight = totalRows * safeRowHeight + Math.max(0, totalRows - 1) * safeGap;

  const visibleTop = Math.max(0, scrollY - containerTop);
  const visibleBottom = Math.max(0, scrollY + Math.max(1, viewportHeight) - containerTop);

  const rawStartRow = Math.floor(visibleTop / rowStride);
  const rawEndRow = Math.floor(visibleBottom / rowStride);

  const startRow = Math.max(0, Math.min(totalRows - 1, rawStartRow - overscanRows));
  const endRow = Math.max(startRow, Math.min(totalRows - 1, rawEndRow + overscanRows));

  const startIndex = startRow * safeColumns;
  const endIndex = Math.min(itemCount, (endRow + 1) * safeColumns);

  return {
    totalRows,
    totalHeight,
    startRow,
    endRow,
    startIndex,
    endIndex,
    rowStride,
  };
}
