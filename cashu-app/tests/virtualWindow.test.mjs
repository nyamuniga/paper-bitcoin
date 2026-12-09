import test from 'node:test';
import assert from 'node:assert/strict';
import { computeVirtualWindow } from '../src/services/virtualWindow.ts';

test('computeVirtualWindow handles empty and single-item lists cleanly', () => {
  const empty = computeVirtualWindow({
    itemCount: 0,
    columns: 2,
    rowHeight: 88,
    gap: 16,
    scrollY: 0,
    containerTop: 140,
    viewportHeight: 900,
  });
  assert.equal(empty.totalRows, 0);
  assert.equal(empty.totalHeight, 0);
  assert.equal(empty.startIndex, 0);
  assert.equal(empty.endIndex, 0);

  const single = computeVirtualWindow({
    itemCount: 1,
    columns: 2,
    rowHeight: 88,
    gap: 16,
    scrollY: 0,
    containerTop: 140,
    viewportHeight: 900,
  });
  assert.equal(single.totalRows, 1);
  assert.equal(single.totalHeight, 88);
  assert.equal(single.startRow, 0);
  assert.equal(single.endRow, 0);
  assert.equal(single.startIndex, 0);
  assert.equal(single.endIndex, 1);
});

test('computeVirtualWindow bounds rendered rows for 5,000 transactions across top, middle, and bottom scroll positions', () => {
  const rowHeight = 88;
  const gap = 16;
  const stride = rowHeight + gap; // 104px
  const itemCount = 5000;
  const columns = 2; // 2500 rows

  const top = computeVirtualWindow({
    itemCount,
    columns,
    rowHeight,
    gap,
    scrollY: 0,
    containerTop: 140,
    viewportHeight: 800,
    overscanRows: 6,
  });
  assert.equal(top.totalRows, 2500);
  assert.equal(top.totalHeight, 2500 * rowHeight + 2499 * gap);
  assert.equal(top.startRow, 0);
  assert.ok(top.endRow - top.startRow + 1 <= 16);
  assert.equal(top.startIndex, 0);

  const midScrollY = 140 + 1250 * stride;
  const mid = computeVirtualWindow({
    itemCount,
    columns,
    rowHeight,
    gap,
    scrollY: midScrollY,
    containerTop: 140,
    viewportHeight: 800,
    overscanRows: 6,
  });
  assert.equal(mid.startRow, 1250 - 6);
  assert.ok(mid.endRow >= 1250 + 7);
  assert.ok(mid.endRow - mid.startRow + 1 <= 22);

  const bottom = computeVirtualWindow({
    itemCount,
    columns,
    rowHeight,
    gap,
    scrollY: top.totalHeight + 1000,
    containerTop: 140,
    viewportHeight: 800,
    overscanRows: 6,
  });
  assert.equal(bottom.endRow, 2499);
  assert.equal(bottom.endIndex, 5000);
  assert.ok(bottom.startRow <= 2499);
});

test('computeVirtualWindow clamps odd item counts on the final 2-column row', () => {
  const res = computeVirtualWindow({
    itemCount: 101,
    columns: 2,
    rowHeight: 80,
    gap: 16,
    scrollY: 10000,
    containerTop: 0,
    viewportHeight: 800,
    overscanRows: 4,
  });
  assert.equal(res.totalRows, 51);
  assert.equal(res.endRow, 50);
  assert.equal(res.endIndex, 101);
});
