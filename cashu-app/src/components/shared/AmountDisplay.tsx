import React, { useLayoutEffect, useRef, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { ArrowUpDown } from 'lucide-react';

export type AmountInputMode = 'sats' | 'fiat';

export interface AmountDisplayProps {
  amount: string;
  compact?: boolean;
  primaryDisplay?: string;
  secondaryDisplay?: string | null;
  inputMode?: AmountInputMode;
  onToggleCurrency?: () => void;
  currencyCode?: string;
}

const MIN_FITTED_FONT_PX = 18;
const HORIZONTAL_BREATHING_PX = 8;

export const AmountDisplay: React.FC<AmountDisplayProps> = ({
  amount,
  compact = false,
  primaryDisplay,
  secondaryDisplay,
  inputMode = 'sats',
  onToggleCurrency,
  currencyCode,
}) => {
  const reducedMotion = useReducedMotion();
  const rowRef = useRef<HTMLDivElement>(null);
  const [headingEl, setHeadingEl] = useState<HTMLHeadingElement | null>(null);

  const containerClass = compact
    ? 'w-full flex flex-col items-center justify-center py-2 sm:py-3'
    : 'w-full flex-1 flex flex-col items-center justify-center py-6 md:py-10';

  const labelClass = compact
    ? 'text-label-sm font-label-caps text-on-surface-variant tracking-widest mb-1'
    : 'text-label-caps font-label-caps text-on-surface-variant tracking-widest mb-3';

  const displayText = primaryDisplay ?? `₿${amount || '0'}`;
  const isLong = displayText.length > 7;

  const fontSizeClass = compact
    ? isLong
      ? 'text-[32px] md:text-[38px]'
      : 'text-[42px] md:text-[50px]'
    : isLong
      ? 'text-[40px] md:text-[52px]'
      : 'text-[56px] md:text-[72px]';

  // Auto-fit huge amounts onto a single crisp line without wrapping or overflowing.
  useLayoutEffect(() => {
    const row = rowRef.current;
    const heading = headingEl;
    if (!row || !heading) return;

    const fitText = () => {
      const availableWidth = row.clientWidth - HORIZONTAL_BREATHING_PX;
      if (availableWidth <= 0) return;

      heading.style.fontSize = '';
      const basePx = parseFloat(getComputedStyle(heading).fontSize);
      const naturalWidth = heading.scrollWidth;

      if (basePx > 0 && naturalWidth > availableWidth) {
        const fittedPx = Math.max(
          MIN_FITTED_FONT_PX,
          Math.floor(basePx * (availableWidth / naturalWidth))
        );
        heading.style.fontSize = `${fittedPx}px`;
      }
    };

    fitText();

    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(fitText);
    observer.observe(row);
    return () => observer.disconnect();
  }, [displayText, inputMode, compact, headingEl]);

  const springTransition = reducedMotion
    ? { duration: 0 }
    : { type: 'spring' as const, stiffness: 460, damping: 32, mass: 0.7 };

  const secondaryTransition = reducedMotion
    ? { duration: 0 }
    : { duration: 0.16, ease: [0.22, 1, 0.36, 1] as const };

  const toggleAriaLabel =
    inputMode === 'sats'
      ? `Enter amount in ${currencyCode ?? 'fiat'}`
      : 'Enter amount in sats';

  return (
    <div className={containerClass}>
      <span className={labelClass}>AMOUNT</span>
      <div ref={rowRef} className="w-full flex items-baseline justify-center gap-2 mb-1 overflow-hidden">
        <AnimatePresence mode="wait" initial={false}>
          <motion.h1
            ref={setHeadingEl}
            key={inputMode}
            initial={reducedMotion ? false : { opacity: 0, y: 14, scale: 0.88 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: -12, scale: 0.92 }}
            transition={springTransition}
            className={`font-display-lg text-on-surface tracking-tighter leading-none relative z-10 whitespace-nowrap tabular-nums ${fontSizeClass}`}
          >
            {displayText}
          </motion.h1>
        </AnimatePresence>
      </div>

      {secondaryDisplay && (
        <motion.button
          type="button"
          onClick={onToggleCurrency}
          disabled={!onToggleCurrency}
          whileTap={reducedMotion || !onToggleCurrency ? undefined : { scale: 0.95 }}
          aria-label={toggleAriaLabel}
          data-currency-swap-trigger
          className={`mt-1 max-w-full inline-flex items-center gap-1.5 rounded-full border border-outline-variant/25 bg-surface-container-high/70 px-3 py-0.5 sm:py-1 font-mono font-medium text-on-surface-variant transition-colors ${
            compact ? 'text-[12px] sm:text-[13px]' : 'text-[13px] sm:text-[14px]'
          } ${
            onToggleCurrency
              ? 'cursor-pointer hover:border-primary/40 hover:bg-surface-container-highest hover:text-primary focus-visible:outline-2 focus-visible:outline-primary'
              : 'cursor-default'
          }`}
        >
          <AnimatePresence mode="wait" initial={false}>
            <motion.span
              key={`${inputMode}-${currencyCode ?? ''}`}
              initial={reducedMotion ? false : { opacity: 0, y: -8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: 8 }}
              transition={secondaryTransition}
              className="tabular-nums truncate"
            >
              {secondaryDisplay}
            </motion.span>
          </AnimatePresence>
          {onToggleCurrency && (
            <motion.span
              animate={{ rotate: inputMode === 'fiat' ? 180 : 0 }}
              transition={springTransition}
              className="inline-flex items-center shrink-0 text-primary/80"
              aria-hidden="true"
            >
              <ArrowUpDown size={compact ? 11 : 13} />
            </motion.span>
          )}
        </motion.button>
      )}
    </div>
  );
};
