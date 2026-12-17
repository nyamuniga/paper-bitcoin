import { useEffect, useRef, useCallback, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { SimplePool, nip19 } from 'nostr-tools';
import { useNostrStore } from '../store/nostrStore';
import { useWalletStore } from '../store/wallet';
import {
  deriveNostrKeypair,
  npubToLightningAddress,
  registerWithNpubCash,
  fetchV1ClaimToken,
  claimUsername as claimUsernameApi,
  deriveKeypairFromPrivateKey,
  fetchNpubCashUser,
} from '../services/nostrService';
import { NPUB_DOMAIN } from '../constants.local';
import {
  extractUsernameHandle,
  normalizeLightningAddress,
} from '../services/nostrAddress';
import { openOpenCashuInbox } from '../services/invoiceInbox';
import { DEFAULT_INVOICE_RELAYS } from '../services/savedEcashInvoices';
import { toast } from 'react-hot-toast';

const CLAIM_INTERVAL_MS = 15_000; // Poll every 15 seconds while foregrounded

// ─── Module-level singletons ──────────────────────────────────────────────────
// These ensure the claim loop, Nostr subscription, and visibility listener
// are only created once, even though useNostr() is called from multiple components.

let globalIsClaiming = false;
let globalClaimLoopInitialized = false;
let globalNostrInitStarted = false;
let globalPrivateKey: string | null = null;
let globalClaimOnceFn: (() => Promise<boolean>) | null = null;
let globalOpenCashuInbox: { close: () => void } | null = null;
let globalOpenCashuRelays: string[] = [...DEFAULT_INVOICE_RELAYS];
const openCashuRelayListeners = new Set<(relays: string[]) => void>();
const openCashuReceivedListeners = new Set<(amount: number) => void>();
const lightningAddressReceivedListeners = new Set<(amount: number) => void>();
const claimedOpenCashuTokens = new Set<string>();
const CLAIMED_OPEN_CASHU_STORAGE_KEY = 'bitnotes_claimed_open_cashu_v1';

/** Non-reversible fingerprint so bearer tokens are never persisted in localStorage. */
function openCashuTokenKey(token: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < token.length; i++) {
    const c = token.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16)}_${h2.toString(16)}_${token.length}`;
}

function hydrateClaimedOpenCashuTokens(): void {
  if (typeof localStorage === 'undefined') return;
  try {
    const raw = localStorage.getItem(CLAIMED_OPEN_CASHU_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (typeof item === 'string' && item) claimedOpenCashuTokens.add(item);
      }
    }
  } catch {
    // ignore storage errors
  }
}

function persistClaimedOpenCashuTokens(): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(
      CLAIMED_OPEN_CASHU_STORAGE_KEY,
      JSON.stringify(Array.from(claimedOpenCashuTokens)),
    );
  } catch {
    // ignore storage errors
  }
}

hydrateClaimedOpenCashuTokens();

export function triggerLightningAddressClaim(): Promise<boolean> {
  if (!globalClaimOnceFn) return Promise.resolve(false);
  return globalClaimOnceFn();
}

export function subscribeLightningAddressReceived(cb: (amount: number) => void): () => void {
  lightningAddressReceivedListeners.add(cb);
  return () => {
    lightningAddressReceivedListeners.delete(cb);
  };
}

export function markOpenCashuTokenClaimed(token: string): void {
  if (!token) return;
  const key = openCashuTokenKey(token);
  if (claimedOpenCashuTokens.has(key)) return;
  if (claimedOpenCashuTokens.size >= 200) {
    const oldest = claimedOpenCashuTokens.values().next().value;
    if (oldest) claimedOpenCashuTokens.delete(oldest);
  }
  claimedOpenCashuTokens.add(key);
  persistClaimedOpenCashuTokens();
}

export function getOpenCashuRelays(): string[] {
  return globalOpenCashuRelays;
}

export function subscribeOpenCashuRelays(cb: (relays: string[]) => void): () => void {
  openCashuRelayListeners.add(cb);
  return () => {
    openCashuRelayListeners.delete(cb);
  };
}

export function subscribeOpenCashuReceived(cb: (amount: number) => void): () => void {
  openCashuReceivedListeners.add(cb);
  return () => {
    openCashuReceivedListeners.delete(cb);
  };
}

function hexToSecretBytes(hex: string): Uint8Array | null {
  const clean = hex.trim();
  if (clean.length !== 64 || !/^[0-9a-fA-F]{64}$/.test(clean)) return null;
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}
let globalClaimInterval: ReturnType<typeof setInterval> | null = null;
let globalPool: SimplePool | null = null;
let globalSub: { close: () => void } | null = null;
let globalVisibilityHandler: (() => void) | null = null;
let globalPushTimer: ReturnType<typeof setTimeout> | null = null;
let globalPushFollowupTimer: ReturnType<typeof setTimeout> | null = null;
let globalEoseTimer: ReturnType<typeof setTimeout> | null = null;
let globalMountCount = 0;

// Track the last successfully claimed token and recently seen push event IDs to skip duplicates
let lastClaimedToken: string | null = null;
const seenPushEventIds = new Set<string>();
const MAX_SEEN_PUSH_EVENTS = 500;
const NIP59_RANDOMIZED_WINDOW_SECS = 2 * 86_400;

function recordSeenPushEvent(id: string): boolean {
  if (seenPushEventIds.has(id)) return false;
  if (seenPushEventIds.size >= MAX_SEEN_PUSH_EVENTS) {
    const oldest = seenPushEventIds.values().next().value;
    if (oldest) seenPushEventIds.delete(oldest);
  }
  seenPushEventIds.add(id);
  return true;
}

function setupClaimLoop(npub: string, relays: string[]) {
  if (globalClaimLoopInitialized) return;
  globalClaimLoopInitialized = true;

  const refreshWallet = useWalletStore.getState().refreshWallet;
  const setLastClaimTimestamp = useNostrStore.getState().setLastClaimTimestamp;

  const claimOnce = async (): Promise<boolean> => {
    if (!globalPrivateKey || globalIsClaiming) return false;
    globalIsClaiming = true;

    let wakeLock: { release: () => Promise<void> } | null = null;
    try {
      const claimResult = await fetchV1ClaimToken(globalPrivateKey);
      if (claimResult && claimResult.token) {
        // Skip if we just processed this exact token
        if (claimResult.token === lastClaimedToken) {
          return false;
        }

        // Prevent Android from sleeping only while an actual token claim is in progress
        if ('wakeLock' in navigator) {
          try {
            wakeLock = await (navigator as unknown as { wakeLock: { request: (t: string) => Promise<{ release: () => Promise<void> }> } }).wakeLock.request('screen');
          } catch (err) {
            console.warn('[useNostr] Wake Lock error:', err);
          }
        }

        const hasActiveReceiveListener = lightningAddressReceivedListeners.size > 0;
        const toastId = hasActiveReceiveListener
          ? undefined
          : toast.loading(`Claiming ${claimResult.count} token${claimResult.count > 1 ? 's' : ''}...`);
        try {
          // receive_ecash durably persists the Pending claim before swapping proofs with the mint,
          // so we avoid a redundant extra wallet lock + encrypted disk save here.
          const claimedSats = await invoke<number>('receive_ecash', { tokenString: claimResult.token, nostrKey: globalPrivateKey });
          lastClaimedToken = claimResult.token;
          void refreshWallet();
          setLastClaimTimestamp(Date.now());
          if (lightningAddressReceivedListeners.size > 0) {
            if (toastId) toast.dismiss(toastId);
            lightningAddressReceivedListeners.forEach((cb) => cb(claimedSats || 0));
          } else {
            toast.success(`⚡ Received ${claimResult.count} token${claimResult.count > 1 ? 's' : ''} via Lightning Address!`, { id: toastId });
          }
          return true;
        } catch (err) {
          console.error('[useNostr] Error claiming token:', err);
          void refreshWallet();
          toast.error("Failed to claim token. Check history to retry.", { id: toastId });
          throw err;
        }
      }
      return false;
    } catch {
      // ignore v1 failure
      return false;
    } finally {
      if (wakeLock !== null) {
        wakeLock.release().catch(console.warn);
      }
      globalIsClaiming = false;
    }
  };

  globalClaimOnceFn = claimOnce;

  // Claim immediately
  void claimOnce();

  // Poll periodically while foregrounded as a fallback
  globalClaimInterval = setInterval(() => {
    if (typeof document === 'undefined' || !document.hidden) {
      void claimOnce();
    }
  }, CLAIM_INTERVAL_MS);

  // Fetch immediately when app is foregrounded / unlocked
  globalVisibilityHandler = () => {
    if (document.visibilityState === 'visible') {
      void claimOnce();
    }
  };
  document.addEventListener('visibilitychange', globalVisibilityHandler);

  // Set up Nostr WebSocket subscription for instant push.
  // NIP-59 gift wraps (kind 1059) randomize created_at up to 2 days in the past, so kind 1059
  // must use a 2-day lookback window and only trigger live claims after initial EOSE.
  try {
    const { data: pubkey } = nip19.decode(npub);
    const nowSec = Math.floor(Date.now() / 1000);
    let eoseSettled = false;
    globalEoseTimer = setTimeout(() => {
      eoseSettled = true;
      globalEoseTimer = null;
    }, 4000);
    globalPool = new SimplePool();
    globalSub = globalPool.subscribeMany(
      relays,
      {
        kinds: [4, 1059],
        '#p': [pubkey as string],
        since: nowSec - NIP59_RANDOMIZED_WINDOW_SECS,
      },
      {
        oneose() {
          eoseSettled = true;
          if (globalEoseTimer) {
            clearTimeout(globalEoseTimer);
            globalEoseTimer = null;
          }
        },
        onevent(event: { id?: string; kind?: number; created_at?: number }) {
          const eventId = event.id;
          if (eventId && !recordSeenPushEvent(eventId)) return;
          // Ignore historical backlog replayed before EOSE (startup claimOnce already ran).
          if (!eoseSettled && (event.kind === 1059 || (event.created_at ?? 0) < nowSec)) return;
          if (globalPushTimer) return;
          // Check quickly (100ms) so fast servers settle immediately, with one follow-up if still saving.
          globalPushTimer = setTimeout(() => {
            globalPushTimer = null;
            void claimOnce().then((claimed) => {
              if (!claimed && !globalPushFollowupTimer && globalClaimLoopInitialized) {
                globalPushFollowupTimer = setTimeout(() => {
                  globalPushFollowupTimer = null;
                  void claimOnce();
                }, 1000);
              }
            });
          }, 100);
        },
      }
    );
  } catch (e) {
    console.warn('Failed to subscribe to Nostr relays:', e);
  }

  // Global background listener for open (amountless) Cashu payment requests sent via NIP-17.
  // Keeps receiving even after the user navigates away from the Receive screen (including same-wallet tests).
  if (globalPrivateKey && !globalOpenCashuInbox) {
    const secretBytes = hexToSecretBytes(globalPrivateKey);
    if (secretBytes) {
      globalOpenCashuInbox = openOpenCashuInbox(
        secretBytes,
        [],
        DEFAULT_INVOICE_RELAYS,
        (payment) => {
          if (claimedOpenCashuTokens.has(openCashuTokenKey(payment.token))) return;
          const trustedMints = Object.keys(useWalletStore.getState().mintBalances || {});
          const normalizedMint = payment.mint.replace(/\/+$/, '');
          const isTrustedMint = trustedMints.some(
            (m) => m.replace(/\/+$/, '') === normalizedMint,
          );
          if (!isTrustedMint) return;
          markOpenCashuTokenClaimed(payment.token);
          void (async () => {
            try {
              const beforeSuccessIds = new Set(
                (useWalletStore.getState().transactions || [])
                  .filter((tx) => tx.status === 'Success')
                  .map((tx) => tx.id),
              );
              const claimed = await invoke<number>('receive_ecash', {
                tokenString: payment.token,
                nostrKey: globalPrivateKey || undefined,
              });
              await refreshWallet().catch(() => undefined);
              const hasNewSuccess = (useWalletStore.getState().transactions || []).some(
                (tx) => tx.status === 'Success' && !beforeSuccessIds.has(tx.id),
              );
              if (!hasNewSuccess) return;
              const sats = claimed || payment.amount;
              if (openCashuReceivedListeners.size > 0) {
                openCashuReceivedListeners.forEach((cb) => cb(sats));
              } else {
                toast.success(`Received ₿${sats.toLocaleString()} sats!`);
              }
            } catch (err: unknown) {
              const lower = (err instanceof Error ? err.message : String(err)).toLowerCase();
              if (!lower.includes('already spent') && !lower.includes('already redeemed')) {
                toast.error('Cashu payment arrived and was saved in History.');
              }
            }
          })();
        },
        (readyRelays) => {
          if (readyRelays.length > 0) {
            globalOpenCashuRelays = readyRelays;
            openCashuRelayListeners.forEach((cb) => cb(readyRelays));
          }
        },
      );
      secretBytes.fill(0);
    }
  }
}

function teardownClaimLoop(relays: string[]) {
  globalClaimLoopInitialized = false;
  globalClaimOnceFn = null;

  if (globalOpenCashuInbox) {
    globalOpenCashuInbox.close();
    globalOpenCashuInbox = null;
  }

  if (globalClaimInterval) {
    clearInterval(globalClaimInterval);
    globalClaimInterval = null;
  }
  if (globalPushTimer) {
    clearTimeout(globalPushTimer);
    globalPushTimer = null;
  }
  if (globalPushFollowupTimer) {
    clearTimeout(globalPushFollowupTimer);
    globalPushFollowupTimer = null;
  }
  if (globalEoseTimer) {
    clearTimeout(globalEoseTimer);
    globalEoseTimer = null;
  }
  if (globalSub) {
    globalSub.close();
    globalSub = null;
  }
  if (globalPool) {
    globalPool.close(relays);
    globalPool = null;
  }
  if (globalVisibilityHandler) {
    document.removeEventListener('visibilitychange', globalVisibilityHandler);
    globalVisibilityHandler = null;
  }
}

// ─── Hook ─────────────────────────────────────────────────────────────────────

export const useNostr = () => {
  const isInitialized = useWalletStore((s) => s.isInitialized);
  const mintBalances = useWalletStore((s) => s.mintBalances);
  const refreshWallet = useWalletStore((s) => s.refreshWallet);

  const npub = useNostrStore((s) => s.npub);
  const lightningAddress = useNostrStore((s) => s.lightningAddress);
  const customUsername = useNostrStore((s) => s.customUsername);
  const preferredMintUrl = useNostrStore((s) => s.preferredMintUrl);
  const isRegistered = useNostrStore((s) => s.isRegistered);
  const relays = useNostrStore((s) => s.relays);
  const setNpub = useNostrStore((s) => s.setNpub);
  const setLightningAddress = useNostrStore((s) => s.setLightningAddress);
  const setCustomUsername = useNostrStore((s) => s.setCustomUsername);
  const setPreferredMint = useNostrStore((s) => s.setPreferredMint);
  const setLastClaimTimestamp = useNostrStore((s) => s.setLastClaimTimestamp);
  const setRegistered = useNostrStore((s) => s.setRegistered);
  const setIsInitializing = useNostrStore((s) => s.setIsInitializing);

  const [claiming, setClaiming] = useState(false);
  const [claimingUsername, setClaimingUsername] = useState(false);
  const [isNostrReady, setIsNostrReady] = useState(false);

  // Keep a ref to the private key in memory (never persisted)
  const privateKeyRef = useRef<string | null>(null);

  // Derive Nostr keys from the wallet seed on startup (singleton — only runs once)
  useEffect(() => {
    if (!isInitialized) return;
    if (globalNostrInitStarted) {
      // Another hook instance already started init — just sync our local state
      privateKeyRef.current = globalPrivateKey;
      if (globalPrivateKey) setIsNostrReady(true);
      return;
    }
    globalNostrInitStarted = true;

    const initNostr = async () => {
      try {
        let keypair;
        let saveDefaultKeyPromise: Promise<unknown> | null = null;
        const customPrivateKey = await invoke<string | null>('get_custom_nostr_key');
        if (customPrivateKey) {
          keypair = deriveKeypairFromPrivateKey(customPrivateKey);
        } else {
          // Get the seed hex from the Rust backend
          const seedHex = await invoke<string>('get_seed_hex');
          keypair = deriveNostrKeypair(seedHex);
          saveDefaultKeyPromise = invoke<void>('set_default_nostr_key', { key: keypair.privateKey }).catch(console.warn);
        }

        privateKeyRef.current = keypair.privateKey;
        globalPrivateKey = keypair.privateKey;
        setNpub(keypair.npub);

        const fallbackAddress = npubToLightningAddress(keypair.npub);
        const persistedUsername = useNostrStore.getState().customUsername;
        setLightningAddress(
          persistedUsername ? normalizeLightningAddress(persistedUsername, NPUB_DOMAIN) : fallbackAddress,
        );

        // Auto-select preferred mint if not set
        const mintUrls = Object.keys(mintBalances || {});
        if (!preferredMintUrl && mintUrls.length > 0) {
          setPreferredMint(mintUrls[0]);
        }

        // Unblock relay subscription and initial claim immediately once the keypair is ready;
        // run profile fetch and npubx.cash registration concurrently in the background.
        setIsNostrReady(true);

        const mintToRegister = preferredMintUrl || mintUrls[0];
        const profileTask = (async () => {
          try {
            const userInfo = await fetchNpubCashUser(keypair.privateKey);
            if (userInfo && userInfo.username) {
              const cleanHandle = extractUsernameHandle(userInfo.username);
              setCustomUsername(cleanHandle);
              setLightningAddress(normalizeLightningAddress(userInfo.username, NPUB_DOMAIN));
            } else if (!useNostrStore.getState().customUsername) {
              setCustomUsername(null);
              setLightningAddress(fallbackAddress);
            }
          } catch {
            if (!useNostrStore.getState().customUsername) {
              setCustomUsername(null);
              setLightningAddress(fallbackAddress);
            }
          }
        })();

        const registerTask = (async () => {
          if (mintToRegister && !isRegistered) {
            try {
              await registerWithNpubCash(mintToRegister, keypair.privateKey);
              setRegistered(true);
            } catch (e) {
              console.warn('npubx.cash registration failed (will retry):', e);
            }
          }
        })();

        await Promise.allSettled(
          saveDefaultKeyPromise ? [saveDefaultKeyPromise, profileTask, registerTask] : [profileTask, registerTask],
        );
      } catch (err: unknown) {
        console.error('Failed to initialize Nostr:', err);
        toast.error('Nostr Init Error: ' + (err instanceof Error ? err.message : String(err)));
      } finally {
        setIsInitializing(false);
      }
    };

    initNostr();
  }, [isInitialized]);

  // Background claim loop and Nostr subscription (singleton)
  useEffect(() => {
    if (!isInitialized || !privateKeyRef.current || !npub || !isNostrReady) return;

    globalMountCount++;
    if (!globalClaimLoopInitialized) {
      setupClaimLoop(npub, relays);
    }

    return () => {
      globalMountCount--;
      // Only tear down when the last hook instance unmounts
      if (globalMountCount <= 0) {
        globalMountCount = 0;
        teardownClaimLoop(relays);
        globalNostrInitStarted = false;
        globalPrivateKey = null;
      }
    };
  }, [isInitialized, npub, relays, isNostrReady]);

  // Manual claim trigger (pull-to-refresh)
  const claimNow = useCallback(async () => {
    if (!privateKeyRef.current || globalIsClaiming) return;
    globalIsClaiming = true;
    setClaiming(true);
    try {
      const claimResult = await fetchV1ClaimToken(privateKeyRef.current!);
      if (claimResult && claimResult.token) {
        // Skip if this exact token was already claimed
        if (claimResult.token === lastClaimedToken) {
          return;
        }

        await invoke<void>('save_ecash_for_later', { tokenString: claimResult.token }).catch(() => undefined);
        await invoke<void>('receive_ecash', {
          tokenString: claimResult.token,
          nostrKey: globalPrivateKey || undefined,
        });
        lastClaimedToken = claimResult.token;
        await refreshWallet();
        toast.success(`⚡ Claimed ${claimResult.count} payment${claimResult.count > 1 ? 's' : ''}!`);
        setLastClaimTimestamp(Date.now());
      }
    } catch (e: unknown) {
      toast.error(`Claim failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      globalIsClaiming = false;
      setClaiming(false);
    }
  }, [refreshWallet]);

  // Update preferred mint on npubx.cash
  const updatePreferredMint = useCallback(async (mintUrl: string) => {
    setPreferredMint(mintUrl);
    if (privateKeyRef.current) {
      try {
        await registerWithNpubCash(mintUrl, privateKeyRef.current);
        toast.success('Preferred mint updated');
      } catch (e: unknown) {
        toast.error(`Failed to update mint: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }, []);

  // Claim a human-readable username
  const claimUsername = useCallback(async (username: string) => {
    if (!privateKeyRef.current) return false;
    setClaimingUsername(true);
    try {
      const result = await claimUsernameApi(username, privateKeyRef.current);
      if (result.success) {
        const cleanHandle = extractUsernameHandle(username);
        const normalizedAddress = normalizeLightningAddress(
          result.address || cleanHandle,
          NPUB_DOMAIN,
        );
        setCustomUsername(cleanHandle);
        setLightningAddress(normalizedAddress);
        toast.success(`Username claimed! Your address: ${normalizedAddress}`);
        return true;
      } else {
        toast.error(result.error || 'Failed to claim username');
        return false;
      }
    } catch (e: unknown) {
      toast.error(`Username claim failed: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    } finally {
      setClaimingUsername(false);
    }
  }, []);

  return {
    npub,
    lightningAddress,
    customUsername,
    preferredMintUrl,
    isRegistered,
    claiming,
    claimingUsername,
    claimNow,
    updatePreferredMint,
    claimUsername,
  };
};

export const getGlobalNostrPrivateKey = () => globalPrivateKey;

