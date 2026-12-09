import React, { useState, useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useWalletStore } from '../store/wallet';
import { getGlobalNostrPrivateKey } from './useNostr';
import { toast } from 'react-hot-toast';
import { describeSendEcashFailure } from '../services/sendEcashError';
import type { SendEcashFailure } from '../services/sendEcashError';
import type { SendEcashErrorCode, SendEcashResult } from '../types/sendEcash';

export const useEcash = (mintUrl?: string) => {
  const [sending, setSending] = useState(false);
  const [receiving, setReceiving] = useState(false);
  const [isClaimed, setIsClaimed] = useState(false);
  const [currentTxId, setCurrentTxId] = useState<string | null>(null);

  const refreshWallet = useWalletStore((s) => s.refreshWallet);
  const isSendingRef = useRef(false);
  const isReceivingRef = useRef(false);
  const unresolvedSendRef = useRef<SendEcashFailure | null>(null);

  React.useEffect(() => {
    if (!currentTxId || isClaimed) return;

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;
    const delaysMs = [1500, 2500, 5000];

    const scheduleNext = (delayMs?: number) => {
      if (cancelled) return;
      if (timer) clearTimeout(timer);
      const wait = delayMs ?? delaysMs[Math.min(attempt, delaysMs.length - 1)];
      timer = setTimeout(() => {
        void checkClaimedStatus();
      }, wait);
    };

    const checkClaimedStatus = async () => {
      if (cancelled) return;
      if (typeof document !== 'undefined' && document.hidden) {
        return;
      }
      attempt += 1;
      try {
        const status = await invoke<string>('check_token_spend_status', { txId: currentTxId });
        if (cancelled) return;
        if (status === 'Spent') {
          setIsClaimed(true);
          void refreshWallet().catch(() => {});
          return;
        }
      } catch {
        // ignore transient network errors and retry on next cadence tick
      }
      scheduleNext();
    };

    const onVisibilityChange = () => {
      if (!cancelled && typeof document !== 'undefined' && !document.hidden) {
        scheduleNext(300);
      }
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    scheduleNext();

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, [currentTxId, isClaimed, refreshWallet]);

  const sendEcash = async (
    amount: number,
    overrideMintUrl?: string,
    pubkey?: string,
    opts?: { silent?: boolean; onError?: (msg: string, code?: SendEcashErrorCode) => void }
  ) => {
    if (isSendingRef.current) return null;

    const reportError = (message: string, code?: SendEcashErrorCode) => {
      if (!opts?.silent) toast.error(message);
      opts?.onError?.(message, code);
      return null;
    };
    if (unresolvedSendRef.current) {
      return reportError(unresolvedSendRef.current.message, unresolvedSendRef.current.code);
    }

    const targetMint = overrideMintUrl || mintUrl;
    if (!targetMint) {
      return reportError('No mint specified for sending');
    }

    isSendingRef.current = true;
    setSending(true);
    setIsClaimed(false);
    setCurrentTxId(null);
    try {
      let result: SendEcashResult;
      try {
        result = await invoke<SendEcashResult>('send_ecash_v2', {
          mintUrl: targetMint,
          amount,
          pubkey,
        });
      } catch (error: unknown) {
        const failure = describeSendEcashFailure(error);
        if (failure.requiresReconciliation) unresolvedSendRef.current = failure;
        return reportError(failure.message, failure.code);
      }

      setCurrentTxId(result.tx_id);
      void refreshWallet().catch(() => {
        // The token is already confirmed; balance refresh cannot change its outcome.
        if (!opts?.silent) toast.error('Token created, but the balance could not be refreshed. Check History.');
      });
      return result;
    } finally {
      setSending(false);
      isSendingRef.current = false;
    }
  };

  const receiveEcash = async (
    token: string,
    opts?: { silent?: boolean; onError?: (msg: string) => void }
  ) => {
    if (isReceivingRef.current) return null;
    isReceivingRef.current = true;
    setReceiving(true);
    try {
      let cleanToken = token.trim();
      if (cleanToken.toLowerCase().startsWith('cashu://')) {
        cleanToken = cleanToken.substring(8).trim();
      } else if (cleanToken.toLowerCase().startsWith('cashu:')) {
        cleanToken = cleanToken.substring(6).trim();
      }

      let nostrKey = getGlobalNostrPrivateKey();
      if (!nostrKey) {
        try {
          const custom = await invoke<string | null>('get_custom_nostr_key');
          if (custom) {
            nostrKey = custom;
          }
        } catch {
          // ignore
        }
      }

      const amount = await invoke<number>('receive_ecash', {
        tokenString: cleanToken,
        nostrKey: nostrKey || undefined,
      });
      void refreshWallet().catch(() => {});
      if (!opts?.silent) toast.success(`Received ₿${amount.toLocaleString()} sats!`);
      return amount;
    } catch (e: unknown) {
      const err = e instanceof Error ? e.message : String(e);
      if (!opts?.silent) toast.error(`Receive failed: ${err}`);
      opts?.onError?.(err);
      return null;
    } finally {
      setReceiving(false);
      isReceivingRef.current = false;
    }
  };

  return {
    sending,
    receiving,
    isClaimed,
    setIsClaimed,
    sendEcash,
    receiveEcash,
    trackOutgoing: (txId: string) => {
      setCurrentTxId(txId);
      setIsClaimed(false);
    },
  };
};
