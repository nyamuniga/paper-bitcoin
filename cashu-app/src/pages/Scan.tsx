import { useState, useEffect, useId } from 'react';
import { QrCode, ScanLine } from 'lucide-react';
import './Scan.css';
import { ScanNoteForm } from '../components/scan/ScanNoteForm';
import { MyQrView } from '../components/scan/MyQrView';
import { NoteVerificationResult } from '../components/scan/NoteVerificationResult';
import { RedeemNoteForm } from '../components/scan/RedeemNoteForm';
import { PageHeader } from '../components/shared/PageHeader';
import { SlidingSegmentedControl } from '../components/shared/SlidingSegmentedControl';
import { useScan } from '../hooks/useScan';
import { describeLockAuthorization } from '../services/noteP2pk';
import { SovereignStampOverlay, StampPaymentStatus } from '../components/shared/SovereignStampOverlay';
import { FullScreenLoader } from '../components/shared/FullScreenLoader';

type ScanTab = 'my-qr' | 'scan';

export const Scan = () => {
  const [activeTab, setActiveTab] = useState<ScanTab>('scan');
  const scanTabsId = useId();
  const {
    binB64,
    setBinB64,
    noteInfo,
    loading,
    error,
    setError,
    verified,
    verifyResult,
    invoice,
    setInvoice,
    redeeming,
    redeemSuccess,
    showScanner,
    setShowScanner,
    redeemMethod,
    setRedeemMethod,
    handleDecode,
    handleVerify,
    handleRedeem
  } = useScan();

  const [stampStatus, setStampStatus] = useState<StampPaymentStatus | null>(null);
  const [stampError, setStampError] = useState<string | null>(null);

  const handleTabChange = (tab: ScanTab) => {
    setActiveTab(tab);
    if (tab !== 'scan' && showScanner) {
      setShowScanner(false);
    }
  };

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
        title={noteInfo || activeTab === 'scan' ? 'Scan' : 'My QR'}
        subtitle={
          noteInfo || activeTab === 'scan'
            ? 'Scan notes, eCash, Bitcoin, or Lightning'
            : 'Share your address to receive Lightning payments'
        }
      />

      {!noteInfo && (
        <div className="scan-tabs-bar">
          <SlidingSegmentedControl<ScanTab>
            tabListId={scanTabsId}
            ariaLabel="QR mode"
            className="w-full"
            options={[
              { id: 'scan', label: 'Scan', icon: <ScanLine size={15} /> },
              { id: 'my-qr', label: 'My QR', icon: <QrCode size={15} /> },
            ]}
            value={activeTab}
            onChange={handleTabChange}
          />
        </div>
      )}

      <div className={`scan-content ${!noteInfo ? 'scan-entry' : 'scan-results'}`}>
        {!noteInfo ? (
          activeTab === 'my-qr' ? (
            <div
              role="tabpanel"
              id={`${scanTabsId}-my-qr-panel`}
              aria-labelledby={`${scanTabsId}-my-qr`}
              className="flex flex-col flex-1 min-h-0 animate-tab-from-left"
            >
              <MyQrView />
            </div>
          ) : (
            <div
              role="tabpanel"
              id={`${scanTabsId}-scan-panel`}
              aria-labelledby={`${scanTabsId}-scan`}
              className="flex flex-col flex-1 min-h-0 animate-tab-from-right"
            >
              <ScanNoteForm
                showScanner={showScanner}
                setShowScanner={setShowScanner}
                binB64={binB64}
                setBinB64={setBinB64}
                onDecode={handleDecode}
                loading={loading}
                error={error}
              />
            </div>
          )
        ) : (
          <div className="w-full bg-surface-container-high rounded-xl p-6 relative overflow-hidden shadow-[inset_0_1px_0_rgba(255,255,255,0.1)] border border-outline-variant/30 flex flex-col space-y-6">
            <div className="noise-overlay"></div>
            <div className="flex flex-col space-y-6">

              <NoteVerificationResult
                noteInfo={noteInfo}
                verified={verified}
                verifyResult={verifyResult}
                loading={loading}
                error={error}
                onVerify={handleVerify}
              />

              {verified && noteInfo.type === 'full' && !redeemSuccess && (() => {
                const lockAuth = verifyResult?.p2pk_lock
                  ? describeLockAuthorization(verifyResult.lock_authorization, verifyResult.p2pk_lock)
                  : null;
                return (
                  <RedeemNoteForm
                    invoice={invoice}
                    setInvoice={setInvoice}
                    redeeming={redeeming}
                    onRedeem={handleRedeem}
                    noteAmount={noteAmount}
                    redeemMethod={redeemMethod}
                    setRedeemMethod={setRedeemMethod}
                    hasExtraProofs={verifyResult ? verifyResult.proof_total_sats > verifyResult.face_value_sats : false}
                    isSpent={verifyResult?.spend_state === 'spent'}
                    lockBlockedReason={lockAuth && !lockAuth.canRedeem ? lockAuth.detail : null}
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
