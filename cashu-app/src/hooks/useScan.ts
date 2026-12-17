import { useEffect, useRef, useState } from 'react';
import { useWalletStore } from '../store/wallet';
import { useNavigate } from 'react-router-dom';
import { parseBitcoinInput } from '../utils/bitcoinValidation';
import { validateLnurlPay } from './useLnurlValidation';
import { isCashuRequest } from '../services/cashuRequests';
import { parseNoteP2pkPubkey } from '../services/noteP2pk';
import { classifySendDestination } from '../services/sendDestination';
import {
  checkNoteSpendState,
  decodeNoteBin,
  redeemNoteDirect,
  redeemNoteLightning,
  saveNoteForLater,
  verifyNoteOffline,
  type DecodedNoteInfo,
  type DirectRedeemOutcome,
  type NoteVerifyResult,
} from '../services/noteNativeAdapter';
import {
  defaultNoteRedeemMethod,
  isStaleVerificationRequest,
  markSpendCheckOffline,
  mergeOnlineSpendCheck,
  type NoteRedeemMethod,
} from '../services/noteVerificationState';

import {
  beginBatchSweepItem,
  classifyDirectRedeemError,
  createBatchSweepState,
  hasScannedHash,
  settleBatchSweepItem,
  type BatchSweepState,
} from '../services/merchantBatchSweep';

export const useScan = () => {
  const [binB64, setBinB64] = useState<string>('');
  const [noteInfo, setNoteInfo] = useState<DecodedNoteInfo | null>(null);
  const [loading, setLoading] = useState(false);
  const [checkingOnline, setCheckingOnline] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [verified, setVerified] = useState<boolean | null>(null);
  const [verifyResult, setVerifyResult] = useState<NoteVerifyResult | null>(null);

  const [invoice, setInvoice] = useState<string>('');
  const [redeeming, setRedeeming] = useState(false);
  const [redeemSuccess, setRedeemSuccess] = useState(false);
  const [redeemOutcome, setRedeemOutcome] = useState<DirectRedeemOutcome | null>(null);
  const [savingForLater, setSavingForLater] = useState(false);
  const [savedForLater, setSavedForLater] = useState(false);

  const [showScanner, setShowScanner] = useState(false);
  const [batchMode, setBatchMode] = useState(false);
  const [batchState, setBatchState] = useState<BatchSweepState>(createBatchSweepState);
  const [batchNotice, setBatchNotice] = useState<string | null>(null);
  const [redeemMethod, setRedeemMethod] = useState<NoteRedeemMethod>(defaultNoteRedeemMethod);
  const verifyGenRef = useRef(0);
  const batchSeenRef = useRef<Set<string>>(new Set());
  const batchRawPayloadsRef = useRef<Set<string>>(new Set());
  const batchRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastBatchPayloadRef = useRef<{ payload: string; at: number } | null>(null);

  const refreshWallet = useWalletStore((s) => s.refreshWallet);
  const navigate = useNavigate();

  const resolveActiveMint = (): string | null => {
    const mintUrls = Object.keys(useWalletStore.getState().mintBalances || {});
    let preferred: string | null = null;
    try {
      preferred = localStorage.getItem('preferred_mint_url');
    } catch {
      preferred = null;
    }
    return preferred && mintUrls.includes(preferred) ? preferred : mintUrls[0] ?? null;
  };

  const scheduleBatchRefresh = () => {
    if (batchRefreshTimerRef.current) {
      clearTimeout(batchRefreshTimerRef.current);
    }
    batchRefreshTimerRef.current = setTimeout(() => {
      batchRefreshTimerRef.current = null;
      void refreshWallet().catch(() => {});
    }, 400);
  };

  useEffect(() => {
    return () => {
      if (batchRefreshTimerRef.current) {
        clearTimeout(batchRefreshTimerRef.current);
        batchRefreshTimerRef.current = null;
        void refreshWallet().catch(() => {});
      }
    };
  }, [refreshWallet]);

  const runOnlineSpendCheck = async (payload: string, gen: number) => {
    setCheckingOnline(true);
    setVerifyResult((prev) => (prev ? { ...prev, spend_state: 'checking' } : prev));
    try {
      const update = await checkNoteSpendState(payload);
      if (isStaleVerificationRequest(verifyGenRef.current, gen)) return;
      setVerifyResult((prev) => mergeOnlineSpendCheck(prev, update));
    } catch {
      if (isStaleVerificationRequest(verifyGenRef.current, gen)) return;
      setVerifyResult((prev) => markSpendCheckOffline(prev));
    } finally {
      if (!isStaleVerificationRequest(verifyGenRef.current, gen)) {
        setCheckingOnline(false);
      }
    }
  };

  const handleDecode = async (base64Payload: string) => {
    if (!base64Payload) return;
    const trimmed = base64Payload.trim();
    const activeMint = resolveActiveMint();

    // Fast-path: classify any payment / receive QR or pasted payload and navigate straight to destination
    const classified = classifySendDestination(trimmed);
    switch (classified.kind) {
      case 'ecash-request':
        navigate('/send-ecash', { state: { mintUrl: activeMint, ecashRequest: classified.request } });
        return;
      case 'incoming-ecash':
        navigate('/receive-ecash', { state: { mintUrl: activeMint, ecashToken: classified.token } });
        return;
      case 'lightning-invoice':
        navigate('/send-bitcoin', {
          state: { mintUrl: activeMint, invoice: classified.invoice, direct: true },
        });
        return;
      case 'onchain':
        navigate('/send-bitcoin', {
          state: {
            mintUrl: activeMint,
            invoice: classified.address,
            amountSats: classified.amountSats ?? undefined,
            direct: true,
          },
        });
        return;
      case 'lightning-address':
      case 'lnurl': {
        const target =
          classified.kind === 'lightning-address' ? classified.address : classified.lnurl;
        setLoading(true);
        const entry = await validateLnurlPay(target);
        setLoading(false);
        if (entry.error) {
          setBinB64(trimmed);
          return;
        }
        navigate('/send-bitcoin', {
          state: { mintUrl: activeMint, invoice: target, direct: true },
        });
        return;
      }
      case 'momo-phone':
        navigate('/cash-out', { state: { mintUrl: activeMint, initialPhone: classified.phone } });
        return;
      case 'nostr-pubkey':
        navigate('/send-ecash', { state: { mintUrl: activeMint, ecashPubkey: classified.pubkey } });
        return;
      default:
        break;
    }

    if (isCashuRequest(trimmed)) {
      navigate('/send-ecash', { state: { mintUrl: activeMint, ecashRequest: trimmed } });
      return;
    }

    const parsed = parseBitcoinInput(trimmed);
    if (parsed.type === 'lightning') {
      navigate('/send-bitcoin', {
        state: { mintUrl: activeMint, invoice: parsed.addressOrInvoice, direct: true },
      });
      return;
    }

    if (parsed.type === 'onchain') {
      navigate('/send-bitcoin', {
        state: {
          mintUrl: activeMint,
          invoice: parsed.addressOrInvoice,
          amountSats: parsed.amountSats ?? undefined,
          direct: true,
        },
      });
      return;
    }

    if (parsed.type === 'lnurl' || parsed.type === 'lnurl-pay') {
      setLoading(true);
      const entry = await validateLnurlPay(parsed.addressOrInvoice);
      setLoading(false);
      if (entry.error) {
        setBinB64(trimmed);
        return;
      }
      navigate('/send-bitcoin', {
        state: { mintUrl: activeMint, invoice: parsed.addressOrInvoice, direct: true },
      });
      return;
    }

    const parsedP2pk = !trimmed.includes('@') ? parseNoteP2pkPubkey(trimmed) : null;
    if (parsedP2pk) {
      navigate('/send-ecash', {
        state: { mintUrl: activeMint, ecashPubkey: parsedP2pk.compressedHex },
      });
      return;
    }

    verifyGenRef.current += 1;
    const gen = verifyGenRef.current;

    setLoading(true);
    setCheckingOnline(false);
    setError(null);
    setVerified(null);
    setVerifyResult(null);
    setNoteInfo(null);
    setRedeemSuccess(false);
    setRedeemOutcome(null);
    setSavedForLater(false);
    setRedeemMethod(defaultNoteRedeemMethod());

    try {
      const verifyPromise = verifyNoteOffline(trimmed).then(
        (value) => ({ ok: true as const, value }),
        (reason: unknown) => ({ ok: false as const, reason }),
      );
      const res = await decodeNoteBin(trimmed);
      if (isStaleVerificationRequest(verifyGenRef.current, gen)) return;
      setNoteInfo(res);
      setBinB64(trimmed);

      const verifySettled = await verifyPromise;
      if (isStaleVerificationRequest(verifyGenRef.current, gen)) return;
      if (!verifySettled.ok) throw verifySettled.reason;
      const offlineRes = verifySettled.value;
      setVerified(Boolean(offlineRes.success));
      setVerifyResult(offlineRes);
      setLoading(false);

      if (offlineRes.success) {
        void runOnlineSpendCheck(trimmed, gen);
      }
    } catch (e: unknown) {
      if (isStaleVerificationRequest(verifyGenRef.current, gen)) return;
      setError(String(e));
      setVerified(false);
      setLoading(false);
    }
  };

  const handleVerify = async () => {
    if (!binB64) return;
    verifyGenRef.current += 1;
    const gen = verifyGenRef.current;
    setLoading(true);
    setError(null);
    try {
      const offlineRes = await verifyNoteOffline(binB64);
      if (isStaleVerificationRequest(verifyGenRef.current, gen)) return;
      setVerified(Boolean(offlineRes.success));
      setVerifyResult(offlineRes);
      setLoading(false);
      if (offlineRes.success) {
        void runOnlineSpendCheck(binB64, gen);
      }
    } catch (e: unknown) {
      if (isStaleVerificationRequest(verifyGenRef.current, gen)) return;
      setError('Verification failed: ' + String(e));
      setVerified(false);
      setLoading(false);
    }
  };

  const handleRetryOnlineCheck = () => {
    if (!binB64 || checkingOnline) return;
    void runOnlineSpendCheck(binB64, verifyGenRef.current);
  };

  const handleResetScan = (openCamera = false) => {
    verifyGenRef.current += 1;
    setBinB64('');
    setNoteInfo(null);
    setVerified(null);
    setVerifyResult(null);
    setError(null);
    setInvoice('');
    setRedeemSuccess(false);
    setRedeemOutcome(null);
    setSavedForLater(false);
    setSavingForLater(false);
    setCheckingOnline(false);
    setLoading(false);
    setRedeemMethod(defaultNoteRedeemMethod());
    setShowScanner(openCamera);
  };

  const handleRedeem = async () => {
    if (redeemMethod === 'lightning' && !invoice) return;
    setRedeeming(true);
    setError(null);
    setRedeemOutcome(null);
    try {
      if (redeemMethod === 'wallet') {
        const outcome = await redeemNoteDirect(binB64);
        setRedeemOutcome(outcome);
        if (outcome.status === 'complete') {
          setRedeemSuccess(true);
        }
      } else {
        await redeemNoteLightning(binB64, invoice.trim());
        setRedeemSuccess(true);
      }
      void refreshWallet().catch(() => {});
    } catch (e: unknown) {
      setError('Redeem failed: ' + String(e));
    }
    setRedeeming(false);
  };

  const handleSaveForLater = async () => {
    if (!binB64 || savingForLater) return;
    setSavingForLater(true);
    setError(null);
    try {
      await saveNoteForLater(binB64);
      setSavedForLater(true);
      void refreshWallet().catch(() => {});
    } catch (e: unknown) {
      setError('Failed to save note: ' + String(e));
    }
    setSavingForLater(false);
  };

  const handleBatchScan = async (rawPayload: string) => {
    const trimmed = rawPayload.trim();
    if (!trimmed) return;
    const now = Date.now();
    if (
      lastBatchPayloadRef.current &&
      lastBatchPayloadRef.current.payload === trimmed &&
      now - lastBatchPayloadRef.current.at < 1500
    ) {
      return;
    }
    lastBatchPayloadRef.current = { payload: trimmed, at: now };
    setBatchNotice(null);

    if (batchRawPayloadsRef.current.has(trimmed)) {
      setBatchNotice('Already scanned in this batch.');
      return;
    }

    try {
      const decoded = await decodeNoteBin(trimmed);
      if (decoded.type !== 'full') {
        setBatchNotice('Public QR scanned — peel the scratch seal and scan the Private QR to sweep.');
        return;
      }

      const hash = decoded.validation_hash || trimmed.slice(0, 24);
      if (batchSeenRef.current.has(hash) || hasScannedHash(batchState, hash)) {
        batchRawPayloadsRef.current.add(trimmed);
        setBatchNotice('Already scanned in this batch.');
        return;
      }
      batchSeenRef.current.add(hash);
      batchRawPayloadsRef.current.add(trimmed);

      const amountSats = decoded.amount_sats ?? decoded.amount ?? decoded.face_value_sats ?? 0;
      const serial =
        decoded.serial ||
        (hash.length >= 12
          ? `${hash.slice(0, 4)}-${hash.slice(4, 8)}-${hash.slice(8, 12)}`.toUpperCase()
          : hash.toUpperCase());

      setBatchState((prev) =>
        beginBatchSweepItem(prev, {
          validationHash: hash,
          serial,
          amountSats,
        }),
      );

      try {
        const outcome = await redeemNoteDirect(trimmed);
        if (outcome.status === 'complete') {
          setBatchState((prev) =>
            settleBatchSweepItem(prev, hash, {
              status: 'claimed',
              creditedSats: outcome.credited_sats,
              remainingSats: 0,
              message: `Claimed ₿${outcome.credited_sats.toLocaleString()}`,
            }),
          );
        } else if (outcome.status === 'partial') {
          setBatchState((prev) =>
            settleBatchSweepItem(prev, hash, {
              status: 'partial',
              creditedSats: outcome.credited_sats,
              remainingSats: outcome.remaining_sats,
              message: `Claimed ₿${outcome.credited_sats.toLocaleString()} · ₿${outcome.remaining_sats.toLocaleString()} pending`,
            }),
          );
        } else {
          setBatchState((prev) =>
            settleBatchSweepItem(prev, hash, {
              status: 'saved_offline',
              creditedSats: 0,
              remainingSats: outcome.remaining_sats || amountSats,
              message: 'Mints offline — queued in History',
            }),
          );
        }
        scheduleBatchRefresh();
      } catch (redeemErr: unknown) {
        const msg = String(redeemErr);
        const kind = classifyDirectRedeemError(msg);
        if (kind === 'offline') {
          try {
            await saveNoteForLater(trimmed);
            setBatchState((prev) =>
              settleBatchSweepItem(prev, hash, {
                status: 'saved_offline',
                creditedSats: 0,
                remainingSats: amountSats,
                message: 'Saved offline — claim later in History',
              }),
            );
            scheduleBatchRefresh();
            return;
          } catch {
            // Fall through to error state below
          }
        }
        setBatchState((prev) =>
          settleBatchSweepItem(prev, hash, {
            status: kind === 'spent' ? 'spent' : 'error',
            creditedSats: 0,
            remainingSats: 0,
            message: kind === 'spent' ? 'Already spent' : msg,
          }),
        );
      }
    } catch {
      setBatchNotice('Not a valid BitNotes physical note QR.');
    }
  };

  const handleToggleBatchMode = () => {
    setBatchMode((prev) => {
      const next = !prev;
      setBatchNotice(null);
      if (next) {
        setShowScanner(true);
      }
      return next;
    });
  };

  const handleClearBatch = () => {
    batchSeenRef.current.clear();
    batchRawPayloadsRef.current.clear();
    lastBatchPayloadRef.current = null;
    setBatchState(createBatchSweepState());
    setBatchNotice(null);
  };

  const handleCloseBatchMode = () => {
    setBatchMode(false);
    setShowScanner(false);
    setBatchNotice(null);
  };

  return {
    binB64,
    setBinB64,
    noteInfo,
    setNoteInfo,
    loading,
    checkingOnline,
    error,
    setError,
    verified,
    verifyResult,
    invoice,
    setInvoice,
    redeeming,
    redeemSuccess,
    redeemOutcome,
    savingForLater,
    savedForLater,
    showScanner,
    setShowScanner,
    batchMode,
    batchState,
    batchNotice,
    redeemMethod,
    setRedeemMethod,
    handleDecode,
    handleVerify,
    handleRetryOnlineCheck,
    handleResetScan,
    handleRedeem,
    handleSaveForLater,
    handleBatchScan,
    handleToggleBatchMode,
    handleClearBatch,
    handleCloseBatchMode,
  };
};
