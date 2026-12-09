import React, { useEffect, useState } from 'react';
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
import {
  getCachedIssuerAddress,
  resolveIssuerLightningAddress,
} from '../../services/issuerDirectory';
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
  const rates = useCurrencyStore((s) => s.rates);
  const fetchRates = useCurrencyStore((s) => s.fetchRates);
  const convertSats = useCurrencyStore((s) => s.convert);

  useEffect(() => {
    if (preferredCurrency !== 'BTC' && !rates[preferredCurrency]) {
      void fetchRates();
    }
  }, [preferredCurrency, rates, fetchRates]);
  const contacts = useAddressBookStore((s) => s.contacts);
  const addContact = useAddressBookStore((s) => s.addContact);
  const ownNpub = useNostrStore((s) => s.npub);
  const ownLightningAddress = useNostrStore((s) => s.lightningAddress);

  const validIssuerPubkey =
    verified && verifyResult?.issuer_attestation_status === 'valid'
      ? verifyResult.issuer_pubkey ?? null
      : null;

  const [resolvedIssuerLn, setResolvedIssuerLn] = useState<string | null>(() =>
    getCachedIssuerAddress(validIssuerPubkey),
  );

  useEffect(() => {
    if (!validIssuerPubkey) {
      setResolvedIssuerLn(null);
      return;
    }

    const cached = getCachedIssuerAddress(validIssuerPubkey);
    setResolvedIssuerLn(cached);
    if (cached) return;

    const controller = new AbortController();
    void resolveIssuerLightningAddress({
      issuerPubkey: validIssuerPubkey,
      contacts,
      signal: controller.signal,
    }).then((address) => {
      if (!controller.signal.aborted && address) {
        setResolvedIssuerLn(address);
      }
    });

    return () => {
      controller.abort();
    };
  }, [validIssuerPubkey, contacts]);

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
        ownLightningAddress,
        resolvedLightningAddress: resolvedIssuerLn,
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
        {(noteInfo.type === 'public' || mintCount > 0 || Boolean(lock)) && (
          <div className="mt-2.5 flex items-center justify-center gap-2 flex-wrap">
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
        )}
      </div>

      {loading ? (
        <div className="w-full py-4 rounded-2xl bg-surface-container-highest text-on-surface border border-outline-variant/30 flex justify-center items-center gap-2 font-bold">
          <Loader2 className="animate-spin w-5 h-5" />
          <span>Verifying Note Offline...</span>
        </div>
      ) : verified && verifyResult ? (
        <ul
          aria-label="Note verification checklist"
          className="w-full divide-y divide-outline-variant/15 border-y border-outline-variant/15"
        >
          {/* 1. Offline cryptographic check */}
          <li className="py-3 flex items-start gap-3">
            {verifyResult.untrusted ? (
              <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0 text-primary" />
            ) : (
              <ShieldCheck className="w-4 h-4 mt-0.5 flex-shrink-0 text-emerald-400" />
            )}
            <div className="text-left min-w-0 flex-1">
              <div
                className={`font-semibold text-sm leading-snug ${
                  verifyResult.untrusted ? 'text-primary' : 'text-on-surface'
                }`}
              >
                {verifyResult.untrusted
                  ? 'Note Decoded (Keysets Not Cached)'
                  : 'Authentic Note (Verified Offline)'}
              </div>
              <div className="text-xs text-on-surface-variant mt-0.5 leading-snug">
                {verifyResult.untrusted
                  ? 'Waiting for mint keysets to verify DLEQ signatures.'
                  : 'NUT-12 DLEQ proofs and validation hash match.'}
              </div>
            </div>
          </li>

          {/* 2. Optional issuer signature check */}
          {issuerTrust && issuerTrust.tone !== 'none' && (
            <li className="py-3 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5">
              <div className="flex items-start gap-3 min-w-0">
                {issuerTrust.tone === 'invalid' ? (
                  <XCircle className="w-4 h-4 mt-0.5 flex-shrink-0 text-error" />
                ) : issuerTrust.tone === 'trusted' ? (
                  <ShieldCheck className="w-4 h-4 mt-0.5 flex-shrink-0 text-emerald-400" />
                ) : (
                  <ShieldCheck className="w-4 h-4 mt-0.5 flex-shrink-0 text-primary" />
                )}
                <div className="text-left min-w-0 flex-1">
                  <div
                    className={`font-semibold text-sm leading-snug break-words ${
                      issuerTrust.tone === 'invalid'
                        ? 'text-error'
                        : 'text-on-surface'
                    }`}
                  >
                    {issuerTrust.headline}
                  </div>
                  <div className="text-xs text-on-surface-variant mt-0.5 leading-snug">
                    {issuerTrust.detail}
                  </div>
                </div>
              </div>
              {issuerTrust.canTrust && issuerTrust.lightningAddress && (
                <button
                  type="button"
                  onClick={() => {
                    const handle =
                      issuerTrust.lightningAddress!.split('@')[0] ??
                      issuerTrust.lightningAddress!;
                    addContact({
                      name: handle,
                      type: 'lightning',
                      value: issuerTrust.lightningAddress!,
                      notes: issuerTrust.npub
                        ? `Trusted BitNotes issuer (${issuerTrust.npub})`
                        : 'Trusted BitNotes physical note issuer',
                    });
                  }}
                  className="self-start sm:self-center ml-7 sm:ml-0 flex-shrink-0 inline-flex items-center justify-center px-3 py-1.5 rounded-lg bg-surface-container-highest text-on-surface text-xs font-bold border border-outline-variant/30 hover:border-primary/40 transition-colors cursor-pointer"
                >
                  Trust Issuer
                </button>
              )}
            </li>
          )}

          {/* 3. Online spend state check */}
          {spendStatus && (
            <li className="py-3 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5">
              <div className="flex items-start gap-3 min-w-0">
                {spendStatus.tone === 'checking' ? (
                  <Loader2 className="w-4 h-4 mt-0.5 animate-spin flex-shrink-0 text-on-surface-variant" />
                ) : spendStatus.tone === 'success' ? (
                  <CheckCircle className="w-4 h-4 mt-0.5 flex-shrink-0 text-emerald-400" />
                ) : spendStatus.tone === 'danger' ? (
                  <XCircle className="w-4 h-4 mt-0.5 flex-shrink-0 text-error" />
                ) : spendStatus.tone === 'warning' ? (
                  <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0 text-amber-400" />
                ) : (
                  <WifiOff className="w-4 h-4 mt-0.5 flex-shrink-0 text-on-surface-variant" />
                )}
                <div className="text-left min-w-0">
                  <div
                    className={`font-semibold text-sm leading-snug ${
                      spendStatus.tone === 'danger'
                        ? 'text-error'
                        : spendStatus.tone === 'warning'
                          ? 'text-amber-400'
                          : 'text-on-surface'
                    }`}
                  >
                    {spendStatus.headline}
                  </div>
                  <div className="text-xs text-on-surface-variant mt-0.5 leading-snug">
                    {spendStatus.detail}
                  </div>
                </div>
              </div>
              {spendStatus.canRetryOnline && onRetryOnlineCheck && (
                <button
                  type="button"
                  onClick={onRetryOnlineCheck}
                  disabled={checkingOnline}
                  className="self-start sm:self-center ml-7 sm:ml-0 flex-shrink-0 inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-surface-container-highest text-on-surface text-xs font-bold border border-outline-variant/30 hover:border-primary/40 transition-colors cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw size={12} className={checkingOnline ? 'animate-spin' : ''} />
                  <span>Retry</span>
                </button>
              )}
            </li>
          )}

          {/* 4. Optional P2PK lock authorization check */}
          {lock && lockAuth && (
            <li className="py-3 flex items-start gap-3">
              {lockAuth.tone === 'success' ? (
                <ShieldCheck className="w-4 h-4 mt-0.5 flex-shrink-0 text-emerald-400" />
              ) : (
                <Lock
                  className={`w-4 h-4 mt-0.5 flex-shrink-0 ${
                    lockAuth.tone === 'warning' ? 'text-amber-400' : 'text-error'
                  }`}
                />
              )}
              <div className="text-left min-w-0 flex-1">
                <div
                  className={`font-semibold text-sm leading-snug ${
                    lockAuth.tone === 'warning'
                      ? 'text-amber-400'
                      : lockAuth.tone === 'error'
                        ? 'text-error'
                        : 'text-on-surface'
                  }`}
                >
                  {lockAuth.headline}
                </div>
                <div className="text-xs text-on-surface-variant mt-0.5 leading-snug">
                  {lockAuth.detail}
                </div>
              </div>
            </li>
          )}
        </ul>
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

      {verified && verifyResult && (
        <div className="w-full rounded-xl border border-outline-variant/20 overflow-hidden">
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
            <div className="px-4 pb-4 pt-2 border-t border-outline-variant/15 text-sm font-label-caps space-y-3">
              {lock && (
                <div className="pb-3 border-b border-outline-variant/20 border-dashed space-y-2">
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
                </div>
              )}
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

      {verified && verifyResult && onScanNext && (
        <button
          type="button"
          onClick={onScanNext}
          className="w-full py-3 rounded-2xl bg-surface-container-highest text-on-surface text-sm font-bold border border-outline-variant/30 hover:border-primary/40 flex items-center justify-center gap-2 transition-colors cursor-pointer"
        >
          <ScanLine size={16} className="shrink-0" />
          <span>Scan Next</span>
        </button>
      )}
    </>
  );
};
