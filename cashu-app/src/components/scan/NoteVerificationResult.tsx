import React, { useState } from 'react';
import {
  AlertTriangle,
  CheckCircle,
  ChevronDown,
  Landmark,
  Loader2,
  Lock,
  RefreshCw,
  ScanLine,
  ShieldCheck,
  WifiOff,
  XCircle,
} from 'lucide-react';
import type { DecodedNoteInfo, NoteVerifyResult } from '../../services/noteNativeAdapter';
import {
  describeLockAuthorization,
  formatLocktimeDate,
  formatPubkeyAsNpub,
  formatShortPubkey,
} from '../../services/noteP2pk';
import { describeSpendStatus } from '../../services/noteVerificationState';
import { resolveIssuerTrust } from '../../services/issuerTrust';
import { useCurrencyStore } from '../../store/currencyStore';
import { useAddressBookStore } from '../../store/addressBookStore';
import { useNostrStore } from '../../store/nostrStore';

interface NoteVerificationResultProps {
  noteInfo: DecodedNoteInfo;
  verified: boolean | null;
  verifyResult: NoteVerifyResult | null;
  loading: boolean;
  checkingOnline?: boolean;
  error: string | null;
  onVerify: () => void;
  onRetryOnlineCheck?: () => void;
  onScanNext?: () => void;
}

export const NoteVerificationResult: React.FC<NoteVerificationResultProps> = ({
  noteInfo,
  verified,
  verifyResult,
  loading,
  checkingOnline = false,
  error,
  onVerify,
  onRetryOnlineCheck,
  onScanNext,
}) => {
  const [showTechnicalDetails, setShowTechnicalDetails] = useState(false);
  const preferredCurrency = useCurrencyStore((s) => s.preferredCurrency);
  const convertSats = useCurrencyStore((s) => s.convert);
  const contacts = useAddressBookStore((s) => s.contacts);
  const addContact = useAddressBookStore((s) => s.addContact);
  const ownNpub = useNostrStore((s) => s.npub);

  const lock = verifyResult?.p2pk_lock ?? noteInfo.p2pk_lock ?? null;
  const lockAuth = lock
    ? describeLockAuthorization(verifyResult?.lock_authorization, lock)
    : null;
  const spendStatus = verifyResult
    ? describeSpendStatus(verifyResult.spend_state, verifyResult.untrusted)
    : null;
  const issuerTrust = verifyResult
    ? resolveIssuerTrust({
        status: verifyResult.issuer_attestation_status,
        issuerPubkey: verifyResult.issuer_pubkey,
        contacts,
        ownPubkeyOrNpub: ownNpub,
      })
    : null;

  const faceValueSats =
    verifyResult?.face_value_sats ?? noteInfo.amount_sats ?? noteInfo.amount ?? 0;
  const fiatConversion = convertSats(faceValueSats);
  const showFiatPrimary =
    preferredCurrency !== 'BTC' && fiatConversion.value > 0;
  const mintCount = verifyResult?.mints?.length ?? 0;

  return (
    <>
      <div className="text-center">
        <div className="mb-2 flex items-center justify-center gap-2 flex-wrap">
          {noteInfo.type === 'public' && (
            <span className="bg-primary/10 text-primary text-[10px] font-bold px-2 py-1 rounded border border-primary/20 text-label-caps font-label-caps">
              VERIFICATION ONLY
            </span>
          )}
          {mintCount > 0 && (
            <span className="inline-flex items-center gap-1 bg-surface-container-highest text-on-surface-variant text-[10px] font-bold px-2 py-1 rounded border border-outline-variant/30 text-label-caps font-label-caps">
              <Landmark size={11} />
              {mintCount} {mintCount === 1 ? 'MINT' : 'MINTS'}
            </span>
          )}
          {lock && (
            <span className="inline-flex items-center gap-1 bg-primary/15 text-primary text-[10px] font-bold px-2 py-1 rounded border border-primary/30 text-label-caps font-label-caps">
              <Lock size={11} />
              P2PK LOCKED
            </span>
          )}
        </div>
        {showFiatPrimary ? (
          <>
            <h2 className="text-headline-lg-mobile font-headline-lg-mobile text-on-surface mb-0.5">
              ≈ {fiatConversion.formatted}
            </h2>
            <div className="text-sm font-mono font-bold text-primary">
              ₿{faceValueSats.toLocaleString()} sats
            </div>
          </>
        ) : (
          <h2 className="text-headline-lg-mobile font-headline-lg-mobile text-on-surface mb-1">
            ₿{faceValueSats.toLocaleString()} sats
          </h2>
        )}
      </div>

      {loading ? (
        <div className="w-full py-4 rounded-2xl bg-surface-container-highest text-on-surface border border-outline-variant/30 flex justify-center items-center gap-2 font-bold">
          <Loader2 className="animate-spin w-5 h-5" />
          <span>Verifying Note Offline...</span>
        </div>
      ) : verified && verifyResult ? (
        <div
          className={`w-full px-4 py-3.5 rounded-2xl border flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 ${
            verifyResult.untrusted
              ? 'bg-primary/10 border-primary/30 text-primary'
              : 'bg-emerald-500/15 border-emerald-500/30 text-emerald-400'
          }`}
        >
          <div className="flex items-start gap-2.5 min-w-0">
            {verifyResult.untrusted ? (
              <AlertTriangle className="w-5 h-5 mt-0.5 flex-shrink-0" />
            ) : (
              <ShieldCheck className="w-5 h-5 mt-0.5 flex-shrink-0" />
            )}
            <div className="text-left min-w-0">
              <div className="font-bold text-sm leading-snug">
                {verifyResult.untrusted
                  ? 'Note Decoded (Keysets Not Cached)'
                  : 'Authentic Note (Verified Offline)'}
              </div>
              <div className="text-xs opacity-85 mt-0.5 leading-snug">
                {verifyResult.untrusted
                  ? 'Waiting for mint keysets to verify DLEQ signatures.'
                  : 'NUT-12 DLEQ proofs and validation hash match.'}
              </div>
            </div>
          </div>
          {onScanNext && (
            <button
              type="button"
              onClick={onScanNext}
              className="w-full sm:w-auto flex-shrink-0 inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl bg-surface-container-highest text-on-surface text-xs font-bold border border-outline-variant/30 hover:border-primary/40 transition-colors cursor-pointer"
            >
              <ScanLine size={14} className="shrink-0" />
              <span>Scan Next</span>
            </button>
          )}
        </div>
      ) : (
        <div className="flex justify-center space-x-2">
          <button
            type="button"
            onClick={onVerify}
            disabled={loading}
            className="w-full font-bold py-4 rounded-2xl transition-all flex justify-center items-center gap-2 cursor-pointer bg-surface-container-highest hover:bg-surface-bright text-on-surface border border-outline-variant/30"
          >
            Verify Cryptographic Proofs
          </button>
        </div>
      )}

      {error && <div className="text-error text-sm mt-2 text-center">{error}</div>}

      {verified && verifyResult && issuerTrust && issuerTrust.tone !== 'none' && (
        <div
          className={`rounded-xl px-4 py-3 border flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 ${
            issuerTrust.tone === 'trusted'
              ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-400'
              : issuerTrust.tone === 'invalid'
              ? 'bg-error/10 border-error/30 text-error'
              : 'bg-primary/10 border-primary/30 text-primary'
          }`}
        >
          <div className="flex items-start gap-2.5 min-w-0">
            {issuerTrust.tone === 'invalid' ? (
              <XCircle className="w-4 h-4 mt-0.5 flex-shrink-0" />
            ) : (
              <ShieldCheck className="w-4 h-4 mt-0.5 flex-shrink-0" />
            )}
            <div className="min-w-0">
              <div className="text-xs font-bold leading-snug break-words">{issuerTrust.headline}</div>
              <div className="text-[11px] opacity-85 mt-0.5 leading-snug">{issuerTrust.detail}</div>
            </div>
          </div>
          {issuerTrust.canTrust && issuerTrust.npub && (
            <button
              type="button"
              onClick={() => {
                addContact({
                  name: `Issuer ${issuerTrust.npub!.slice(0, 10)}`,
                  type: 'lightning',
                  value: issuerTrust.npub!,
                  notes: 'Trusted BitNotes physical note issuer',
                });
              }}
              className="w-full sm:w-auto flex-shrink-0 inline-flex items-center justify-center px-3 py-2 sm:py-1.5 rounded-xl sm:rounded-lg bg-surface-container-highest text-on-surface text-xs sm:text-[11px] font-bold border border-outline-variant/30 hover:border-primary/40 transition-colors cursor-pointer"
            >
              Trust Issuer
            </button>
          )}
        </div>
      )}

      {verified && verifyResult && spendStatus && (
        <div
          className={`rounded-xl px-4 py-3 border flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 ${
            spendStatus.tone === 'success'
              ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-400'
              : spendStatus.tone === 'danger'
              ? 'bg-error/10 border-error/30 text-error'
              : spendStatus.tone === 'warning'
              ? 'bg-amber-500/10 border-amber-500/30 text-amber-400'
              : 'bg-surface-container-lowest border-outline-variant/30 text-on-surface-variant'
          }`}
        >
          <div className="flex items-start gap-2.5 min-w-0">
            {spendStatus.tone === 'checking' ? (
              <Loader2 className="w-4 h-4 mt-0.5 animate-spin flex-shrink-0" />
            ) : spendStatus.tone === 'success' ? (
              <CheckCircle className="w-4 h-4 mt-0.5 flex-shrink-0" />
            ) : spendStatus.tone === 'danger' ? (
              <XCircle className="w-4 h-4 mt-0.5 flex-shrink-0" />
            ) : spendStatus.tone === 'warning' ? (
              <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0" />
            ) : (
              <WifiOff className="w-4 h-4 mt-0.5 flex-shrink-0" />
            )}
            <div className="min-w-0">
              <div className="text-xs font-bold leading-snug">{spendStatus.headline}</div>
              <div className="text-[11px] opacity-85 mt-0.5 leading-snug">{spendStatus.detail}</div>
            </div>
          </div>
          {spendStatus.canRetryOnline && onRetryOnlineCheck && (
            <button
              type="button"
              onClick={onRetryOnlineCheck}
              disabled={checkingOnline}
              className="w-full sm:w-auto flex-shrink-0 inline-flex items-center justify-center gap-1.5 px-3 py-2 sm:py-1.5 rounded-xl sm:rounded-lg bg-surface-container-highest text-on-surface text-xs sm:text-[11px] font-bold border border-outline-variant/30 hover:border-primary/40 transition-colors cursor-pointer disabled:opacity-50"
            >
              <RefreshCw size={12} className={checkingOnline ? 'animate-spin' : ''} />
              <span>Retry</span>
            </button>
          )}
        </div>
      )}

      {verified && verifyResult && (
        <div className="bg-surface-container-lowest rounded-xl border border-outline-variant/30 shadow-inner overflow-hidden">
          {lock && lockAuth && (
            <div className="p-4 border-b border-outline-variant/20 border-dashed space-y-2 text-sm font-label-caps">
              <div className="flex items-center text-on-surface">
                <span className="w-32 text-on-surface-variant flex-shrink-0">Locked To</span>
                <span
                  className="font-mono text-xs truncate"
                  title={formatPubkeyAsNpub(lock.pubkey)}
                >
                  {formatShortPubkey(lock.pubkey)}
                </span>
              </div>
              {lock.locktime ? (
                <div className="flex items-center text-on-surface">
                  <span className="w-32 text-on-surface-variant flex-shrink-0">Refund After</span>
                  <span className="font-mono text-xs">{formatLocktimeDate(lock.locktime)}</span>
                </div>
              ) : null}
              <div
                className={`p-3 rounded-xl border text-xs font-sans ${
                  lockAuth.tone === 'success'
                    ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-400'
                    : lockAuth.tone === 'warning'
                    ? 'bg-amber-500/10 border-amber-500/30 text-amber-400'
                    : 'bg-error/10 border-error/30 text-error'
                }`}
              >
                <div className="font-bold flex items-center gap-1.5">
                  <Lock size={13} />
                  {lockAuth.headline}
                </div>
                <div className="opacity-90 mt-1">{lockAuth.detail}</div>
              </div>
            </div>
          )}

          <button
            type="button"
            onClick={() => setShowTechnicalDetails((prev) => !prev)}
            aria-expanded={showTechnicalDetails}
            className="w-full px-4 py-3 flex items-center justify-between text-xs font-bold text-on-surface-variant hover:text-on-surface transition-colors cursor-pointer"
          >
            <span>
              Technical Details
              {verifyResult.serial_number ? ` · ${verifyResult.serial_number}` : ''}
            </span>
            <ChevronDown
              size={15}
              className={`transition-transform duration-200 ${showTechnicalDetails ? 'rotate-180' : ''}`}
            />
          </button>

          {showTechnicalDetails && (
            <div className="px-4 pb-4 pt-2 border-t border-outline-variant/20 text-sm font-label-caps space-y-3">
              {verifyResult.serial_number && (
                <div className="pb-3 border-b border-outline-variant/20 border-dashed space-y-2">
                  <div className="flex items-center text-on-surface">
                    <span className="w-32 text-on-surface-variant flex-shrink-0">Serial Number</span>
                    <span className="font-mono text-xs">{verifyResult.serial_number}</span>
                  </div>
                  <div className="flex items-center text-on-surface">
                    <span className="w-32 text-on-surface-variant flex-shrink-0">Block height</span>
                    <span className="font-mono text-xs">{verifyResult.block_height}</span>
                  </div>
                  {verifyResult.validation_hash && (
                    <div className="flex items-center text-on-surface">
                      <span className="w-32 text-on-surface-variant flex-shrink-0">Validation hash</span>
                      <span className="font-mono text-xs truncate" title={verifyResult.validation_hash}>
                        {verifyResult.validation_hash.substring(0, 12)}...
                        {verifyResult.validation_hash.substring(verifyResult.validation_hash.length - 10)}
                      </span>
                      <span className="text-emerald-400 ml-auto text-xs font-bold">(MATCHES)</span>
                    </div>
                  )}
                  <div className="flex items-center text-on-surface">
                    <span className="w-32 text-on-surface-variant flex-shrink-0">Key ID(s)</span>
                    <span className="font-mono text-[10px] break-all">
                      {verifyResult.key_ids?.join(', ')}
                    </span>
                  </div>
                </div>
              )}

              <div className="flex items-center text-emerald-400">
                <CheckCircle className="w-4 h-4 mr-2 flex-shrink-0" /> Validation hash perfectly matches data
              </div>
              {verifyResult.proof_total_sats > verifyResult.face_value_sats ? (
                <div className="flex items-start text-emerald-400">
                  <CheckCircle className="w-4 h-4 mr-2 mt-0.5 flex-shrink-0" />
                  <div>
                    Face value safely bounded by proofs
                    <div className="text-on-surface-variant text-xs mt-1">
                      (₿{verifyResult.face_value_sats} face, ₿{verifyResult.proof_total_sats} in proofs)
                    </div>
                  </div>
                </div>
              ) : (
                <div className="flex items-center text-emerald-400">
                  <CheckCircle className="w-4 h-4 mr-2 flex-shrink-0" /> Amount perfectly matches proofs (₿
                  {verifyResult.face_value_sats})
                </div>
              )}
              {verifyResult.untrusted ? (
                <div className="flex items-start text-primary">
                  <AlertTriangle className="w-4 h-4 mr-2 mt-0.5 flex-shrink-0" />
                  <span>Mints not cached yet (DLEQ signatures pending online keyset fetch)</span>
                </div>
              ) : (
                <>
                  <div className="flex items-center text-emerald-400">
                    <CheckCircle className="w-4 h-4 mr-2 flex-shrink-0" /> Cryptographic DLEQ proofs verified
                  </div>
                  <div className="flex items-center text-emerald-400">
                    <CheckCircle className="w-4 h-4 mr-2 flex-shrink-0" /> Blind signatures mathematically valid
                  </div>
                </>
              )}

              <div className="pt-3 mt-3 border-t border-outline-variant/20 border-dashed">
                <div className="text-on-surface-variant mb-2 opacity-70">Associated Mints:</div>
                <div className="space-y-1">
                  {verifyResult.mints.map((m: string) => (
                    <div
                      key={m}
                      className="text-xs text-on-surface break-all opacity-90 pl-2 border-l-2 border-primary/30"
                    >
                      {m}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </>
  );
};
