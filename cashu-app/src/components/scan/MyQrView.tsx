import React, { useState, useRef } from 'react';
import { Copy, Check, X, Loader2, Edit2 } from 'lucide-react';
import { toast } from 'react-hot-toast';
import { SafeQRCode } from '../shared/SafeQRCode';
import { PrimaryActionButton } from '../shared/PrimaryActionButton';
import { useNostr } from '../../hooks/useNostr';
import { NPUB_DOMAIN } from '../../constants.local';
import { writeClipboardText } from '../../utils/clipboard';

export const MyQrView: React.FC = () => {
  const {
    lightningAddress,
    customUsername,
    claimingUsername,
    claimUsername,
  } = useNostr();

  const [copied, setCopied] = useState(false);
  const [isEditing, setIsEditing] = useState(false);
  const [usernameInput, setUsernameInput] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  const handleCopy = () => {
    if (!lightningAddress) return;
    writeClipboardText(lightningAddress);
    setCopied(true);
    toast.success('Lightning Address copied!');
    setTimeout(() => setCopied(false), 2000);
  };

  const handleClaimUsername = async () => {
    const sanitized = usernameInput.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');

    if (!sanitized) {
      toast.error('Username cannot be empty');
      return;
    }

    if (sanitized.length < 3) {
      toast.error('Username must be at least 3 characters long');
      return;
    }

    if (sanitized.length > 20) {
      toast.error('Username must be at most 20 characters long');
      return;
    }

    const success = await claimUsername(sanitized);
    if (success) {
      setIsEditing(false);
      setUsernameInput('');
    }
  };

  if (!lightningAddress) {
    return (
      <div className="flex flex-col items-center justify-center flex-1 gap-3 py-8 text-center">
        <Loader2 size={24} className="text-primary animate-spin" />
        <p className="text-sm text-on-surface-variant font-medium">Loading your Lightning Address…</p>
      </div>
    );
  }

  return (
    <div className="flex flex-col flex-1 justify-between gap-4 min-h-0">
      <div className="flex flex-col gap-4 flex-1 justify-center min-h-0">
        <p className="text-on-surface-variant text-sm font-medium text-center">
          Share this address to receive Lightning payments directly to your wallet
        </p>

        {/* QR Code Presentation Card */}
        <div className="flex justify-center">
          <div className="qr-presentation-card">
            <div className="qr-presentation-card-inner">
              <SafeQRCode value={lightningAddress} size={200} fallbackText="Use the Copy Address button below" />
            </div>
          </div>
        </div>

        {/* Address with pen on the right & expanding inline username editor */}
        <div className="relative bg-[#101c16] rounded-2xl border border-outline-variant/40 hover:border-primary/40 transition-colors group flex items-center overflow-hidden min-h-[56px]">
          <div
            onClick={handleCopy}
            className="flex-1 min-w-0 py-3.5 pl-4 pr-2 cursor-pointer flex items-center"
            title="Click to copy address"
          >
            <p className="text-on-surface font-mono text-sm break-all select-all group-hover:text-primary transition-colors">
              {lightningAddress}
            </p>
          </div>

          <div className="h-6 w-px bg-outline-variant/30 shrink-0" />

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setIsEditing(true);
              setUsernameInput(customUsername || '');
              setTimeout(() => inputRef.current?.focus(), 150);
            }}
            className="p-3.5 px-4 text-on-surface-variant hover:text-primary hover:bg-surface-bright/50 transition-colors cursor-pointer shrink-0 flex items-center justify-center group/pen"
            title={customUsername ? 'Change username' : 'Claim custom username'}
            aria-label={customUsername ? 'Change username' : 'Claim custom username'}
          >
            <Edit2 size={16} className="text-on-surface-variant group-hover/pen:text-primary transition-colors" />
          </button>

          {/* Expanding dark background from right to left */}
          <div
            className={`absolute inset-y-0 right-0 z-20 flex items-center bg-[#0a1711] border border-primary/50 rounded-2xl transition-all duration-300 ease-out overflow-hidden ${
              isEditing
                ? 'w-full opacity-100 shadow-[0_0_20px_rgba(242,169,59,0.15)]'
                : 'w-0 opacity-0 pointer-events-none border-transparent'
            }`}
          >
            <div className="w-full flex items-center min-w-0">
              <div className="flex-1 min-w-0 flex items-center pl-4 pr-3 py-3">
                <input
                  ref={inputRef}
                  type="text"
                  value={usernameInput}
                  onChange={(e) => setUsernameInput(e.target.value.replace(/[^a-z0-9_-]/gi, '').toLowerCase())}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleClaimUsername();
                    } else if (e.key === 'Escape') {
                      setIsEditing(false);
                      setUsernameInput(customUsername || '');
                    }
                  }}
                  placeholder={customUsername || 'username'}
                  maxLength={20}
                  aria-label="Custom Lightning Address username"
                  className="my-qr-username-input flex-1 min-w-0 bg-transparent text-sm text-on-surface font-mono outline-none focus:outline-none focus-visible:outline-none placeholder:text-on-surface-variant/40"
                />
                <span className="text-on-surface-variant/70 font-mono text-xs pr-1 whitespace-nowrap shrink-0 select-none">
                  @{NPUB_DOMAIN}
                </span>
              </div>

              <div className="h-6 w-px bg-outline-variant/30 shrink-0" />

              <div className="flex items-center gap-2.5 pl-2.5 pr-3 shrink-0">
                <button
                  type="button"
                  onClick={handleClaimUsername}
                  disabled={claimingUsername || usernameInput.length < 3}
                  className="p-2 rounded-xl text-primary hover:bg-white/5 active:scale-95 disabled:opacity-30 transition-all cursor-pointer disabled:cursor-not-allowed flex items-center justify-center"
                  title="Save username"
                  aria-label="Save username"
                >
                  {claimingUsername ? <Loader2 size={16} className="animate-spin" /> : <Check size={16} />}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setIsEditing(false);
                    setUsernameInput(customUsername || '');
                  }}
                  className="p-2 rounded-xl text-on-surface-variant hover:text-on-surface hover:bg-white/5 active:scale-95 transition-all cursor-pointer flex items-center justify-center"
                  title="Close"
                  aria-label="Cancel editing username"
                >
                  <X size={16} />
                </button>
              </div>
            </div>
          </div>
        </div>

        {isEditing && usernameInput.length > 0 && usernameInput.length < 3 && (
          <p className="text-red-400 text-xs px-1 text-center -mt-2">
            Username must be at least 3 characters
          </p>
        )}
      </div>

      <PrimaryActionButton
        type="button"
        onClick={handleCopy}
        aria-label={copied ? 'Address copied' : 'Copy Address'}
        className="w-full flex items-center justify-center gap-2 py-3.5 font-display-hero active:scale-[0.98] transition-all"
      >
        {copied ? <Check size={18} /> : <Copy size={18} />}
        <span>{copied ? 'Copied!' : 'Copy Address'}</span>
      </PrimaryActionButton>
    </div>
  );
};
