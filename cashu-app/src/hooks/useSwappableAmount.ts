import { useCallback, useEffect, useRef, useState } from 'react';
import type { AmountInputMode } from '../components/shared/AmountDisplay';
import { useCurrencyStore } from '../store/currencyStore';
import {
  convertFiatToSats,
  formatCompactFiatEstimate,
  formatFiatInputFromSats,
  sanitizeFiatInput,
} from '../services/currencyService';

export type { AmountInputMode };

export interface UseSwappableAmountOptions {
  satsValue: string;
  onSatsChange: (nextSats: string) => void;
}

export interface UseSwappableAmountResult {
  inputMode: AmountInputMode;
  canSwap: boolean;
  currencyCode: string;
  primaryDisplay: string;
  secondaryDisplay: string | null;
  keypadValue: string;
  allowDecimal: boolean;
  onKeypadChange: (next: string) => void;
  toggleMode: () => void;
}

function formatEditableNumber(raw: string): string {
  if (!raw) return '0';
  const dotIndex = raw.indexOf('.');
  if (dotIndex === -1) {
    const n = Number(raw);
    return Number.isFinite(n) ? n.toLocaleString() : raw;
  }
  const intPart = raw.slice(0, dotIndex);
  const decPart = raw.slice(dotIndex + 1);
  const n = Number(intPart || '0');
  const formattedInt = Number.isFinite(n) ? n.toLocaleString() : intPart || '0';
  return `${formattedInt}.${decPart}`;
}

export function useSwappableAmount({
  satsValue,
  onSatsChange,
}: UseSwappableAmountOptions): UseSwappableAmountResult {
  const preferredCurrency = useCurrencyStore((s) => s.preferredCurrency);
  const rates = useCurrencyStore((s) => s.rates);
  const fetchRates = useCurrencyStore((s) => s.fetchRates);
  const getCurrencyMeta = useCurrencyStore((s) => s.getCurrencyMeta);

  const meta = getCurrencyMeta(preferredCurrency);
  const hasRate =
    preferredCurrency === 'BTC' || Boolean(rates[preferredCurrency] && rates[preferredCurrency] > 0);

  const [inputMode, setInputMode] = useState<AmountInputMode>('sats');
  const [fiatInput, setFiatInput] = useState<string>('');
  const lastEmittedSatsRef = useRef<string | null>(null);
  const prevCurrencyRef = useRef<string>(preferredCurrency);

  useEffect(() => {
    if (preferredCurrency !== 'BTC' && !rates[preferredCurrency]) {
      void fetchRates();
    }
  }, [preferredCurrency, rates, fetchRates]);

  // Keep fiatInput in sync when satsValue is reset/changed externally (e.g. mode switch or quick-pick)
  useEffect(() => {
    if (inputMode !== 'fiat') return;
    if (lastEmittedSatsRef.current === satsValue) {
      lastEmittedSatsRef.current = null;
      return;
    }
    if (!satsValue) {
      setFiatInput('');
      return;
    }
    const parsed = parseInt(satsValue, 10) || 0;
    setFiatInput(formatFiatInputFromSats(parsed, preferredCurrency, rates));
  }, [satsValue, inputMode, preferredCurrency, rates]);

  // If preferred currency changes while in fiat mode, recompute or fall back to sats
  useEffect(() => {
    if (prevCurrencyRef.current === preferredCurrency) return;
    prevCurrencyRef.current = preferredCurrency;
    if (inputMode !== 'fiat') return;
    if (!hasRate) {
      setInputMode('sats');
      setFiatInput('');
      return;
    }
    const parsed = parseInt(satsValue, 10) || 0;
    setFiatInput(formatFiatInputFromSats(parsed, preferredCurrency, rates));
  }, [preferredCurrency, hasRate, inputMode, satsValue, rates]);

  const toggleMode = useCallback(() => {
    if (!hasRate) return;
    setInputMode((prev) => {
      if (prev === 'sats') {
        const parsed = parseInt(satsValue, 10) || 0;
        setFiatInput(formatFiatInputFromSats(parsed, preferredCurrency, rates));
        return 'fiat';
      }
      return 'sats';
    });
  }, [hasRate, satsValue, preferredCurrency, rates]);

  const onKeypadChange = useCallback(
    (next: string) => {
      if (inputMode === 'sats') {
        onSatsChange(next);
        return;
      }
      const sanitized = sanitizeFiatInput(next, meta.decimals);
      setFiatInput(sanitized);
      const numeric = parseFloat(sanitized);
      const nextSats =
        !sanitized || Number.isNaN(numeric) || numeric <= 0
          ? ''
          : String(convertFiatToSats(numeric, preferredCurrency, rates));
      lastEmittedSatsRef.current = nextSats;
      onSatsChange(nextSats);
    },
    [inputMode, meta.decimals, onSatsChange, preferredCurrency, rates]
  );

  const parsedSats = parseInt(satsValue, 10) || 0;
  const fiatEstimate = formatCompactFiatEstimate(parsedSats, preferredCurrency, rates);

  const formattedFiat = formatEditableNumber(fiatInput);
  const fiatPrimary =
    meta.symbol !== meta.code
      ? `${meta.symbol}${formattedFiat}`
      : `${formattedFiat} ${meta.code}`;

  const primaryDisplay = inputMode === 'sats' ? `₿${satsValue || '0'}` : fiatPrimary;
  const secondaryDisplay =
    inputMode === 'sats' ? fiatEstimate : `~₿${parsedSats.toLocaleString()}`;

  return {
    inputMode,
    canSwap: hasRate,
    currencyCode: meta.code,
    primaryDisplay,
    secondaryDisplay,
    keypadValue: inputMode === 'sats' ? satsValue : fiatInput,
    allowDecimal: inputMode === 'fiat' && meta.decimals > 0,
    onKeypadChange,
    toggleMode,
  };
}
