import { invoke } from '@tauri-apps/api/core';

export type QuoteKind = 'mint' | 'melt';
export type QuoteKindHint = 'auto' | 'mint' | 'melt';
export type QuoteState = 'UNPAID' | 'PAID' | 'ISSUED' | 'PENDING' | 'EXPIRED';

export interface QuoteInspection {
  mint_url: string;
  quote_id: string;
  kind: QuoteKind;
  state: QuoteState;
  amount_sats: number;
  fee_reserve_sats: number | null;
  unit: string;
  invoice: string | null;
  expiry: number | null;
  payment_preimage: string | null;
  has_local_transaction: boolean;
  local_tx_status: 'Pending' | 'Success' | 'Failed' | 'FailedMintError' | null;
  can_claim: boolean;
  requires_nut20_signature: boolean;
  summary: string;
}

export interface QuoteRestoreOutcome {
  mint_url: string;
  quote_id: string;
  kind: QuoteKind;
  state: QuoteState;
  status:
    | 'minted'
    | 'restored'
    | 'tracked'
    | 'reconciled'
    | 'already_claimed'
    | 'expired'
    | 'unpaid'
    | 'pending';
  recovered_sats: number;
  tx_id: string | null;
  payment_preimage: string | null;
  message: string;
}

export async function inspectQuote(
  mintUrl: string,
  quoteId: string,
  kind: QuoteKindHint = 'auto',
): Promise<QuoteInspection> {
  return invoke<QuoteInspection>('inspect_quote', {
    mintUrl,
    quoteId,
    kind,
  });
}

export async function restoreTxFromQuote(
  mintUrl: string,
  quoteId: string,
  options?: {
    kind?: QuoteKindHint;
    trackIfUnpaid?: boolean;
  },
): Promise<QuoteRestoreOutcome> {
  return invoke<QuoteRestoreOutcome>('restore_tx_from_quote', {
    mintUrl,
    quoteId,
    kind: options?.kind ?? 'auto',
    trackIfUnpaid: options?.trackIfUnpaid ?? false,
  });
}
