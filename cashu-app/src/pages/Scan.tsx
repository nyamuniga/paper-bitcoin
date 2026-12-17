import { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { AlertTriangle, BookmarkCheck, Layers } from 'lucide-react';
import './Scan.css';
import { ScanNoteForm } from '../components/scan/ScanNoteForm';
import { NoteVerificationResult } from '../components/scan/NoteVerificationResult';
import { RedeemNoteForm } from '../components/scan/RedeemNoteForm';
import { BatchSweepTray } from '../components/scan/BatchSweepTray';
import { PageHeader } from '../components/shared/PageHeader';
import { useScan } from '../hooks/useScan';
import { describeLockAuthorization } from '../services/noteP2pk';
import { SovereignStampOverlay, StampPaymentStatus } from '../components/shared/SovereignStampOverlay';
import { FullScreenLoader } from '../components/shared/FullScreenLoader';

export const Scan = () => {
  const navigate = useNavigate();
  const {
    binB64,
    setBinB64,
    noteInfo,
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
    handleCloseBatchMode
  } = useScan();

  const [stampStatus, setStampStatus] = useState<StampPaymentStatus | null>(null);
  const [stampError, setStampError] = useState<string | null>(null);

  useEffect(() => {
    if (redeemSuccess) {
      setStampStatus('success');
    } else if (error) {
      setStampStatus('failed');
      setStampError(error);
    }
  }, [redeemSuccess, error]);

  const handleDismissStamp = () => {
    setStampStatus(null);
    if (error) {
      setError(null);
    }
  };

  const noteAmount =
    typeof noteInfo?.amount_sats === 'number'
      ? noteInfo.amount_sats
      : typeof noteInfo?.amount === 'number'
        ? noteInfo.amount
        : verifyResult?.proof_total_sats ?? 0;

  return (
    <main className="scan-page">
      <PageHeader
        className="scan-page-header"
        sticky={false}
        title="Scan"
        subtitle="Scan notes, Ecash, Bitcoin, or Lightning"
        rightAction={
          !noteInfo ? (
            <button
              type="button"
              onClick={handleToggleBatchMode}
              aria-pressed={batchMode}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-bold border transition-colors cursor-pointer shrink-0 ${
                batchMode
                  ? 'bg-primary text-on-primary border-primary'
                  : 'bg-surface-container-high text-on-surface-variant border-outline-variant/30 hover:text-on-surface'
              }`}
            >
              <Layers size={13} />
              <span>{batchMode ? 'Batch: On' : 'Batch Sweep'}</span>
            </button>
          ) : undefined
        }
      />

      <div className={`scan-content ${!noteInfo ? 'scan-entry' : 'scan-results'}`}>
        {!noteInfo ? (
          <div
            className={`flex flex-col flex-1 min-h-0${batchMode ? ' scan-batch-active' : ''}`}
          >
            <ScanNoteForm
              showScanner={showScanner}
              setShowScanner={setShowScanner}
              keepScannerOpen={batchMode}
              binB64={binB64}
              setBinB64={setBinB64}
              onDecode={batchMode ? handleBatchScan : handleDecode}
              loading={loading}
              error={error}
            />
            {batchMode && (
              <BatchSweepTray
                state={batchState}
                notice={batchNotice}
                onClear={handleClearBatch}
                onDone={handleCloseBatchMode}
              />
            )}
          </div>
        ) : (
          <div className="w-full bg-surface-container-high rounded-xl p-5 sm:p-6 relative overflow-hidden shadow-[inset_0_1px_0_rgba(255,255,255,0.1)] border border-outline-variant/30 flex flex-col space-y-4 sm:space-y-5">
            <div className="noise-overlay"></div>
            <div className="flex flex-col space-y-4 sm:space-y-5">

              <NoteVerificationResult
                noteInfo={noteInfo}
                verified={verified}
                verifyResult={verifyResult}
                loading={loading}
                checkingOnline={checkingOnline}
                error={error}
                onVerify={handleVerify}
                onRetryOnlineCheck={handleRetryOnlineCheck}
                onScanNext={() => handleResetScan(true)}
              />

              {verified && noteInfo.type === 'full' && savedForLater && !redeemSuccess && (
                <div className="pt-4 border-t border-outline-variant/20 mt-4 flex flex-col gap-3">
                  <div className="p-4 rounded-2xl bg-primary/10 border border-primary/30 text-on-surface flex items-start gap-3">
                    <BookmarkCheck className="w-5 h-5 text-primary flex-shrink-0 mt-0.5" />
                    <div className="text-sm">
                      <div className="font-bold">Saved to Redeem Later</div>
                      <p className="text-xs text-on-surface-variant mt-1">
                        Open History when you are back online to claim this note into your wallet balance.
                      </p>
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <button
                      type="button"
                      onClick={() => navigate('/history')}
                      className="py-3.5 rounded-2xl bg-surface-container-highest text-on-surface font-bold text-sm border border-outline-variant/30 cursor-pointer"
                    >
                      Open History
                    </button>
                    <button
                      type="button"
                      onClick={() => handleResetScan(true)}
                      className="py-3.5 rounded-2xl btn-gradient text-on-primary font-bold text-sm cursor-pointer"
                    >
                      Scan Next Note
                    </button>
                  </div>
                </div>
              )}

              {verified && noteInfo.type === 'full' && redeemOutcome && redeemOutcome.status !== 'complete' && !redeemSuccess && (
                <div className="pt-4 border-t border-outline-variant/20 mt-4 flex flex-col gap-3">
                  <div className="p-4 rounded-2xl bg-amber-500/10 border border-amber-500/30 text-on-surface flex items-start gap-3">
                    <AlertTriangle className="w-5 h-5 text-amber-400 flex-shrink-0 mt-0.5" />
                    <div className="text-sm">
                      <div className="font-bold">
                        {redeemOutcome.status === 'partial'
                          ? `Claimed ₿${redeemOutcome.credited_sats.toLocaleString()} (${redeemOutcome.claimed_mints.length} mint${redeemOutcome.claimed_mints.length === 1 ? '' : 's'})`
                          : 'Mints Temporarily Offline'}
                      </div>
                      <p className="text-xs text-on-surface-variant mt-1">
                        ₿{redeemOutcome.remaining_sats.toLocaleString()} across {redeemOutcome.failed_mints.length} offline mint{redeemOutcome.failed_mints.length === 1 ? '' : 's'} has been queued in History and will retry automatically when online.
                      </p>
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <button
                      type="button"
                      onClick={() => navigate('/history')}
                      className="py-3.5 rounded-2xl bg-surface-container-highest text-on-surface font-bold text-sm border border-outline-variant/30 cursor-pointer"
                    >
                      View in History
                    </button>
                    <button
                      type="button"
                      onClick={() => handleResetScan(true)}
                      className="py-3.5 rounded-2xl btn-gradient text-on-primary font-bold text-sm cursor-pointer"
                    >
                      Scan Next Note
                    </button>
                  </div>
                </div>
              )}

              {verified && noteInfo.type === 'full' && !redeemSuccess && !savedForLater && (!redeemOutcome || redeemOutcome.status === 'complete') && (() => {
                const lockAuth = verifyResult?.p2pk_lock
                  ? describeLockAuthorization(verifyResult.lock_authorization, verifyResult.p2pk_lock)
                  : null;
                const isSpent = verifyResult?.spend_state === 'spent';
                const isLockedToOther = Boolean(lockAuth && !lockAuth.canRedeem);
                if (isSpent || isLockedToOther) return null;
                return (
                  <RedeemNoteForm
                    invoice={invoice}
                    setInvoice={setInvoice}
                    redeeming={redeeming}
                    onRedeem={handleRedeem}
                    savingForLater={savingForLater}
                    onSaveForLater={handleSaveForLater}
                    noteAmount={noteAmount}
                    redeemMethod={redeemMethod}
                    setRedeemMethod={setRedeemMethod}
                    hasExtraProofs={verifyResult ? verifyResult.proof_total_sats > verifyResult.face_value_sats : false}
                    isSpent={false}
                    lockBlockedReason={null}
                  />
                );
              })()}

            </div>
          </div>
        )}
      </div>
      {redeeming && (
        <FullScreenLoader title="Redeeming Note..." message="Sweeping note proofs into your wallet..." />
      )}
      <SovereignStampOverlay
        status={stampStatus}
        amountSats={noteAmount}
        title={
          stampStatus === 'success'
            ? 'Note Redeemed'
            : (stampError || '').toLowerCase().includes('already spent') || (stampError || '').toLowerCase().includes('already redeemed')
              ? 'Note Already Redeemed'
              : 'Redemption Failed'
        }
        subtitle={
          stampStatus === 'success'
            ? 'Tokens claimed and balance settled to your wallet.'
            : (stampError || '').toLowerCase().includes('already spent') || (stampError || '').toLowerCase().includes('already redeemed')
              ? 'This physical note has already been claimed by another wallet.'
              : (stampError || 'Failed to redeem note.')
        }
        badgeLabel={
          stampStatus === 'success'
            ? 'Redeemed'
            : (stampError || '').toLowerCase().includes('already spent') || (stampError || '').toLowerCase().includes('already redeemed')
              ? 'Already Spent'
              : 'Failed'
        }
        errorMessage={stampError || undefined}
        onDismiss={handleDismissStamp}
        onRetry={handleRedeem}
      />
    </main>
  );
};
