import { invoke } from '@tauri-apps/api/core';
import type { P2pkAuthorizationStatus, P2pkLock } from './noteP2pk';

export interface PendingIssuePayload {
  tx_id: string;
  hub_mint?: string;
  invoice?: string;
  total_sats?: number;
  sats?: number;
  mint_url?: string;
}

export interface IssuedNotePayload {
  tx_id?: string;
  face_value?: number;
  sats?: number;
  serial?: string;
  svg_b64?: string;
  svg?: string;
  bin_b64?: string;
}

export interface DecodedNoteInfo {
  type: 'full' | 'public';
  amount_sats?: number;
  amount?: number;
  face_value_sats?: number;
  validation_hash?: string;
  serial?: string;
  mint_url?: string;
  p2pk_lock?: P2pkLock | null;
}

export type NoteSpendState =
  | 'checking'
  | 'unspent'
  | 'spent'
  | 'partially_spent'
  | 'unknown';

export interface NoteVerifyResult {
  success: boolean;
  untrusted?: boolean;
  mints: string[];
  missing_keyset_mints?: string[];
  face_value_sats: number;
  proof_total_sats: number;
  spend_state?: NoteSpendState;
  validation_hash?: string;
  serial_number?: string;
  block_height?: number;
  key_ids?: string[];
  p2pk_lock?: P2pkLock | null;
  lock_authorization?: P2pkAuthorizationStatus;
  issuer_attestation_status?: 'valid' | 'invalid' | 'none';
  issuer_pubkey?: string | null;
}

export interface NoteSpendStateResult {
  spend_state: Exclude<NoteSpendState, 'checking'>;
  untrusted: boolean;
  dleq_verified: boolean;
  missing_keyset_mints: string[];
  warning?: string | null;
}

export function checkMintsNut11(mintUrls: string[]): Promise<Record<string, boolean>> {
  return invoke<Record<string, boolean>>('check_mints_nut11', { mintUrls });
}

export function issueNote(params: {
  sats: number;
  mintUrls: string[];
  strategy: 'dynamic' | 'static';
  p2pkLock: P2pkLock | null;
}): Promise<PendingIssuePayload> {
  return invoke<PendingIssuePayload>('issue_note', {
    sats: params.sats,
    mintUrls: params.mintUrls,
    strategy: params.strategy,
    p2pkLock: params.p2pkLock,
  });
}

export function issueNoteDirect(params: {
  sats: number;
  mintUrls: string[];
  p2pkLock: P2pkLock | null;
  signAsIssuer?: boolean;
}): Promise<IssuedNotePayload> {
  return invoke<IssuedNotePayload>('issue_note_direct', {
    sats: params.sats,
    mintUrls: params.mintUrls,
    p2pkLock: params.p2pkLock,
    signAsIssuer: Boolean(params.signAsIssuer),
  });
}

export function issueNoteDirectBatch(params: {
  sats: number;
  mintUrls: string[];
  quantity: number;
  p2pkLock: P2pkLock | null;
  signAsIssuer?: boolean;
}): Promise<IssuedNotePayload[]> {
  return invoke<IssuedNotePayload[]>('issue_note_direct_batch', {
    sats: params.sats,
    mintUrls: params.mintUrls,
    quantity: params.quantity,
    p2pkLock: params.p2pkLock,
    signAsIssuer: Boolean(params.signAsIssuer),
  });
}

export function getBatchSheetPdfs(
  binsB64: string[],
  sheetFormat: 'a4' | 'letter',
): Promise<number[][]> {
  return invoke<number[][]>('get_batch_sheet_pdfs', {
    binsB64,
    sheetFormat,
  });
}

export function checkIssueStatus(txId: string): Promise<IssuedNotePayload> {
  return invoke<IssuedNotePayload>('check_issue_status', { txId });
}

export function decodeNoteBin(binB64: string): Promise<DecodedNoteInfo> {
  return invoke<DecodedNoteInfo>('decode_bin', { binB64 });
}

export function verifyNoteBin(binB64: string): Promise<NoteVerifyResult> {
  return invoke<NoteVerifyResult>('verify_note', { binB64 });
}

export function verifyNoteOffline(binB64: string): Promise<NoteVerifyResult> {
  return invoke<NoteVerifyResult>('verify_note_offline', { binB64 });
}

export function checkNoteSpendState(binB64: string): Promise<NoteSpendStateResult> {
  return invoke<NoteSpendStateResult>('check_note_spend_state', { binB64 });
}

export interface MintRedeemFailure {
  mint_url: string;
  amount_sats: number;
  reason: string;
  retryable: boolean;
}

export interface DirectRedeemOutcome {
  tx_id: string;
  status: 'complete' | 'partial' | 'pending';
  credited_sats: number;
  remaining_sats: number;
  claimed_mints: string[];
  failed_mints: MintRedeemFailure[];
}

export function redeemNoteLightning(binB64: string, invoice: string): Promise<boolean> {
  return invoke<boolean>('redeem_note', { binB64, invoice });
}

export function redeemNoteDirect(binB64: string): Promise<DirectRedeemOutcome> {
  return invoke<DirectRedeemOutcome>('redeem_note_direct', { binB64 });
}

export function saveNoteForLater(binB64: string): Promise<string> {
  return invoke<string>('save_note_for_later', { binB64 });
}

export function claimSavedNote(txId: string): Promise<DirectRedeemOutcome> {
  return invoke<DirectRedeemOutcome>('claim_saved_note', { txId });
}
