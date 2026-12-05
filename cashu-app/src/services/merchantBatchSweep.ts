export type BatchSweepItemStatus =
  | 'sweeping'
  | 'claimed'
  | 'partial'
  | 'saved_offline'
  | 'spent'
  | 'error';

export interface BatchSweepItem {
  validationHash: string;
  serial: string;
  amountSats: number;
  creditedSats: number;
  remainingSats: number;
  status: BatchSweepItemStatus;
  message: string;
  scannedAt: number;
}

export interface BatchSweepState {
  items: readonly BatchSweepItem[];
}

export interface BatchSweepSummary {
  totalScanned: number;
  claimedCount: number;
  partialCount: number;
  savedOfflineCount: number;
  spentCount: number;
  errorCount: number;
  creditedSats: number;
  remainingSats: number;
}

export function createBatchSweepState(): BatchSweepState {
  return { items: [] };
}

export function hasScannedHash(state: BatchSweepState, validationHash: string): boolean {
  if (!validationHash) return false;
  return state.items.some((item) => item.validationHash === validationHash);
}

export function beginBatchSweepItem(
  state: BatchSweepState,
  input: {
    validationHash: string;
    serial: string;
    amountSats: number;
    scannedAt?: number;
  },
): BatchSweepState {
  if (hasScannedHash(state, input.validationHash)) {
    return state;
  }
  const item: BatchSweepItem = {
    validationHash: input.validationHash,
    serial: input.serial,
    amountSats: input.amountSats,
    creditedSats: 0,
    remainingSats: input.amountSats,
    status: 'sweeping',
    message: 'Sweeping note proofs...',
    scannedAt: input.scannedAt ?? Date.now(),
  };
  return { items: [item, ...state.items] };
}

export function settleBatchSweepItem(
  state: BatchSweepState,
  validationHash: string,
  patch: {
    status: Exclude<BatchSweepItemStatus, 'sweeping'>;
    creditedSats: number;
    remainingSats: number;
    message: string;
  },
): BatchSweepState {
  return {
    items: state.items.map((item) =>
      item.validationHash === validationHash
        ? {
            ...item,
            status: patch.status,
            creditedSats: patch.creditedSats,
            remainingSats: patch.remainingSats,
            message: patch.message,
          }
        : item,
    ),
  };
}

export function summarizeBatchSweep(state: BatchSweepState): BatchSweepSummary {
  let claimedCount = 0;
  let partialCount = 0;
  let savedOfflineCount = 0;
  let spentCount = 0;
  let errorCount = 0;
  let creditedSats = 0;
  let remainingSats = 0;

  for (const item of state.items) {
    creditedSats += item.creditedSats;
    if (item.status === 'claimed') {
      claimedCount += 1;
    } else if (item.status === 'partial') {
      partialCount += 1;
      remainingSats += item.remainingSats;
    } else if (item.status === 'saved_offline') {
      savedOfflineCount += 1;
      remainingSats += item.remainingSats;
    } else if (item.status === 'spent') {
      spentCount += 1;
    } else if (item.status === 'error') {
      errorCount += 1;
    }
  }

  return {
    totalScanned: state.items.length,
    claimedCount,
    partialCount,
    savedOfflineCount,
    spentCount,
    errorCount,
    creditedSats,
    remainingSats,
  };
}

export function classifyDirectRedeemError(errorMessage: string): 'spent' | 'offline' | 'error' {
  const lower = errorMessage.toLowerCase();
  if (
    lower.includes('already spent') ||
    lower.includes('already redeemed') ||
    lower.includes('already been redeemed') ||
    lower.includes('already been claimed')
  ) {
    return 'spent';
  }
  if (
    lower.includes('error sending request') ||
    lower.includes('dns') ||
    lower.includes('timed out') ||
    lower.includes('timeout') ||
    lower.includes('connection refused') ||
    lower.includes('offline') ||
    lower.includes('network')
  ) {
    return 'offline';
  }
  return 'error';
}
