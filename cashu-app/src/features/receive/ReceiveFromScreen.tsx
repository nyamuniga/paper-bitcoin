import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { invoke } from '@tauri-apps/api/core';
import {
  Check,
  ChevronRight,
  Copy,
  Edit2,
  Loader2,
  Phone,
  Printer,
  ReceiptText,
  RefreshCw,
  Share2,
  X,
} from 'lucide-react';
import { nip19 } from 'nostr-tools';
import { toast } from 'react-hot-toast';
import { PageHeader } from '../../components/shared/PageHeader';
import { PaymentPageLayout } from '../../components/shared/PaymentPageLayout';
import { SafeQRCode } from '../../components/shared/SafeQRCode';
import { IconButton } from '../../components/shared/IconButton';
import { SovereignStampOverlay } from '../../components/shared/SovereignStampOverlay';
import { ReceiveAmountSheet } from './ReceiveAmountSheet';
import {
  getOpenCashuRelays,
  subscribeLightningAddressReceived,
  subscribeOpenCashuReceived,
  subscribeOpenCashuRelays,
  triggerLightningAddressClaim,
  useNostr,
} from '../../hooks/useNostr';
import { useBitcoin } from '../../hooks/useBitcoin';
import { useEcashInvoice } from '../../hooks/useEcashInvoice';
import { useWalletStore } from '../../store/wallet';
import { NPUB_DOMAIN } from '../../constants.local';
import { createOpenCashuRequest } from '../../services/ecashInvoice';
import { DEFAULT_INVOICE_RELAYS } from '../../services/savedEcashInvoices';
import {
  getOnchainSendLimits,
  getStaticBitcoinAddressSpark,
  type OnchainLimits,
} from '../../services/sparkService';
import { formatAddressSnippet } from '../../services/sendDestination';
import { isHorizontalSwipe } from '../../utils/balanceCardGesture';
import { writeClipboardText } from '../../utils/clipboard';
import { saveLightningAddressQr } from '../../utils/lightningQrExport';
import { shareContent } from '../../utils/share';
import './ReceiveFrom.css';

export type ReceiveQrTab = 'lightning' | 'bitcoin' | 'cashu';

export interface ReceiveFromScreenProps {
  mintUrl: string | null;
  onBack: () => void;
}

const QR_TAB_ORDER: readonly ReceiveQrTab[] = ['lightning', 'bitcoin', 'cashu'];
const SWIPE_THRESHOLD_PX = 42;

const PROTOCOL_META: Record<
  ReceiveQrTab,
  { headerTitle: string; headerSubtitle: string; qrTitle: string; dotLabel: string }
> = {
  lightning: {
    headerTitle: 'Receive from Lightning',
    headerSubtitle: 'Instant payments via Lightning address',
    qrTitle: 'Lightning Address',
    dotLabel: 'Lightning',
  },
  bitcoin: {
    headerTitle: 'Receive from Onchain',
    headerSubtitle: 'Deposit Bitcoin to your on-chain address',
    qrTitle: 'Bitcoin Address',
    dotLabel: 'Onchain',
  },
  cashu: {
    headerTitle: 'Receive from Cashu',
    headerSubtitle: 'Private ecash via Cashu payment request',
    qrTitle: 'Cashu Request',
    dotLabel: 'Cashu',
  },
};

interface ActiveLightningInvoice {
  quoteId: string;
  invoice: string;
  amountSats: number;
  mintUrl: string;
}

interface ActiveOnchainInvoice {
  quoteId: string | null;
  address: string;
  bip21Uri: string;
  amountSats: number;
  depositSats: number;
  feeEstimateSats: number | null;
  mintUrl: string;
  priorSuccessIds: ReadonlySet<string>;
}

export const ReceiveFromScreen: React.FC<ReceiveFromScreenProps> = ({ mintUrl: initialMintUrl, onBack }) => {
  const navigate = useNavigate();
  const { npub, lightningAddress, customUsername, claimingUsername, claimUsername } = useNostr();
  const mintBalances = useWalletStore((s) => s.mintBalances);
  const transactions = useWalletStore((s) => s.transactions);
  const mintUrls = useMemo(() => Object.keys(mintBalances), [mintBalances]);

  const [selectedMint, setSelectedMint] = useState<string | null>(() => {
    if (initialMintUrl && mintUrls.includes(initialMintUrl)) return initialMintUrl;
    return initialMintUrl || mintUrls[0] || null;
  });

  useEffect(() => {
    if (!selectedMint && mintUrls.length > 0) {
      setSelectedMint(initialMintUrl && mintUrls.includes(initialMintUrl) ? initialMintUrl : mintUrls[0]);
    } else if (selectedMint && mintUrls.length > 0 && !mintUrls.includes(selectedMint)) {
      setSelectedMint(mintUrls[0]);
    }
  }, [selectedMint, mintUrls, initialMintUrl]);

  const activeMint = selectedMint ?? initialMintUrl ?? null;

  const [activeTab, setActiveTab] = useState<ReceiveQrTab>('lightning');
  const activeIndex = QR_TAB_ORDER.indexOf(activeTab);

  // Per-protocol invoice state (in-place QR transformation)
  const [amountSheetProtocol, setAmountSheetProtocol] = useState<ReceiveQrTab | null>(null);
  const [creatingInvoice, setCreatingInvoice] = useState(false);
  const [onchainLimits, setOnchainLimits] = useState<OnchainLimits | null>(null);
  const [lightningInvoice, setLightningInvoice] = useState<ActiveLightningInvoice | null>(null);
  const [onchainInvoice, setOnchainInvoice] = useState<ActiveOnchainInvoice | null>(null);
  const [receivedStamp, setReceivedStamp] = useState<{ amount: number; subtitle: string } | null>(null);

  const { receiveLightning, receiveOnChain } = useBitcoin(activeMint ?? undefined);

  const handleCashuInvoicePaid = useCallback((amount: number) => {
    setReceivedStamp({
      amount,
      subtitle: 'Ecash claimed and added to your balance.',
    });
  }, []);

  const ecashInvoice = useEcashInvoice(activeMint ?? '', handleCashuInvoicePaid);

  useEffect(() => {
    void getOnchainSendLimits().then(setOnchainLimits).catch(() => { });
  }, []);

  // Watch wallet transactions for settlement of an active Lightning or Onchain invoice
  useEffect(() => {
    if (lightningInvoice) {
      const settled = transactions.find(
        (tx) => tx.id === lightningInvoice.quoteId && tx.status === 'Success',
      );
      if (settled) {
        setReceivedStamp({
          amount: settled.amount ?? lightningInvoice.amountSats,
          subtitle: 'Lightning payment received and added to your balance.',
        });
        setLightningInvoice(null);
      }
    }
  }, [transactions, lightningInvoice]);

  useEffect(() => {
    if (onchainInvoice) {
      const settled = transactions.find((tx) => {
        if (tx.status !== 'Success' || onchainInvoice.priorSuccessIds.has(tx.id)) {
          return false;
        }
        if (onchainInvoice.quoteId && tx.id === onchainInvoice.quoteId) {
          return true;
        }
        if (
          typeof tx.tx_type === 'object' &&
          tx.tx_type !== null &&
          'ReceiveOnchain' in tx.tx_type
        ) {
          const onchain = (tx.tx_type as { ReceiveOnchain?: { address?: string } }).ReceiveOnchain;
          return onchain?.address === onchainInvoice.address;
        }
        return false;
      });
      if (settled) {
        setReceivedStamp({
          amount: settled.amount ?? onchainInvoice.amountSats,
          subtitle: 'Bitcoin deposit confirmed and added to your balance.',
        });
        setOnchainInvoice(null);
      }
    }
  }, [transactions, onchainInvoice]);

  const handleSelectMint = useCallback(
    (nextMint: string) => {
      setSelectedMint(nextMint);
      localStorage.setItem('preferred_mint_url', nextMint);
      invoke<void>('set_app_default_mint', { mintUrl: nextMint }).catch(() => { });
      // Clear active invoices tied to the previous mint
      setLightningInvoice(null);
      setOnchainInvoice(null);
      if (ecashInvoice.invoice) {
        ecashInvoice.newRequest();
      }
    },
    [ecashInvoice],
  );

  // Swipable carousel gesture state (matching WalletBalanceCard)
  const carouselRef = useRef<HTMLDivElement>(null);
  const swipeStart = useRef<{ x: number; y: number; locked: 'none' | 'horizontal' | 'vertical' } | null>(null);
  const wheelSwipe = useRef({ delta: 0, last: 0, switched: false });
  const suppressSwipeClick = useRef(0);
  const [dragOffset, setDragOffset] = useState(0);
  const [isDragging, setIsDragging] = useState(false);

  const [copiedTab, setCopiedTab] = useState<ReceiveQrTab | null>(null);
  const [savingPrint, setSavingPrint] = useState(false);
  const [isEditingUsername, setIsEditingUsername] = useState(false);
  const [usernameInput, setUsernameInput] = useState('');
  const usernameInputRef = useRef<HTMLInputElement>(null);

  const qrBoxRefs = useRef<Record<ReceiveQrTab, HTMLDivElement | null>>({
    lightning: null,
    bitcoin: null,
    cashu: null,
  });

  const [bitcoinAddress, setBitcoinAddress] = useState<string | null>(null);
  const [loadingBitcoin, setLoadingBitcoin] = useState(false);
  const [bitcoinError, setBitcoinError] = useState<string | null>(null);
  const [cashuRelays, setCashuRelays] = useState<string[]>(() => getOpenCashuRelays());

  const selectTab = useCallback((nextTab: ReceiveQrTab) => {
    setActiveTab(nextTab);
    setDragOffset(0);
    setIsDragging(false);
    if (nextTab !== 'lightning') {
      setIsEditingUsername(false);
    }
  }, []);

  const clampDragOffset = useCallback(
    (dx: number) => {
      const width = carouselRef.current?.clientWidth || 320;
      const maxTravel = Math.max(120, width - 56);
      if (activeIndex === 0 && dx > 0) return Math.min(28, dx * 0.22);
      if (activeIndex === QR_TAB_ORDER.length - 1 && dx < 0) return Math.max(-28, dx * 0.22);
      return Math.max(-maxTravel, Math.min(maxTravel, dx));
    },
    [activeIndex],
  );

  const startSwipe = (x: number, y: number, target: EventTarget | null) => {
    suppressSwipeClick.current = 0;
    const canStart =
      !isEditingUsername &&
      target instanceof Element &&
      !target.closest('input, button:not([data-peek-trigger]), a');
    swipeStart.current = canStart ? { x, y, locked: 'none' } : null;
  };

  const moveSwipe = useCallback(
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

  const cancelSwipe = useCallback(() => {
    swipeStart.current = null;
    setIsDragging(false);
    setDragOffset(0);
  }, []);

  const endSwipe = (x: number, y: number) => {
    const start = swipeStart.current;
    swipeStart.current = null;
    setIsDragging(false);
    setDragOffset(0);
    if (!start || start.locked === 'vertical') return;
    const dx = x - start.x;
    const dy = y - start.y;
    if (isHorizontalSwipe(dx, dy, SWIPE_THRESHOLD_PX)) {
      const nextIndex = dx < 0
        ? Math.min(QR_TAB_ORDER.length - 1, activeIndex + 1)
        : Math.max(0, activeIndex - 1);
      if (nextIndex !== activeIndex) {
        suppressSwipeClick.current = performance.now() + 350;
        selectTab(QR_TAB_ORDER[nextIndex]);
        return;
      }
    }
    if (start.locked === 'horizontal' && Math.abs(dx) > 10) {
      suppressSwipeClick.current = performance.now() + 250;
    }
  };

  useEffect(() => {
    const el = carouselRef.current;
    if (!el) return;
    const onTouchMove = (event: TouchEvent) => {
      if (event.touches.length !== 1) {
        cancelSwipe();
        return;
      }
      const touch = event.touches[0];
      if (touch && moveSwipe(touch.clientX, touch.clientY) && event.cancelable) {
        event.preventDefault();
      }
    };
    const onWheel = (event: WheelEvent) => {
      if (isEditingUsername || event.ctrlKey || !isHorizontalSwipe(event.deltaX, event.deltaY, 1)) {
        return;
      }
      if (event.cancelable) event.preventDefault();
      const gesture = wheelSwipe.current;
      const now = performance.now();
      const multiplier = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? el.clientWidth : 1;
      const delta = event.deltaX * multiplier;
      if (now - gesture.last > 180 || Math.sign(delta) !== Math.sign(gesture.delta)) {
        gesture.delta = 0;
        gesture.switched = false;
      }
      gesture.last = now;
      gesture.delta += delta;
      if (!gesture.switched && Math.abs(gesture.delta) >= 48) {
        const nextIndex = gesture.delta > 0
          ? Math.min(QR_TAB_ORDER.length - 1, activeIndex + 1)
          : Math.max(0, activeIndex - 1);
        if (nextIndex !== activeIndex) selectTab(QR_TAB_ORDER[nextIndex]);
        gesture.switched = true;
      }
    };
    el.addEventListener('touchmove', onTouchMove, { passive: false });
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('wheel', onWheel);
    };
  }, [activeIndex, isEditingUsername, moveSwipe, cancelSwipe, selectTab]);

  // Derive a reusable amountless NUT-18 Cashu payment request from wallet Nostr pubkey + active mint
  const cashuRequest = useMemo(() => {
    if (!activeMint || !npub) return null;
    try {
      const decoded = nip19.decode(npub);
      if (decoded.type !== 'npub' || typeof decoded.data !== 'string') return null;
      const relays = cashuRelays.length > 0 ? cashuRelays : DEFAULT_INVOICE_RELAYS;
      return createOpenCashuRequest(activeMint, decoded.data, relays);
    } catch {
      return null;
    }
  }, [activeMint, npub, cashuRelays]);

  // Sync live relay routes and celebrate incoming open Cashu & Lightning Address payments
  useEffect(() => {
    const unsubRelays = subscribeOpenCashuRelays((readyRelays) => {
      if (readyRelays.length > 0) setCashuRelays(readyRelays);
    });
    const unsubReceived = subscribeOpenCashuReceived((amount) => {
      setReceivedStamp({
        amount,
        subtitle: 'Ecash claimed and added to your balance.',
      });
    });
    const unsubLnAddress = subscribeLightningAddressReceived((amount) => {
      setReceivedStamp({
        amount,
        subtitle: 'Lightning payment received and added to your balance.',
      });
    });
    return () => {
      unsubRelays();
      unsubReceived();
      unsubLnAddress();
    };
  }, []);

  // Fast-poll Lightning Address claims (every 2.5s) while user is displaying their static LN QR
  useEffect(() => {
    if (activeTab !== 'lightning' || lightningInvoice) return;
    const interval = setInterval(() => {
      if (typeof document === 'undefined' || !document.hidden) {
        void triggerLightningAddressClaim();
      }
    }, 2500);
    return () => clearInterval(interval);
  }, [activeTab, lightningInvoice]);

  // Pre-fetch static Bitcoin address on mount so the peeking Onchain QR is ready immediately
  const loadBitcoinAddress = useCallback(async () => {
    setLoadingBitcoin(true);
    setBitcoinError(null);
    try {
      const address = await getStaticBitcoinAddressSpark();
      setBitcoinAddress(address);
    } catch (err: unknown) {
      setBitcoinError(err instanceof Error ? err.message : 'Unable to load Bitcoin address');
    } finally {
      setLoadingBitcoin(false);
    }
  }, []);

  useEffect(() => {
    if (!bitcoinAddress && !loadingBitcoin && !bitcoinError) {
      void loadBitcoinAddress();
    }
  }, [bitcoinAddress, loadingBitcoin, bitcoinError, loadBitcoinAddress]);

  const activeCashuInvoiceQr =
    ecashInvoice.invoice && !ecashInvoice.paid
      ? ecashInvoice.qrReady
        ? ecashInvoice.invoice.qr
        : null
      : null;

  const hasActiveInvoice: Record<ReceiveQrTab, boolean> = {
    lightning: Boolean(lightningInvoice),
    bitcoin: Boolean(onchainInvoice),
    cashu: Boolean(ecashInvoice.invoice && !ecashInvoice.paid),
  };

  const tabValues: Record<ReceiveQrTab, string | null> = {
    lightning: lightningInvoice ? lightningInvoice.invoice : lightningAddress,
    bitcoin: onchainInvoice ? onchainInvoice.bip21Uri : bitcoinAddress,
    cashu: hasActiveInvoice.cashu ? activeCashuInvoiceQr : cashuRequest,
  };

  const activeMeta = PROTOCOL_META[activeTab];
  const activeValue = tabValues[activeTab];
  const activeIsInvoice = hasActiveInvoice[activeTab];
  const activeTitle = activeIsInvoice
    ? activeTab === 'lightning'
      ? 'Lightning Invoice'
      : activeTab === 'bitcoin'
        ? 'Bitcoin Invoice'
        : 'Cashu Invoice'
    : activeMeta.qrTitle;
  const isCopied = copiedTab === activeTab;
  const activeDisplayText = activeValue
    ? activeTab === 'lightning' && !lightningInvoice
      ? activeValue
      : formatAddressSnippet(activeValue, 16, 10)
    : activeTab === 'cashu' && hasActiveInvoice.cashu
      ? 'Connecting payment inbox…'
      : 'Loading…';

  const activeInvoiceSummary = useMemo(() => {
    if (activeTab === 'lightning' && lightningInvoice) {
      return {
        amountSats: lightningInvoice.amountSats,
        detail: 'Waiting for payment…',
      };
    }
    if (activeTab === 'bitcoin' && onchainInvoice) {
      return {
        amountSats: onchainInvoice.amountSats,
        detail:
          onchainInvoice.feeEstimateSats !== null
            ? `Est. fee ≈ ₿${onchainInvoice.feeEstimateSats.toLocaleString()}`
            : 'Waiting for deposit…',
      };
    }
    if (activeTab === 'cashu' && ecashInvoice.invoice && !ecashInvoice.paid) {
      return {
        amountSats: ecashInvoice.invoice.amount,
        detail: ecashInvoice.claiming
          ? 'Claiming payment…'
          : ecashInvoice.qrReady
            ? 'Waiting for payment…'
            : 'Connecting relays…',
      };
    }
    return null;
  }, [activeTab, lightningInvoice, onchainInvoice, ecashInvoice.invoice, ecashInvoice.paid, ecashInvoice.claiming, ecashInvoice.qrReady]);

  const handleClearActiveInvoice = () => {
    if (activeTab === 'lightning') {
      setLightningInvoice(null);
    } else if (activeTab === 'bitcoin') {
      setOnchainInvoice(null);
    } else if (activeTab === 'cashu') {
      ecashInvoice.newRequest();
    }
  };

  const handleCopyTab = async (tab: ReceiveQrTab) => {
    const val = tabValues[tab];
    if (!val) return;
    try {
      await writeClipboardText(val);
      setCopiedTab(tab);
      toast.success(`${PROTOCOL_META[tab].qrTitle} copied!`);
      setTimeout(() => {
        setCopiedTab((prev) => (prev === tab ? null : prev));
      }, 2000);
    } catch {
      toast.error('Failed to copy');
    }
  };

  const handleShareActive = async () => {
    if (!activeValue) return;
    try {
      const outcome = await shareContent({
        title: `BitNotes ${activeTitle}`,
        text: activeValue,
      });
      if (outcome === 'copied') {
        setCopiedTab(activeTab);
        toast.success(`${activeTitle} copied to share!`);
        setTimeout(() => {
          setCopiedTab((prev) => (prev === activeTab ? null : prev));
        }, 2000);
      }
    } catch {
      toast.error('Failed to share');
    }
  };

  const handlePrintActive = async () => {
    if (!activeValue || savingPrint) return;
    const svgElement = qrBoxRefs.current[activeTab]?.querySelector('svg');
    if (!svgElement) {
      toast.error('QR code is not ready to save');
      return;
    }
    setSavingPrint(true);
    try {
      const label =
        activeTab === 'lightning'
          ? activeValue
          : formatAddressSnippet(activeValue, 16, 12);
      const result = await saveLightningAddressQr(label, svgElement);
      if (result.status === 'saved') {
        toast.success(`${activeTitle} QR saved to Downloads!`);
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      toast.error(`Failed to save QR: ${message}`);
    } finally {
      setSavingPrint(false);
    }
  };

  const handleToggleEditUsername = () => {
    if (isEditingUsername) {
      setIsEditingUsername(false);
      setUsernameInput(customUsername || '');
      return;
    }
    setIsEditingUsername(true);
    setUsernameInput(customUsername || '');
    setTimeout(() => usernameInputRef.current?.focus(), 120);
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
      setIsEditingUsername(false);
      setUsernameInput('');
    }
  };

  const handleCreateInvoice = () => {
    if (!activeMint) {
      toast.error('Select a mint first');
      return;
    }
    setIsEditingUsername(false);
    setAmountSheetProtocol(activeTab);
  };

  const handleSubmitInvoiceAmount = async (amountSats: number) => {
    if (!amountSheetProtocol || !activeMint || creatingInvoice) return;
    setCreatingInvoice(true);
    try {
      if (amountSheetProtocol === 'lightning') {
        const res = await receiveLightning(amountSats, activeMint);
        if (res) {
          setLightningInvoice({
            quoteId: res.quoteId,
            invoice: res.receiveInvoice,
            amountSats,
            mintUrl: activeMint,
          });
          setAmountSheetProtocol(null);
        }
      } else if (amountSheetProtocol === 'bitcoin') {
        const priorSuccessIds = new Set(
          useWalletStore
            .getState()
            .transactions.filter((tx) => tx.status === 'Success')
            .map((tx) => tx.id),
        );
        const res = await receiveOnChain(amountSats, activeMint);
        if (res) {
          const depositSats = res.amountSats || amountSats;
          const bip21Uri = `bitcoin:${res.boardingAddress}?amount=${(depositSats / 100_000_000).toFixed(8)}`;
          setOnchainInvoice({
            quoteId: res.quoteId ?? null,
            address: res.boardingAddress,
            bip21Uri,
            amountSats,
            depositSats,
            feeEstimateSats: res.estimatedFeeSats ?? null,
            mintUrl: activeMint,
            priorSuccessIds,
          });
          setAmountSheetProtocol(null);
        }
      } else if (amountSheetProtocol === 'cashu') {
        await ecashInvoice.create(amountSats, '');
        setAmountSheetProtocol(null);
      }
    } finally {
      setCreatingInvoice(false);
    }
  };

  const goToMobileMoney = () => {
    navigate('/top-up', {
      state: { mintUrl: activeMint },
    });
  };

  return (
    <>
      <PaymentPageLayout
        className="receive-from-page"
        bodyClassName="receive-from-body"
        bodyLabel="Receive funds"
        header={
          <PageHeader
            title={activeMeta.headerTitle}
            subtitle={activeMeta.headerSubtitle}
            sticky={false}
            className="receive-from-header"
            onBack={onBack}
          />
        }
      >
        {/* Swipable QR Carousel (matching WalletBalanceCard swipe & peek style) */}
        <section aria-label={activeTitle} className="flex flex-col gap-3 shrink-0">
          <div
            ref={carouselRef}
            className="receive-from-qr-carousel"
            onKeyDown={(event) => {
              if (isEditingUsername) return;
              if (event.key === 'ArrowRight' && activeIndex < QR_TAB_ORDER.length - 1) {
                selectTab(QR_TAB_ORDER[activeIndex + 1]);
              } else if (event.key === 'ArrowLeft' && activeIndex > 0) {
                selectTab(QR_TAB_ORDER[activeIndex - 1]);
              }
            }}
            onTouchStart={(event) => {
              const touch = event.touches[0];
              if (event.touches.length === 1 && touch) {
                startSwipe(touch.clientX, touch.clientY, event.target);
              } else {
                cancelSwipe();
              }
            }}
            onTouchEnd={(event) => {
              const touch = event.changedTouches[0];
              if (touch) endSwipe(touch.clientX, touch.clientY);
              else cancelSwipe();
            }}
            onTouchCancel={cancelSwipe}
            onPointerDown={(event) => {
              if (event.pointerType !== 'touch' && event.button === 0) {
                startSwipe(event.clientX, event.clientY, event.target);
              }
            }}
            onPointerMove={(event) => {
              if (event.pointerType === 'touch') return;
              if (event.buttons === 0) {
                cancelSwipe();
                return;
              }
              const horizontal = moveSwipe(event.clientX, event.clientY);
              if (horizontal && !event.currentTarget.hasPointerCapture(event.pointerId)) {
                event.currentTarget.setPointerCapture(event.pointerId);
              }
            }}
            onPointerUp={(event) => {
              if (event.pointerType !== 'touch') endSwipe(event.clientX, event.clientY);
              if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                event.currentTarget.releasePointerCapture(event.pointerId);
              }
            }}
            onPointerCancel={cancelSwipe}
            onPointerLeave={(event) => {
              if (
                event.pointerType !== 'touch' &&
                !event.currentTarget.hasPointerCapture(event.pointerId)
              ) {
                cancelSwipe();
              }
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
              className={`receive-from-qr-track ${isDragging
                ? ''
                : 'transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none'
                }`}
              style={{
                transform: `translate3d(calc(50% - (var(--qr-card-size) / 2) - ${activeIndex} * (var(--qr-card-size) + var(--qr-gap)) + ${dragOffset}px), 0, 0)`,
              }}
            >
              {QR_TAB_ORDER.map((tab) => {
                const isActive = tab === activeTab;
                const value = tabValues[tab];
                const title = PROTOCOL_META[tab].qrTitle;
                const tabCopied = copiedTab === tab;

                return (
                  <div
                    key={tab}
                    aria-hidden={!isActive ? true : undefined}
                    className={`receive-from-qr-slide ${!isActive ? 'receive-from-qr-slide--inactive' : ''}`}
                  >
                    {!isActive && (
                      <button
                        type="button"
                        data-peek-trigger={tab}
                        onClick={() => selectTab(tab)}
                        aria-label={`Show ${title}`}
                        className="absolute inset-0 z-20 cursor-pointer bg-transparent border-0 rounded-[22px]"
                      />
                    )}

                    <div
                      ref={(node) => {
                        qrBoxRefs.current[tab] = node;
                      }}
                      className={`receive-from-qr-box ${!isActive ? 'pointer-events-none' : ''}`}
                      onClick={() => {
                        if (isActive && value) void handleCopyTab(tab);
                      }}
                      role={isActive && value ? 'button' : undefined}
                      tabIndex={isActive && value ? 0 : -1}
                      aria-label={isActive && value ? `Copy ${title}` : undefined}
                      onKeyDown={(e) => {
                        if (isActive && value && (e.key === 'Enter' || e.key === ' ')) {
                          e.preventDefault();
                          void handleCopyTab(tab);
                        }
                      }}
                    >
                      {tab === 'bitcoin' && loadingBitcoin ? (
                        <div className="flex flex-col items-center justify-center gap-2.5 text-center px-3">
                          <Loader2 size={28} className="text-primary animate-spin" />
                          <span className="text-xs font-medium text-neutral-600">
                            Loading Bitcoin address…
                          </span>
                        </div>
                      ) : tab === 'bitcoin' && bitcoinError ? (
                        <div className="flex flex-col items-center justify-center gap-2.5 text-center px-3">
                          <p className="text-xs font-medium text-red-600">{bitcoinError}</p>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void loadBitcoinAddress();
                            }}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-neutral-900 text-white text-xs font-semibold cursor-pointer"
                          >
                            <RefreshCw size={13} />
                            Retry
                          </button>
                        </div>
                      ) : value ? (
                        <>
                          <SafeQRCode
                            value={value}
                            size={196}
                            variant="styled"
                            logo={tab}
                            bgColor="#ffffff"
                            className="w-full h-full"
                            fallbackText={`Use Copy below for your ${title}`}
                          />
                          {tabCopied && (
                            <div className="absolute inset-0 bg-black/80 rounded-[22px] flex flex-col items-center justify-center text-emerald-400 gap-1.5 backdrop-blur-[2px]">
                              <Check size={28} className="stroke-[2.5]" />
                              <span className="text-xs font-bold font-mono tracking-wide">
                                Copied!
                              </span>
                            </div>
                          )}
                        </>
                      ) : (
                        <div className="flex flex-col items-center justify-center gap-2.5 text-center px-3">
                          <Loader2 size={26} className="text-primary animate-spin" />
                          <span className="text-xs font-medium text-neutral-600">
                            Preparing {title}…
                          </span>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Swipe indicator dots */}
          <div className="receive-from-dots" role="tablist" aria-label="Receive protocol">
            {QR_TAB_ORDER.map((tab) => {
              const isSelected = tab === activeTab;
              return (
                <button
                  key={tab}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  aria-label={PROTOCOL_META[tab].dotLabel}
                  onClick={() => selectTab(tab)}
                  className={`receive-from-dot ${isSelected ? 'receive-from-dot--active' : ''}`}
                />
              );
            })}
          </div>

          {/* Active Invoice Banner (when user created a specific-amount invoice on this slide) */}
          {activeInvoiceSummary && (
            <div className="receive-from-invoice-bar" role="status">
              <div className="flex items-center gap-2 min-w-0">
                <Loader2 size={14} className="text-primary animate-spin shrink-0" aria-hidden="true" />
                <span className="text-[13px] font-bold text-primary shrink-0">
                  ₿{activeInvoiceSummary.amountSats.toLocaleString()}
                </span>
                <span className="text-[12px] text-on-surface-variant truncate">
                  {activeInvoiceSummary.detail}
                </span>
              </div>
              <button
                type="button"
                onClick={handleClearActiveInvoice}
                aria-label="Clear invoice and show static QR"
                className="receive-from-invoice-clear"
              >
                <X size={14} />
                <span>Clear</span>
              </button>
            </div>
          )}

          {/* Active Address / Value display (with inline Lightning username editor) */}
          <div className="receive-from-address-pill">
            <div
              onClick={() => {
                if (activeValue) void handleCopyTab(activeTab);
              }}
              className="flex-1 min-w-0 py-2.5 px-3.5 cursor-pointer flex items-center justify-center"
              title={`Click to copy ${activeTitle}`}
            >
              <p className="text-on-surface font-mono text-[13px] text-center truncate select-all">
                {activeDisplayText}
              </p>
            </div>

            {activeTab === 'lightning' && (
              <div
                className={`absolute inset-y-0 right-0 z-20 flex items-center bg-surface-container-lowest border border-primary/50 rounded-[14px] transition-all duration-300 ease-out overflow-hidden ${isEditingUsername
                  ? 'w-full opacity-100 shadow-[0_0_16px_rgba(242,169,59,0.14)]'
                  : 'w-0 opacity-0 pointer-events-none border-transparent'
                  }`}
              >
                <div className="w-full flex items-center min-w-0">
                  <div className="flex-1 min-w-0 flex items-center pl-3.5 pr-2 py-2">
                    <input
                      ref={usernameInputRef}
                      type="text"
                      value={usernameInput}
                      onChange={(e) =>
                        setUsernameInput(
                          e.target.value.replace(/[^a-z0-9_-]/gi, '').toLowerCase(),
                        )
                      }
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          void handleClaimUsername();
                        } else if (e.key === 'Escape') {
                          setIsEditingUsername(false);
                          setUsernameInput(customUsername || '');
                        }
                      }}
                      placeholder={customUsername || 'username'}
                      maxLength={20}
                      aria-label="Custom Lightning Address username"
                      className="receive-from-username-input flex-1 min-w-0 bg-transparent text-[13px] text-on-surface font-mono placeholder:text-on-surface-variant/45"
                    />
                    <span className="text-on-surface-variant/75 font-mono text-[11px] pr-1 whitespace-nowrap shrink-0 select-none">
                      @{NPUB_DOMAIN}
                    </span>
                  </div>
                  <div className="h-5 w-px bg-outline-variant/30 shrink-0" />
                  <div className="flex items-center gap-1.5 pl-2 pr-2.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => void handleClaimUsername()}
                      disabled={claimingUsername || usernameInput.length < 3}
                      className="p-1.5 rounded-lg text-primary hover:bg-white/5 active:scale-95 disabled:opacity-30 transition-all cursor-pointer disabled:cursor-not-allowed flex items-center justify-center"
                      title="Save username"
                      aria-label="Save username"
                    >
                      {claimingUsername ? (
                        <Loader2 size={15} className="animate-spin" />
                      ) : (
                        <Check size={15} />
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setIsEditingUsername(false);
                        setUsernameInput(customUsername || '');
                      }}
                      className="p-1.5 rounded-lg text-on-surface-variant hover:text-on-surface hover:bg-white/5 active:scale-95 transition-all cursor-pointer flex items-center justify-center"
                      title="Cancel"
                      aria-label="Cancel editing username"
                    >
                      <X size={15} />
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>

          {activeTab === 'lightning' &&
            isEditingUsername &&
            usernameInput.length > 0 &&
            usernameInput.length < 3 && (
              <p className="text-red-400 text-xs px-1 text-center -mt-1.5">
                Username must be at least 3 characters
              </p>
            )}

          {/* Centered QR Action Buttons: Edit (LN static only), Copy, Share, Print */}
          <div className="receive-from-qr-actions">
            {activeTab === 'lightning' && !lightningInvoice && (
              <IconButton
                type="button"
                onClick={handleToggleEditUsername}
                aria-label={customUsername ? 'Edit Lightning Address' : 'Claim custom username'}
                aria-pressed={isEditingUsername}
                title={customUsername ? 'Edit username' : 'Claim custom username'}
                className="receive-from-icon-pill"
              >
                <Edit2 size={18} />
              </IconButton>
            )}

            <IconButton
              type="button"
              onClick={() => void handleCopyTab(activeTab)}
              disabled={!activeValue}
              aria-label={isCopied ? `${activeTitle} copied` : `Copy ${activeTitle}`}
              title={isCopied ? 'Copied!' : `Copy ${activeTitle}`}
              className="receive-from-icon-pill"
            >
              {isCopied ? <Check size={18} /> : <Copy size={18} />}
            </IconButton>

            <IconButton
              type="button"
              onClick={() => void handleShareActive()}
              disabled={!activeValue}
              aria-label={`Share ${activeTitle}`}
              title={`Share ${activeTitle}`}
              className="receive-from-icon-pill"
            >
              <Share2 size={18} />
            </IconButton>

            <IconButton
              type="button"
              onClick={() => void handlePrintActive()}
              disabled={!activeValue || savingPrint}
              aria-label={savingPrint ? `Saving ${activeTitle} QR` : `Save printable ${activeTitle} QR`}
              title="Save printable QR to Downloads"
              className="receive-from-icon-pill"
            >
              {savingPrint ? <Loader2 size={18} className="animate-spin" /> : <Printer size={18} />}
            </IconButton>
          </div>
        </section>

        {/* Create Invoice CTA — opens amount bottom sheet and swaps QR in-place */}
        <button
          type="button"
          onClick={handleCreateInvoice}
          disabled={!activeMint}
          className="receive-from-option-card shrink-0"
        >
          <span className="receive-from-option-icon" aria-hidden="true">
            <ReceiptText size={20} />
          </span>
          <span className="flex-1 min-w-0">
            <span className="block text-[15px] font-semibold text-on-surface">
              {activeIsInvoice ? 'Change Invoice Amount' : 'Create Invoice'}
            </span>
            <span className="block text-[12px] text-on-surface-variant mt-0.5">
              {activeTab === 'cashu'
                ? 'Set a specific Ecash amount'
                : activeTab === 'bitcoin'
                  ? 'Set a specific On-chain amount'
                  : 'Set a specific Lightning amount'}
            </span>
          </span>
          <ChevronRight size={18} className="text-on-surface-variant shrink-0" aria-hidden="true" />
        </button>

        {/* Mobile Money CTA — matches Create Invoice card styling and routes to /top-up */}
        <section aria-label="Receive via Mobile Money" className="flex flex-col gap-3 shrink-0">
          <div className="receive-from-divider">
            <span>or mobile money</span>
          </div>

          <button
            type="button"
            onClick={goToMobileMoney}
            disabled={!activeMint}
            className="receive-from-option-card shrink-0"
          >
            <span className="receive-from-option-icon" aria-hidden="true">
              <Phone size={20} />
            </span>
            <span className="flex-1 min-w-0">
              <span className="block text-[15px] font-semibold text-on-surface">
                Mobile Money
              </span>
              <span className="block text-[12px] text-on-surface-variant mt-0.5">
                Top up with MTN Mobile Money
              </span>
            </span>
            <ChevronRight size={18} className="text-on-surface-variant shrink-0" aria-hidden="true" />
          </button>
        </section>
      </PaymentPageLayout>

      {amountSheetProtocol && activeMint && (
        <ReceiveAmountSheet
          protocol={amountSheetProtocol}
          mintUrl={activeMint}
          mintBalances={mintBalances}
          onSelectMint={handleSelectMint}
          minSats={amountSheetProtocol === 'bitcoin' ? (onchainLimits?.min_sats ?? 2500) : 1}
          maxSats={amountSheetProtocol === 'bitcoin' ? (onchainLimits?.max_sats ?? 100_000_000) : 100_000_000}
          creating={creatingInvoice}
          onClose={() => {
            if (!creatingInvoice) setAmountSheetProtocol(null);
          }}
          onSubmit={handleSubmitInvoiceAmount}
        />
      )}

      <SovereignStampOverlay
        status={receivedStamp ? 'success' : null}
        amountSats={receivedStamp?.amount}
        title="Payment received"
        subtitle={receivedStamp?.subtitle ?? 'Funds added to your balance.'}
        onDismiss={() => setReceivedStamp(null)}
      />
    </>
  );
};
