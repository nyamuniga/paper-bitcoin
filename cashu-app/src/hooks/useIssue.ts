import { useState, useEffect, useRef, useMemo } from 'react';
import { useLocation } from 'react-router-dom';
import { useWalletStore } from '../store/wallet';
import { useNostrStore } from '../store/nostrStore';
import {
  buildNoteP2pkLock,
  getUnsupportedNut11Mints,
  type LocktimePreset,
} from '../services/noteP2pk';
import {
  checkIssueStatus,
  checkMintsNut11,
  issueNote,
  issueNoteDirect,
  issueNoteDirectBatch,
  type IssuedNotePayload,
  type PendingIssuePayload,
} from '../services/noteNativeAdapter';

export type { PendingIssuePayload, IssuedNotePayload };

export const useIssue = () => {
  const location = useLocation();
  const state = location.state as { pendingIssue?: PendingIssuePayload } | null;

  const [sats, setSats] = useState<string>('');
  const [quantity, setQuantityState] = useState<number>(1);
  const [mintUrls, setMintUrls] = useState<string[]>([]);
  const [strategy, setStrategy] = useState<'dynamic' | 'static'>('dynamic');
  const [fundMethod, setFundMethod] = useState<'lightning' | 'wallet'>('lightning');

  const setQuantity = (next: number) => {
    const clamped = Math.max(1, Math.min(20, Math.floor(next)));
    setQuantityState(clamped);
    if (clamped > 1) {
      setFundMethod('wallet');
    }
  };
  const [p2pkEnabled, setP2pkEnabled] = useState<boolean>(false);
  const [signAsIssuer, setSignAsIssuer] = useState<boolean>(false);
  const [p2pkRecipient, setP2pkRecipient] = useState<string>('');
  const [p2pkRefundEnabled, setP2pkRefundEnabled] = useState<boolean>(false);
  const [p2pkLocktimePreset, setP2pkLocktimePreset] = useState<LocktimePreset>('90d');
  const [nut11Support, setNut11Support] = useState<Record<string, boolean>>({});
  const [checkingNut11, setCheckingNut11] = useState<boolean>(false);

  const [loading, setLoading] = useState(false);
  const [invoicePayload, setInvoicePayload] = useState<PendingIssuePayload | null>(state?.pendingIssue || null);
  const [issuedNote, setIssuedNote] = useState<IssuedNotePayload | null>(null);
  const [issuedNotes, setIssuedNotes] = useState<IssuedNotePayload[]>([]);
  const [pollTrigger, setPollTrigger] = useState(0);
  const [error, setError] = useState<string>('');
  const [debugLogs, setDebugLogs] = useState<string[]>([]);

  const isCheckingRef = useRef(false);

  const addLog = (msg: string) => setDebugLogs((p) => [...p, msg]);
  const refreshWallet = useWalletStore((s) => s.refreshWallet);
  const issuerNpub = useNostrStore((s) => s.npub);

  const p2pkValidation = useMemo(
    () =>
      buildNoteP2pkLock({
        enabled: p2pkEnabled,
        recipientInput: p2pkRecipient,
        refundEnabled: p2pkRefundEnabled,
        locktimePreset: p2pkLocktimePreset,
        issuerNpubOrHex: issuerNpub,
      }),
    [p2pkEnabled, p2pkRecipient, p2pkRefundEnabled, p2pkLocktimePreset, issuerNpub],
  );

  const unsupportedNut11Mints = useMemo(
    () => (p2pkEnabled ? getUnsupportedNut11Mints(mintUrls, nut11Support) : []),
    [p2pkEnabled, mintUrls, nut11Support],
  );

  useEffect(() => {
    if (!p2pkEnabled || mintUrls.length === 0) {
      setCheckingNut11(false);
      return;
    }

    let cancelled = false;
    setCheckingNut11(true);
    checkMintsNut11(mintUrls)
      .then((res) => {
        if (!cancelled) {
          setNut11Support(res);
        }
      })
      .catch(() => {
        if (!cancelled) {
          const fallback: Record<string, boolean> = {};
          for (const url of mintUrls) {
            fallback[url] = false;
          }
          setNut11Support(fallback);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setCheckingNut11(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [p2pkEnabled, mintUrls]);

  const handleIssue = async () => {
    const amt = parseInt(sats);
    if (!amt || amt <= 0) return;

    const lockResult = buildNoteP2pkLock({
      enabled: p2pkEnabled,
      recipientInput: p2pkRecipient,
      refundEnabled: p2pkRefundEnabled,
      locktimePreset: p2pkLocktimePreset,
      issuerNpubOrHex: issuerNpub,
    });
    if (lockResult.error) {
      setError(lockResult.error);
      return;
    }
    if (p2pkEnabled && unsupportedNut11Mints.length > 0) {
      setError(
        `Selected mint(s) do not support P2PK (NUT-11): ${unsupportedNut11Mints.join(', ')}`,
      );
      return;
    }

    setLoading(true);
    setError('');
    setInvoicePayload(null);
    setIssuedNote(null);
    setIssuedNotes([]);
    setDebugLogs([]);
    addLog(
      `Calling issue_note with amt=${amt}, qty=${quantity}, mintUrls=${mintUrls.join(', ')}, p2pk=${Boolean(lockResult.lock)}`,
    );

    try {
      if (quantity > 1) {
        addLog(`Calling issue_note_direct_batch with amt=${amt}, qty=${quantity}`);
        const notes = await issueNoteDirectBatch({
          sats: amt,
          mintUrls,
          quantity,
          p2pkLock: lockResult.lock,
          signAsIssuer,
        });
        addLog(`issue_note_direct_batch succeeded (${notes.length} notes)!`);
        setIssuedNotes(notes);
        setIssuedNote(notes[0] ?? null);
        await refreshWallet();
      } else if (fundMethod === 'wallet') {
        addLog(`Calling issue_note_direct with amt=${amt}, mintUrls=${mintUrls.join(', ')}`);
        const res = await issueNoteDirect({
          sats: amt,
          mintUrls,
          p2pkLock: lockResult.lock,
          signAsIssuer,
        });
        addLog('issue_note_direct succeeded!');
        setIssuedNotes([res]);
        setIssuedNote(res);
        await refreshWallet();
      } else {
        const res = await issueNote({
          sats: amt,
          mintUrls,
          strategy,
          p2pkLock: lockResult.lock,
        });
        addLog('issue_note resolved with PendingIssue: ' + JSON.stringify(res));
        setInvoicePayload(res);
        await refreshWallet();
      }
    } catch (e: unknown) {
      addLog('issue_note failed: ' + String(e));
      setError(String(e));
    }
    setLoading(false);
  };

  useEffect(() => {
    if (!invoicePayload || !invoicePayload.tx_id || issuedNote) return;

    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    let isPolling = true;

    const pollStatus = async () => {
      if (!isPolling) return;
      if (isCheckingRef.current) {
        timeoutId = setTimeout(pollStatus, 1000);
        return;
      }
      isCheckingRef.current = true;
      try {
        const res = await checkIssueStatus(invoicePayload.tx_id);
        if (!isPolling) return;
        addLog('check_issue_status returned success!');
        setIssuedNote(res);
        setInvoicePayload(null);
        await refreshWallet();
      } catch (e: unknown) {
        if (!isPolling) return;
        const errMsg = String(e);
        addLog('check_issue_status error: ' + errMsg);

        if (
          errMsg.includes('not paid') ||
          errMsg.includes('Concurrent issuance failed') ||
          errMsg.includes('already spent') ||
          errMsg.includes('timeout')
        ) {
          timeoutId = setTimeout(pollStatus, 2000);
        } else {
          setError('Status check failed. ' + errMsg);
          setLoading(false);
        }
      } finally {
        isCheckingRef.current = false;
      }
    };

    pollStatus();

    return () => {
      isPolling = false;
      clearTimeout(timeoutId);
    };
  }, [invoicePayload, issuedNote, refreshWallet, pollTrigger]);

  const handleCheckStatus = () => {
    if (!invoicePayload) return;
    setLoading(true);
    setError('');
    addLog('Restarting background polling...');
    setPollTrigger((p) => p + 1);
  };

  const cancelInvoice = () => {
    setInvoicePayload(null);
    setError('');
    setDebugLogs([]);
  };

  return {
    sats,
    setSats,
    quantity,
    setQuantity,
    mintUrls,
    setMintUrls,
    strategy,
    setStrategy,
    fundMethod,
    setFundMethod,
    p2pkEnabled,
    setP2pkEnabled,
    signAsIssuer,
    setSignAsIssuer,
    p2pkRecipient,
    setP2pkRecipient,
    p2pkRefundEnabled,
    setP2pkRefundEnabled,
    p2pkLocktimePreset,
    setP2pkLocktimePreset,
    p2pkError: p2pkValidation.error,
    p2pkValid: !p2pkEnabled || (p2pkValidation.lock !== null && !p2pkValidation.error),
    checkingNut11,
    nut11Support,
    unsupportedNut11Mints,
    hasIssuerNostrKey: Boolean(issuerNpub),
    loading,
    invoicePayload,
    setInvoicePayload,
    cancelInvoice,
    issuedNote,
    issuedNotes,
    error,
    setError,
    debugLogs,
    handleIssue,
    handleCheckStatus,
  };
};
