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

export interface NoteVerifyResult {
  success: boolean;
  untrusted?: boolean;
  mints: string[];
  face_value_sats: number;
  proof_total_sats: number;
  spend_state?: 'unspent' | 'spent' | 'partially_spent' | 'unknown';
  validation_hash?: string;
  serial_number?: string;
  block_height?: number;
  key_ids?: string[];
  p2pk_lock?: P2pkLock | null;
  lock_authorization?: P2pkAuthorizationStatus;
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
}): Promise<IssuedNotePayload> {
  return invoke<IssuedNotePayload>('issue_note_direct', {
    sats: params.sats,
    mintUrls: params.mintUrls,
    p2pkLock: params.p2pkLock,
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

export function redeemNoteLightning(binB64: string, invoice: string): Promise<boolean> {
  return invoke<boolean>('redeem_note', { binB64, invoice });
}

export function redeemNoteDirect(binB64: string): Promise<boolean> {
  return invoke<boolean>('redeem_note_direct', { binB64 });
}
