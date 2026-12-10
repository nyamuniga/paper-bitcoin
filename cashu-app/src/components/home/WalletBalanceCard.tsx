import React, { useState, useEffect, useRef, useId, useCallback } from 'react';
import { Link, useNavigate, useLocation } from 'react-router-dom';
import { invoke } from '@tauri-apps/api/core';
import { ArrowDownLeft, ArrowUpRight, ArrowRightLeft, Coins, Bitcoin, Banknote, Phone, Eye, EyeOff } from 'lucide-react';
import { ActionMenuModal } from './ActionMenuModal';
import { WalletMintDropdown } from './WalletMintDropdown';
import { useWalletStore } from '../../store/wallet';
import { useStableBalance } from '../../hooks/useStableBalance';
import { useAnimatedFiatBalance } from '../../hooks/useAnimatedFiatBalance';
import { dollarAmount, dollarFiatValue } from '../../services/transferAmount';
import { balanceTabAfterSwipe, isHorizontalSwipe } from '../../utils/balanceCardGesture';
import type { BalanceTab } from '../../utils/balanceCardGesture';
import { Skeleton } from '../shared/Skeleton';

const balanceSymbolClass = 'text-[#f2a93b] text-[34px] sm:text-[42px] md:text-[48px] font-extrabold leading-none select-none flex-shrink-0';
const usdSymbolClass = 'text-[#ffffff] text-[34px] sm:text-[42px] md:text-[48px] font-extrabold leading-none select-none flex-shrink-0';
const CARD_GAP_PX = 12;
const CARD_PEEK_PX = 22;
const CARD_OFFSET_PX = CARD_GAP_PX + CARD_PEEK_PX; // 34px
const USD_SHIFT_OFFSET_PX = CARD_OFFSET_PX + CARD_PEEK_PX; // 56px

interface HomeRouteState {
  ecashRequest?: string;
  ecashToken?: string;
  lnbcInvoice?: string;
  onchainAmountSats?: number;
}

interface WalletBalanceCardProps {
  balance: number;
  mintBalances?: Record<string, number>;
  isLoading?: boolean;
}

export const WalletBalanceCard: React.FC<WalletBalanceCardProps> = ({ balance, mintBalances, isLoading = false }) => {
  const stable = useStableBalance();
  const balanceTab = useWalletStore((s) => s.balanceView);
  const setBalanceTab = useWalletStore((s) => s.setBalanceView);
  const balanceTabsId = useId();
  const balanceCardRef = useRef<HTMLDivElement>(null);
  const wheelSwipe = useRef({ delta: 0, last: 0, switched: false });
  const swipeStart = useRef<{ x: number; y: number; locked: 'none' | 'horizontal' | 'vertical' } | null>(null);
  const suppressSwipeClick = useRef(0);
  const [dragOffset, setDragOffset] = useState(0);
  const [isDragging, setIsDragging] = useState(false);
  const navigate = useNavigate();
  const location = useLocation();
  const [showReceive, setShowReceive] = useState(false);
  const [showSend, setShowSend] = useState(false);
  const [showMintDropdown, setShowMintDropdown] = useState(false);
  const [isClosingDropdown, setIsClosingDropdown] = useState(false);

  const selectBalanceTab = useCallback(
    (tab: BalanceTab) => {
      setBalanceTab(tab);
      setShowMintDropdown(false);
      setIsClosingDropdown(false);
      setDragOffset(0);
      setIsDragging(false);
    },
    [setBalanceTab],
  );

  const clampDragOffset = useCallback(
    (dx: number) => {
      const cardWidth = balanceCardRef.current?.clientWidth || 320;
      const maxTravel = Math.max(120, cardWidth - USD_SHIFT_OFFSET_PX);
      if (balanceTab === 'btc') {
        if (dx > 0) return Math.min(28, dx * 0.22);
        return Math.max(-maxTravel, dx);
      }
      if (dx < 0) return Math.max(-28, dx * 0.22);
      return Math.min(maxTravel, dx);
    },
    [balanceTab],
  );

  const startBalanceSwipe = (x: number, y: number, target: EventTarget | null) => {
    suppressSwipeClick.current = 0;
    const canStart =
      !showMintDropdown &&
      target instanceof Element &&
      !target.closest('button:not([data-peek-trigger]), a, input, [data-modal]');
    swipeStart.current = canStart ? { x, y, locked: 'none' } : null;
  };

  const moveBalanceSwipe = useCallback(
    (x: number, y: number) => {
      const start = swipeStart.current;
      if (!start) return false;
      const dx = x - start.x;
      const dy = y - start.y;
      if (start.locked === 'none') {
        if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return false;
        if (isHorizontalSwipe(dx, dy, 8)) {
          start.locked = 'horizontal';
          setIsDragging(true);
        } else {
          start.locked = 'vertical';
          setIsDragging(false);
          setDragOffset(0);
          return false;
        }
      }
      if (start.locked === 'horizontal') {
        setDragOffset(clampDragOffset(dx));
        return true;
      }
      return false;
    },
    [clampDragOffset],
  );

  const cancelBalanceSwipe = useCallback(() => {
    swipeStart.current = null;
    setIsDragging(false);
    setDragOffset(0);
  }, []);

  const endBalanceSwipe = (x: number, y: number) => {
    const start = swipeStart.current;
    swipeStart.current = null;
    setIsDragging(false);
    setDragOffset(0);
    if (!start || start.locked === 'vertical') return;
    const dx = x - start.x;
    const dy = y - start.y;
    const next = balanceTabAfterSwipe(balanceTab, dx, dy);
    if (next !== balanceTab) {
      suppressSwipeClick.current = performance.now() + 350;
      selectBalanceTab(next);
    } else if (start.locked === 'horizontal' && Math.abs(dx) > 10) {
      suppressSwipeClick.current = performance.now() + 250;
    }
  };

  useEffect(() => {
    const card = balanceCardRef.current;
    if (!card) return;
    const onTouchMove = (event: TouchEvent) => {
      if (event.touches.length !== 1) {
        cancelBalanceSwipe();
        return;
      }
      const touch = event.touches[0];
      if (touch && moveBalanceSwipe(touch.clientX, touch.clientY) && event.cancelable) {
        event.preventDefault();
      }
    };
    const onWheel = (event: WheelEvent) => {
      if (showMintDropdown || event.ctrlKey || !isHorizontalSwipe(event.deltaX, event.deltaY, 1)) return;
      if (event.cancelable) event.preventDefault();
      const gesture = wheelSwipe.current;
      const now = performance.now();
      const multiplier = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? card.clientWidth : 1;
      const delta = event.deltaX * multiplier;
      if (now - gesture.last > 180 || Math.sign(delta) !== Math.sign(gesture.delta)) {
        gesture.delta = 0;
        gesture.switched = false;
      }
      gesture.last = now;
      gesture.delta += delta;
      if (!gesture.switched && Math.abs(gesture.delta) >= 48) {
        const next = balanceTabAfterSwipe(balanceTab, -gesture.delta, 0);
        if (next !== balanceTab) selectBalanceTab(next);
        gesture.switched = true;
      }
    };
    card.addEventListener('touchmove', onTouchMove, { passive: false });
    card.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      card.removeEventListener('touchmove', onTouchMove);
      card.removeEventListener('wheel', onWheel);
    };
  }, [balanceTab, showMintDropdown, moveBalanceSwipe, cancelBalanceSwipe, selectBalanceTab]);

  const mintUrls = Object.keys(mintBalances || {});
  const [selectedMint, setSelectedMint] = useState<string | null>(() => localStorage.getItem('preferred_mint_url'));
  const activeMint = selectedMint && mintUrls.includes(selectedMint) ? selectedMint : mintUrls.length > 0 ? mintUrls[0] : null;

  const {
    preferredCurrency,
    rates,
    currentMeta,
    isInitialLoadingRate,
    targetFiatValue,
    displayedFiatValue,
    isNumberAnimating,
    formatFiatValue,
  } = useAnimatedFiatBalance(balance);

  const dollarEquivalent = stable.balance === null ? null : dollarFiatValue(stable.balance, preferredCurrency, rates);
  const dollarBalanceLoading = stable.balance === null || Boolean(stable.error);
  const dollarRateLoading = isInitialLoadingRate || dollarBalanceLoading || dollarEquivalent === null;
  const bitcoinRateLoading = isInitialLoadingRate && preferredCurrency !== 'BTC';

  const [hideBalance, setHideBalance] = useState<boolean>(() => localStorage.getItem('hide_balance') === 'true');
  const toggleHideBalance = () => {
    setHideBalance((prev) => {
      const next = !prev;
      localStorage.setItem('hide_balance', String(next));
      window.dispatchEvent(new Event('hide_balance_changed'));
      return next;
    });
  };

  const dollarEquivalentDisplay =
    preferredCurrency === 'USD' && stable.balance !== null
      ? `${dollarAmount(stable.balance)} USD`
      : dollarEquivalent !== null
        ? formatFiatValue(dollarEquivalent)
        : null;

  useEffect(() => {
    if (new URLSearchParams(location.search).has('convert')) {
      navigate('/convert', { replace: true });
    }
  }, [location.search, location.pathname, navigate]);

  useEffect(() => {
    if (location.state && typeof location.state === 'object') {
      const state = location.state as HomeRouteState;
      if (state.ecashRequest) {
        navigate('/send-ecash', { replace: true, state: { mintUrl: activeMint, ecashRequest: state.ecashRequest } });
      } else if (state.ecashToken) {
        navigate('/receive-ecash', { replace: true, state: { mintUrl: activeMint, ecashToken: state.ecashToken } });
      } else if (state.lnbcInvoice) {
        navigate('/send-bitcoin', {
          replace: true,
          state: { mintUrl: activeMint, invoice: state.lnbcInvoice, amountSats: state.onchainAmountSats },
        });
      }
    }
  }, [location, navigate, activeMint]);

  return (
    <section className={`flex flex-col gap-4 md:gap-5 relative ${showMintDropdown ? 'z-30' : 'z-10'}`}>
      <div
        data-wallet-balance-card
        ref={balanceCardRef}
        className="relative -mx-4 px-4 sm:-mx-6 sm:px-6 md:mx-0 md:px-0 overflow-hidden py-1 -my-1 z-10 select-none [--card-inset:18px] sm:[--card-inset:10px] md:[--card-inset:34px]"
        style={{ touchAction: 'pan-y pinch-zoom' }}
        onKeyDown={(event) => {
          if (showMintDropdown) return;
          if (event.key === 'ArrowRight' && balanceTab === 'btc') {
            selectBalanceTab('usd');
          } else if (event.key === 'ArrowLeft' && balanceTab === 'usd') {
            selectBalanceTab('btc');
          }
        }}
        onTouchStart={(event) => {
          const touch = event.touches[0];
          if (event.touches.length === 1 && touch) startBalanceSwipe(touch.clientX, touch.clientY, event.target);
          else cancelBalanceSwipe();
        }}
        onTouchEnd={(event) => {
          const touch = event.changedTouches[0];
          if (touch) endBalanceSwipe(touch.clientX, touch.clientY);
          else cancelBalanceSwipe();
        }}
        onTouchCancel={cancelBalanceSwipe}
        onPointerDown={(event) => {
          if (event.pointerType !== 'touch' && event.button === 0) startBalanceSwipe(event.clientX, event.clientY, event.target);
        }}
        onPointerMove={(event) => {
          if (event.pointerType === 'touch') return;
          if (event.buttons === 0) {
            cancelBalanceSwipe();
            return;
          }
          const isHorizontal = moveBalanceSwipe(event.clientX, event.clientY);
          if (isHorizontal && !event.currentTarget.hasPointerCapture(event.pointerId)) {
            event.currentTarget.setPointerCapture(event.pointerId);
          }
        }}
        onPointerUp={(event) => {
          if (event.pointerType !== 'touch') endBalanceSwipe(event.clientX, event.clientY);
          if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
        }}
        onPointerCancel={cancelBalanceSwipe}
        onPointerLeave={(event) => {
          if (event.pointerType !== 'touch' && !event.currentTarget.hasPointerCapture(event.pointerId)) cancelBalanceSwipe();
        }}
        onClickCapture={(event) => {
          if (performance.now() < suppressSwipeClick.current) {
            event.preventDefault();
            event.stopPropagation();
            suppressSwipeClick.current = 0;
          }
        }}
      >
        <div
          className={`flex items-stretch w-full gap-3 will-change-transform ${isDragging
            ? ''
            : 'transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none'
            }`}
          style={{
            transform:
              balanceTab === 'btc'
                ? `translate3d(${dragOffset}px, 0, 0)`
                : `translate3d(calc(-100% + (var(--card-inset) * 2) - ${CARD_GAP_PX}px + ${dragOffset}px), 0, 0)`,
          }}
        >
          {/* Bitcoin Balance Card */}
          <div
            id={`${balanceTabsId}-btc-panel`}
            data-balance-card="btc"
            aria-hidden={balanceTab !== 'btc' ? undefined : false}
            className={`relative w-[calc(100%-var(--card-inset))] shrink-0 min-h-[195px] sm:min-h-[210px] md:min-h-[225px] p-5 sm:p-6 md:p-7 flex flex-col justify-between gap-3 sm:gap-3.5 bg-[#183626]/90 backdrop-blur-xl rounded-[24px] sm:rounded-[28px] border shadow-[0_12px_32px_rgba(0,0,0,0.45),inset_0_1px_0_rgba(255,255,255,0.08)] overflow-hidden transition-colors duration-300 ${balanceTab === 'btc' ? 'border-[#2b563e]' : 'border-[#35684c]'
              }`}
          >
            {/* Subtle botanical amber highlight along top border (matching tabs) */}
            <div className="absolute inset-x-8 top-0 h-[1px] bg-gradient-to-r from-transparent via-[#f2a93b]/45 to-transparent rounded-full pointer-events-none" />
            {/* Slight ambient glow in bottom-right corner */}
            <div className="absolute -bottom-10 -right-10 w-44 h-44 rounded-full bg-[#f2a93b]/15 blur-3xl pointer-events-none" />
            {balanceTab !== 'btc' && (
              <button
                type="button"
                data-peek-trigger="btc"
                onClick={() => selectBalanceTab('btc')}
                aria-label="Show Bitcoin balance"
                className="absolute inset-0 z-20 rounded-[24px] sm:rounded-[28px] bg-gradient-to-l from-[#f2a93b]/10 via-transparent to-transparent hover:from-[#f2a93b]/18 transition-colors cursor-pointer"
              />
            )}

            <div
              className={`flex items-center justify-between gap-2 w-full transition-all duration-200 ${showMintDropdown && !isClosingDropdown ? 'opacity-25 filter blur-[1px]' : 'opacity-100'
                } ${balanceTab !== 'btc' ? 'pointer-events-none' : ''}`}
            >
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="text-[#a3b5aa] text-[14px] sm:text-[15px] font-medium tracking-tight select-none truncate">
                  Bitcoin Balance
                </span>
                <button
                  type="button"
                  tabIndex={balanceTab === 'btc' ? 0 : -1}
                  onClick={toggleHideBalance}
                  className="text-[#627d70] hover:text-[#f7f4eb] p-1 rounded-full hover:bg-[#12261d] transition-all active:scale-95 cursor-pointer flex-shrink-0"
                  title={hideBalance ? 'Show balance' : 'Hide balance'}
                  aria-label={hideBalance ? 'Show balance' : 'Hide balance'}
                >
                  {hideBalance ? (
                    <EyeOff size={17} className="sm:w-[18px] sm:h-[18px] stroke-[2.25]" />
                  ) : (
                    <Eye size={17} className="sm:w-[18px] sm:h-[18px] stroke-[2.25]" />
                  )}
                </button>
              </div>

              <Link
                to="/convert"
                tabIndex={balanceTab === 'btc' ? 0 : -1}
                title="Convert"
                aria-label="Convert"
                className="w-8 h-8 rounded-full inline-flex items-center justify-center bg-[#12261d] hover:bg-[#183626] border border-[#1e3c2e] text-[#8b9e94] hover:text-primary transition-all active:scale-95 flex-shrink-0"
              >
                <ArrowRightLeft size={16} strokeWidth={2} />
              </Link>
            </div>

            <div className={`w-full flex-1 flex flex-col justify-between gap-6 sm:gap-7 ${balanceTab !== 'btc' ? 'pointer-events-none' : ''}`}>
              {isLoading ? (
                <div className="flex flex-col justify-between flex-1 w-full select-none gap-6 sm:gap-7">
                  <div className="flex flex-col items-start gap-2">
                    <Skeleton className="h-10 sm:h-12 md:h-14 w-44 sm:w-56 md:w-64 rounded-2xl" />
                    <Skeleton className="h-3.5 sm:h-4 w-24 sm:w-28 rounded-md opacity-60" />
                  </div>
                  <Skeleton className="h-8 w-36 sm:w-40 rounded-full opacity-80" />
                </div>
              ) : (
                <>
                  <div
                    className={`relative z-10 flex flex-col items-start gap-1 max-w-full transition-all duration-200 ${showMintDropdown && !isClosingDropdown ? 'opacity-25 filter blur-[1px]' : 'opacity-100'
                      }`}
                  >
                    <div className="flex items-center justify-start gap-0.5 sm:gap-1 min-w-0 max-w-full">
                      <span data-balance-symbol="btc" className={balanceSymbolClass} aria-hidden="true">
                        ₿
                      </span>
                      <span
                        data-balance-amount="btc"
                        role="button"
                        tabIndex={balanceTab === 'btc' ? 0 : -1}
                        onClick={toggleHideBalance}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault();
                            toggleHideBalance();
                          }
                        }}
                        className="text-[#f7f4eb] text-[40px] sm:text-[50px] md:text-[56px] leading-none font-display-hero font-extrabold tracking-tight cursor-pointer select-none truncate"
                        title={hideBalance ? 'Click to show balance' : 'Click to hide balance'}
                      >
                        {hideBalance ? '••••••' : balance.toLocaleString()}
                      </span>
                    </div>
                    {(displayedFiatValue !== null || targetFiatValue > 0 || bitcoinRateLoading || preferredCurrency === 'BTC') && (
                      <span
                        className={`text-[13px] sm:text-[14px] font-medium tracking-tight select-none truncate max-w-full transition-all duration-300 animate-rwf-in ${bitcoinRateLoading
                          ? 'animate-rwf-shimmer'
                          : isNumberAnimating
                            ? 'animate-rwf-updating font-semibold'
                            : 'text-[#8b9e94]'
                          }`}
                        title={bitcoinRateLoading ? 'Refreshing estimated rate...' : undefined}
                      >
                        {hideBalance
                          ? `≈ •••••• ${currentMeta.code}`
                          : displayedFiatValue !== null
                            ? `≈ ${formatFiatValue(displayedFiatValue)}`
                            : targetFiatValue > 0
                              ? `≈ ${formatFiatValue(targetFiatValue)}`
                              : `≈ ••• ${currentMeta.code}`}
                      </span>
                    )}
                  </div>

                  <WalletMintDropdown
                    activeMint={activeMint}
                    mintUrls={mintUrls}
                    mintBalances={mintBalances}
                    hideBalance={hideBalance}
                    open={showMintDropdown}
                    closing={isClosingDropdown}
                    onOpenChange={(open, closing = false) => {
                      setShowMintDropdown(open);
                      setIsClosingDropdown(closing);
                    }}
                    onSelectMint={(mint) => {
                      setSelectedMint(mint);
                      localStorage.setItem('preferred_mint_url', mint);
                      invoke<void>('set_app_default_mint', { mintUrl: mint }).catch(console.error);
                    }}
                  />
                </>
              )}
            </div>
          </div>

          {/* Dollar Balance Card */}
          <div
            id={`${balanceTabsId}-usd-panel`}
            data-balance-card="usd"
            aria-hidden={balanceTab !== 'usd' ? undefined : false}
            className={`relative w-[calc(100%-var(--card-inset))] shrink-0 min-h-[195px] sm:min-h-[210px] md:min-h-[225px] p-5 sm:p-6 md:p-7 flex flex-col justify-between gap-3 sm:gap-3.5 bg-[#163b2b]/90 backdrop-blur-xl rounded-[24px] sm:rounded-[28px] border shadow-[0_12px_32px_rgba(0,0,0,0.45),inset_0_1px_0_rgba(255,255,255,0.08)] overflow-hidden transition-colors duration-300 ${balanceTab === 'usd' ? 'border-[#2d6249]' : 'border-[#377558]'
              }`}
          >
            {/* Subtle emerald highlight along top border (matching tabs) */}
            <div className="absolute inset-x-8 top-0 h-[1px] bg-gradient-to-r from-transparent via-[#34d399]/45 to-transparent rounded-full pointer-events-none" />
            {/* Slight ambient glow in bottom-right corner */}
            <div className="absolute -bottom-10 -right-10 w-44 h-44 rounded-full bg-[#34d399]/15 blur-3xl pointer-events-none" />
            {balanceTab !== 'usd' && (
              <button
                type="button"
                data-peek-trigger="usd"
                onClick={() => selectBalanceTab('usd')}
                aria-label="Show Dollar balance"
                className="absolute inset-0 z-20 rounded-[24px] sm:rounded-[28px] bg-gradient-to-r from-[#34d399]/12 via-transparent to-transparent hover:from-[#34d399]/20 transition-colors cursor-pointer"
              />
            )}

            <div className={`flex items-center justify-between gap-2 w-full ${balanceTab !== 'usd' ? 'pointer-events-none' : ''}`}>
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="text-[#a3b5aa] text-[14px] sm:text-[15px] font-medium tracking-tight select-none truncate">
                  Dollar Balance
                </span>
                <button
                  type="button"
                  tabIndex={balanceTab === 'usd' ? 0 : -1}
                  onClick={toggleHideBalance}
                  className="text-[#627d70] hover:text-[#f7f4eb] p-1 rounded-full hover:bg-[#133225] transition-all active:scale-95 cursor-pointer flex-shrink-0"
                  title={hideBalance ? 'Show balance' : 'Hide balance'}
                  aria-label={hideBalance ? 'Show balance' : 'Hide balance'}
                >
                  {hideBalance ? (
                    <EyeOff size={17} className="sm:w-[18px] sm:h-[18px] stroke-[2.25]" />
                  ) : (
                    <Eye size={17} className="sm:w-[18px] sm:h-[18px] stroke-[2.25]" />
                  )}
                </button>
              </div>

              <Link
                to="/convert"
                tabIndex={balanceTab === 'usd' ? 0 : -1}
                title="Convert"
                aria-label="Convert"
                className="w-8 h-8 rounded-full inline-flex items-center justify-center bg-[#133225] hover:bg-[#183e2e] border border-[#224d3a] text-[#8b9e94] hover:text-[#34d399] transition-all active:scale-95 flex-shrink-0"
              >
                <ArrowRightLeft size={16} strokeWidth={2} />
              </Link>
            </div>

            <div className={`w-full flex-1 flex flex-col justify-between gap-6 sm:gap-7 ${balanceTab !== 'usd' ? 'pointer-events-none' : ''}`}>
              <div className="relative z-10 flex flex-col items-start gap-1 max-w-full">
                <div className="flex items-center justify-start gap-0.5 sm:gap-1 min-w-0 max-w-full">
                  <span data-balance-symbol="usd" className={usdSymbolClass} aria-hidden="true">
                    $
                  </span>
                  <span
                    data-balance-amount="usd"
                    role="button"
                    tabIndex={balanceTab === 'usd' ? 0 : -1}
                    onClick={toggleHideBalance}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        toggleHideBalance();
                      }
                    }}
                    title={hideBalance ? 'Click to show balance' : 'Click to hide balance'}
                    className={`min-w-0 truncate font-display-hero font-extrabold tracking-tight leading-none select-none cursor-pointer text-[40px] sm:text-[50px] md:text-[56px] ${!hideBalance && dollarBalanceLoading ? 'animate-rwf-shimmer' : 'text-[#f7f4eb]'
                      }`}
                    aria-busy={!hideBalance && dollarBalanceLoading}
                  >
                    {hideBalance ? (
                      '••••••'
                    ) : (
                      <>
                        {stable.balance === null ? <span aria-hidden="true">••••</span> : dollarAmount(stable.balance).replace('$', '')}
                        {dollarBalanceLoading && (
                          <span className="sr-only">
                            {stable.balance === null
                              ? 'Loading dollar balance'
                              : 'Refreshing dollar balance; showing last known amount'}
                          </span>
                        )}
                      </>
                    )}
                  </span>
                </div>
                <span
                  data-dollar-equivalent
                  className={`text-[13px] sm:text-[14px] font-medium tracking-tight select-none truncate max-w-full animate-rwf-in ${dollarRateLoading && !hideBalance ? 'animate-rwf-shimmer' : 'text-[#8b9e94]'
                    }`}
                  aria-busy={!hideBalance && dollarRateLoading}
                  title={dollarRateLoading ? 'Refreshing estimated rate…' : `Estimated value in ${currentMeta.code}`}
                >
                  {hideBalance
                    ? `≈ •••••• ${currentMeta.code}`
                    : dollarEquivalentDisplay !== null
                      ? `≈ ${dollarEquivalentDisplay}`
                      : `≈ ••• ${currentMeta.code}`}
                </span>
              </div>

              <span className="text-[#6f887b] text-[12px] font-mono font-semibold tracking-wider uppercase h-[28px] shrink-0 flex items-center select-none">
                USD
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* Action buttons */}
      <div className="flex items-center gap-4 sm:gap-4 mt-4">
        <button
          onClick={() => setShowReceive(true)}
          className="flex-1 h-[48px] sm:h-[54px] rounded-2xl bg-[#0c1b14] hover:bg-[#12261d] border border-[#183325] flex items-center justify-center gap-1.5 sm:gap-2 text-[#f7f4eb] font-display-hero text-[13px] sm:text-[15px] font-bold active:scale-95 transition-all duration-200 cursor-pointer tracking-wide"
        >
          <ArrowDownLeft size={16} className="sm:w-[18px] sm:h-[18px] text-[#f2a93b] stroke-[2.5] flex-shrink-0" />
          <span className="font-bold">Receive</span>
        </button>
        <button
          onClick={() => setShowSend(true)}
          className="flex-1 h-[48px] sm:h-[54px] rounded-2xl bg-[#0c1b14] hover:bg-[#12261d] border border-[#183325] flex items-center justify-center gap-1.5 sm:gap-2 text-[#f7f4eb] font-display-hero text-[13px] sm:text-[15px] font-bold active:scale-95 transition-all duration-200 cursor-pointer tracking-wide"
        >
          <ArrowUpRight size={16} className="sm:w-[18px] sm:h-[18px] text-[#f2a93b] stroke-[2.5] flex-shrink-0" />
          <span className="font-bold">Send</span>
        </button>
      </div>

      {showReceive && (
        <ActionMenuModal
          title="Receive"
          subtitle="Choose how to receive"
          onClose={() => setShowReceive(false)}
          options={[
            {
              label: 'Ecash',
              description: 'Claim an ecash token',
              icon: <Coins size={20} />,
              colorClass: 'bg-primary/20 text-primary',
              onClick: () => {
                if (!activeMint && mintUrls.length === 0) return;
                navigate('/receive-ecash', { state: { mintUrl: activeMint } });
              },
            },
            {
              label: 'Bitcoin',
              description: 'Lightning or on-chain',
              icon: <Bitcoin size={25} />,
              colorClass: 'bg-primary/20 text-primary',
              onClick: () => {
                if (!activeMint && mintUrls.length === 0) return;
                navigate('/receive-bitcoin', { state: { mintUrl: activeMint } });
              },
            },
            {
              label: 'Mobile Money',
              description: 'Top up via MoMo',
              icon: <Phone size={20} />,
              colorClass: 'bg-primary/20 text-primary',
              onClick: () => {
                navigate('/top-up', { state: { mintUrl: activeMint } });
              },
            },
          ]}
        />
      )}

      {showSend && (
        <ActionMenuModal
          title="Send"
          subtitle="Choose how to send"
          onClose={() => setShowSend(false)}
          options={[
            {
              label: 'Paper Note',
              description: 'Print a physical note',
              icon: <Banknote size={22} />,
              colorClass: 'bg-primary/20 text-primary',
              onClick: () => {
                navigate('/issue');
              },
            },
            {
              label: 'Ecash',
              description: 'Instant & private',
              icon: <Coins size={20} />,
              colorClass: 'bg-primary/20 text-primary',
              onClick: () => {
                if (!activeMint && mintUrls.length === 0) return;
                navigate('/send-ecash', { state: { mintUrl: activeMint } });
              },
            },
            {
              label: 'Bitcoin',
              description: 'Lightning or on-chain',
              icon: <Bitcoin size={25} />,
              colorClass: 'bg-primary/20 text-primary',
              onClick: () => {
                if (!activeMint && mintUrls.length === 0) return;
                navigate('/send-bitcoin', { state: { mintUrl: activeMint } });
              },
            },
            {
              label: 'Mobile Money',
              description: 'Withdraw to MoMo',
              icon: <Phone size={20} />,
              colorClass: 'bg-primary/20 text-primary',
              onClick: () => {
                navigate('/cash-out', { state: { mintUrl: activeMint } });
              },
            },
          ]}
        />
      )}
    </section>
  );
};
