import { useState } from 'react';
import { IssuedNoteSuccess } from '../components/issue/IssuedNoteSuccess';
import { InvoicePaymentPending } from '../components/issue/InvoicePaymentPending';
import { IssueAmountStep } from '../components/issue/IssueAmountStep';
import { IssueMintsStep } from '../components/issue/IssueMintsStep';
import { IssueSummaryStep } from '../components/issue/IssueSummaryStep';
import { IssueLoadingStep } from '../components/issue/IssueLoadingStep';
import { useIssue } from '../hooks/useIssue';

import { WalletPaymentPending } from '../components/issue/WalletPaymentPending';

export const Issue = () => {
  const [step, setStep] = useState<1 | 2 | 3>(1);

  const {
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
    p2pkError,
    p2pkValid,
    checkingNut11,
    nut11Support,
    unsupportedNut11Mints,
    hasIssuerNostrKey,
    loading,
    invoicePayload,
    cancelInvoice,
    issuedNote,
    issuedNotes,
    error,
    setError,
    debugLogs,
    handleIssue,
    handleCheckStatus
  } = useIssue();

  if (issuedNote) {
    return (
      <IssuedNoteSuccess 
        issuedNote={issuedNote}
        issuedNotes={issuedNotes.length > 0 ? issuedNotes : [issuedNote]}
        error={error}
        onError={setError}
      />
    );
  }

  if (invoicePayload) {
    if (fundMethod === 'wallet') {
      return (
        <WalletPaymentPending
          invoicePayload={invoicePayload}
          error={error}
          debugLogs={debugLogs}
        />
      );
    }
    return (
      <InvoicePaymentPending
        invoicePayload={invoicePayload}
        loading={loading}
        onCheckStatus={handleCheckStatus}
        error={error}
        onError={setError}
        debugLogs={debugLogs}
        onCancel={cancelInvoice}
      />
    );
  }

  const isProcessing = loading || (!invoicePayload && !issuedNote && error);

  if (isProcessing && step === 3) {
    return (
      <IssueLoadingStep
        debugLogs={debugLogs}
        error={error}
        onBack={() => setError('')}
      />
    );
  }

  if (step === 1) {
    return (
      <IssueAmountStep
        sats={sats}
        setSats={setSats}
        onNext={() => setStep(2)}
      />
    );
  }

  if (step === 2) {
    return (
      <IssueMintsStep
        mintUrls={mintUrls}
        setMintUrls={setMintUrls}
        onNext={() => setStep(3)}
        onBack={() => setStep(1)}
      />
    );
  }

  return (
    <IssueSummaryStep
      sats={sats}
      quantity={quantity}
      setQuantity={setQuantity}
      mintUrls={mintUrls}
      strategy={strategy}
      setStrategy={setStrategy}
      fundMethod={fundMethod}
      setFundMethod={setFundMethod}
      p2pkEnabled={p2pkEnabled}
      setP2pkEnabled={setP2pkEnabled}
      signAsIssuer={signAsIssuer}
      setSignAsIssuer={setSignAsIssuer}
      p2pkRecipient={p2pkRecipient}
      setP2pkRecipient={setP2pkRecipient}
      p2pkRefundEnabled={p2pkRefundEnabled}
      setP2pkRefundEnabled={setP2pkRefundEnabled}
      p2pkLocktimePreset={p2pkLocktimePreset}
      setP2pkLocktimePreset={setP2pkLocktimePreset}
      p2pkError={p2pkError}
      p2pkValid={p2pkValid}
      checkingNut11={checkingNut11}
      nut11Support={nut11Support}
      unsupportedNut11Mints={unsupportedNut11Mints}
      hasIssuerNostrKey={hasIssuerNostrKey}
      loading={loading}
      onIssue={handleIssue}
      onBack={() => setStep(2)}
    />
  );
};
