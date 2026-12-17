import React, { useState } from 'react';
import { Loader2, X } from 'lucide-react';
import { BottomSheet } from '../../components/shared/BottomSheet';
import { AmountDisplay } from '../../components/shared/AmountDisplay';
import { MintBalancePicker } from '../../components/shared/MintBalancePicker';
import { NumberPad } from '../../components/shared/NumberPad';
import { useSwappableAmount } from '../../hooks/useSwappableAmount';
import type { ReceiveQrTab } from './ReceiveFromScreen';

export interface ReceiveAmountSheetProps {
  protocol: ReceiveQrTab;
  mintUrl: string;
  mintBalances: Record<string, number>;
  onSelectMint: (mint: string) => void;
  minSats?: number;
  maxSats?: number;
  creating: boolean;
  onClose: () => void;
  onSubmit: (amountSats: number) => Promise<void> | void;
}

const SHEET_TITLES: Record<ReceiveQrTab, string> = {
  lightning: 'Create Lightning Invoice',
  bitcoin: 'Create Onchain Invoice',
  cashu: 'Create Cashu Invoice',
};

export const ReceiveAmountSheet: React.FC<ReceiveAmountSheetProps> = ({
  protocol,
  mintUrl,
  mintBalances,
  onSelectMint,
  minSats = 1,
  maxSats = 100_000_000,
  creating,
  onClose,
  onSubmit,
}) => {
  const [amount, setAmount] = useState('');
  const swappable = useSwappableAmount({
    satsValue: amount,
    onSatsChange: setAmount,
  });

  const amountSats = parseInt(amount, 10) || 0;
  const belowMin = amountSats > 0 && amountSats < minSats;
  const aboveMax = amountSats > maxSats;
  const canSubmit = amountSats >= minSats && amountSats <= maxSats && !creating;

  const handleConfirm = () => {
    if (!canSubmit) return;
    void onSubmit(amountSats);
  };

  return (
    <BottomSheet
      onClose={onClose}
      aria-label={SHEET_TITLES[protocol]}
      className="receive-amount-sheet bg-surface-container-high/98 backdrop-blur-2xl rounded-t-[2rem] sm:rounded-3xl w-full max-w-md border-t border-x sm:border border-outline-variant/20 shadow-[0_16px_48px_-8px_rgba(0,0,0,0.7)] overflow-hidden flex flex-col relative h-[min(560px,92dvh)] max-h-[94dvh]"
    >
      {({ dragHandleProps, closeButtonProps }) => (
        <div className="receive-amount-sheet-inner flex flex-col flex-1 min-h-0 px-5 pt-3 overflow-y-auto overscroll-contain">
          {/* Drag handle */}
          <div
            {...dragHandleProps}
            className="w-full flex justify-center pt-0.5 pb-1 shrink-0 cursor-grab active:cursor-grabbing"
          >
            <div className="w-11 h-1.5 rounded-full bg-on-surface/25 transition-colors" />
          </div>

          {/* Header */}
          <div className="flex items-center justify-between gap-3 shrink-0">
            <h2 className="text-[17px] font-display-hero font-bold text-on-surface truncate">
              {SHEET_TITLES[protocol]}
            </h2>
            <button
              {...closeButtonProps}
              type="button"
              disabled={creating}
              className="w-8 h-8 rounded-full bg-surface-container-highest hover:bg-surface-bright text-on-surface-variant hover:text-on-surface flex items-center justify-center transition-colors cursor-pointer disabled:opacity-40"
              aria-label="Close"
            >
              <X size={16} />
            </button>
          </div>

          {/* Mint Selector Dropdown */}
          {Object.keys(mintBalances).length > 0 && (
            <div className="shrink-0">
              <MintBalancePicker
                mintUrl={mintUrl}
                balances={mintBalances}
                onSelect={onSelectMint}
                disabled={creating}
              />
            </div>
          )}

          {/* Swappable Amount & Currency Display */}
          <div className="receive-sheet-amount flex flex-col items-center justify-center">
            <AmountDisplay
              amount={amount}
              compact
              primaryDisplay={swappable.primaryDisplay}
              secondaryDisplay={swappable.secondaryDisplay}
              inputMode={swappable.inputMode}
              onToggleCurrency={swappable.canSwap ? swappable.toggleMode : undefined}
              currencyCode={swappable.currencyCode}
            />
            <div className="min-h-[18px] mt-0.5 flex items-center justify-center" aria-live="polite">
              {belowMin ? (
                <p role="alert" className="text-error text-xs text-center">
                  Minimum amount is ₿{minSats.toLocaleString()}
                </p>
              ) : aboveMax ? (
                <p role="alert" className="text-error text-xs text-center">
                  Maximum amount is ₿{maxSats.toLocaleString()}
                </p>
              ) : null}
            </div>
          </div>

          {/* Shared Number Pad */}
          <div className="receive-sheet-keypad" role="group" aria-label="Invoice amount keypad">
            <NumberPad
              value={swappable.keypadValue}
              onChange={swappable.onKeypadChange}
              allowDecimal={swappable.allowDecimal}
              compact
            />
          </div>

          {/* Confirm CTA */}
          <button
            type="button"
            disabled={!canSubmit}
            onClick={handleConfirm}
            className={`btn-gradient w-full shrink-0 min-h-[46px] py-3 rounded-2xl text-on-primary font-display-hero font-bold text-[15px] shadow-lg transition-all duration-200 flex items-center justify-center gap-2 ${
              canSubmit ? 'cursor-pointer hover:opacity-95 active:scale-[0.98]' : 'opacity-45 cursor-not-allowed'
            }`}
          >
            {creating ? (
              <>
                <Loader2 size={18} className="animate-spin" />
                <span>Creating Invoice…</span>
              </>
            ) : (
              <span>Create Invoice</span>
            )}
          </button>
        </div>
      )}
    </BottomSheet>
  );
};
