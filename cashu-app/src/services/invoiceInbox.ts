import { SimplePool, finalizeEvent, getPublicKey } from 'nostr-tools';
import {
  decryptInvoicePayment,
  decryptOpenCashuPayment,
  InvoiceMessageError,
  type EcashInvoice,
  type OpenCashuPayment,
} from './ecashInvoice';
import { InvoiceRelayConnectionError, publishInvoiceEvent, subscribeInvoiceRelay } from './nostrInvoiceTransport';

/** Reconnect a saved key, advertising only delivery routes with an accepted subscription. */
export function openInvoiceInbox(invoice: EcashInvoice, secret: Uint8Array, relays: string[], onPayment: (token: string) => void, onDisconnected: () => void, onRejected?: (message: string) => void, onRelaysChanged?: (relays: string[]) => void) {
  const pool = new SimplePool();
  const pubkey = getPublicKey(secret);
  const signAuth = async (event: Parameters<typeof finalizeEvent>[0]) => finalizeEvent(event, secret);
  let closed = false, established = false;
  const subscriptions: ReturnType<typeof subscribeInvoiceRelay>[] = [];
  const active = new Map<string, Awaited<ReturnType<typeof pool.ensureRelay>>>();
  const failures: string[] = [];
  let resolveReady: (relays: string[]) => void = () => {};
  let announceTimer: ReturnType<typeof setTimeout> | null = null;
  const publishRouteAnnouncement = () => {
    announceTimer = null;
    if (closed || !established || !active.size) return;
    const routes = [...active.keys()];
    const announcement = finalizeEvent({kind:10050, created_at:Math.floor(Date.now()/1000), tags:routes.map(url => ['relay', url]), content:''}, secret);
    void Promise.allSettled([...active.values()].map(relay => publishInvoiceEvent(relay, announcement, signAuth)));
  };
  const refreshRoutes = () => {
    if (closed || !established) return;
    const routes = [...active.keys()];
    onRelaysChanged?.(routes);
    if (!routes.length) { onDisconnected(); return; }
    // Coalesce bursty relay connections into one kind:10050 publish instead of N*(N+1)/2 publishes.
    if (announceTimer) clearTimeout(announceTimer);
    announceTimer = setTimeout(publishRouteAnnouncement, 150);
  };
  const ready = new Promise<string[]>((resolve, reject) => {
    resolveReady = resolve;
    let remaining = relays.length;
    if (!remaining) {reject(new InvoiceRelayConnectionError(['No delivery relays were saved for this request.']));return;}
    for (const url of relays) {
      // Start each subscription as soon as its own socket connects. One blocked relay
      // must not delay usable routes, and late arrivals keep the QR's route list current.
      void (async () => {
        const relay = await pool.ensureRelay(url, {connectionTimeout:15000});
        if (closed) return;
        const sub = subscribeInvoiceRelay(relay, {kinds:[1059], '#p':[pubkey], limit:200}, signAuth, event => {
          if (closed) return;
          let token: string;
          try {token = decryptInvoicePayment(event, secret, invoice, pubkey);}
          catch (error) {
            onRejected?.(error instanceof InvoiceMessageError ? error.message : 'An encrypted message arrived but could not be decoded as an invoice payment.');
            return;
          }
          onPayment(token);
        }, () => {
          if (active.delete(url)) refreshRoutes();
        });
        subscriptions.push(sub);
        await sub.ready;
        if (closed || !sub.active) return;
        active.set(url, relay);
        established = true;
        refreshRoutes();
        resolve([...active.keys()]);
      })().catch(error => {
        if (closed) return;
        const reason = error instanceof Error ? error.message : String(error);
        failures.push(`${new URL(url).host}: ${reason.slice(0, 200)}`);
        if (--remaining === 0 && !established) reject(new InvoiceRelayConnectionError(failures));
      });
    }
  });
  return {ready, close: () => {
    if (closed) return;
    closed = true;
    if (announceTimer) { clearTimeout(announceTimer); announceTimer = null; }
    resolveReady([]);
    subscriptions.forEach(sub => sub.close());
    pool.destroy(); secret.fill(0);
  }};
}

const seenOpenCashuEventIds = new Set<string>();
const MAX_SEEN_OPEN_CASHU_EVENTS = 500;

function recordSeenOpenCashuEvent(id: string): boolean {
  if (seenOpenCashuEventIds.has(id)) return false;
  if (seenOpenCashuEventIds.size >= MAX_SEEN_OPEN_CASHU_EVENTS) {
    const oldest = seenOpenCashuEventIds.values().next().value;
    if (oldest) seenOpenCashuEventIds.delete(oldest);
  }
  seenOpenCashuEventIds.add(id);
  return true;
}

/**
 * Listen for incoming NIP-17 Cashu payments sent to an open (amountless) Cashu request QR.
 * Clones `secret` internally so closing the inbox never wipes the caller's key buffer.
 */
export function openOpenCashuInbox(
  secret: Uint8Array,
  acceptedMints: readonly string[],
  relays: string[],
  onPayment: (payment: OpenCashuPayment) => void,
  onRelaysChanged?: (relays: string[]) => void,
) {
  const localSecret = new Uint8Array(secret);
  const pool = new SimplePool();
  const pubkey = getPublicKey(localSecret);
  const signAuth = async (event: Parameters<typeof finalizeEvent>[0]) =>
    finalizeEvent(event, localSecret);
  let closed = false;
  let established = false;
  const subscriptions: ReturnType<typeof subscribeInvoiceRelay>[] = [];
  const active = new Map<string, Awaited<ReturnType<typeof pool.ensureRelay>>>();

  const refreshRoutes = () => {
    if (closed || !established) return;
    onRelaysChanged?.([...active.keys()]);
  };

  const sinceSec = Math.floor(Date.now() / 1000) - 2 * 86_400;

  for (const url of relays) {
    void (async () => {
      const relay = await pool.ensureRelay(url, { connectionTimeout: 15000 });
      if (closed) return;
      let eoseSettled = false;
      const eoseTimer = setTimeout(() => {
        eoseSettled = true;
      }, 2500);
      const sub = subscribeInvoiceRelay(
        relay,
        { kinds: [1059], '#p': [pubkey], since: sinceSec, limit: 100 },
        signAuth,
        (event) => {
          if (closed) return;
          const eventId = event.id;
          if (eventId && !recordSeenOpenCashuEvent(eventId)) return;
          // Ignore historical pre-EOSE backlog so reopening the Receive screen never replays old DMs.
          if (!eoseSettled) return;
          let payment: OpenCashuPayment;
          try {
            payment = decryptOpenCashuPayment(event, localSecret, acceptedMints, pubkey);
          } catch {
            // Silently ignore non-Cashu or invalid NIP-17 messages on the user's pubkey.
            return;
          }
          onPayment(payment);
        },
        () => {
          clearTimeout(eoseTimer);
          if (active.delete(url)) refreshRoutes();
        },
      );
      subscriptions.push(sub);
      await sub.ready;
      eoseSettled = true;
      clearTimeout(eoseTimer);
      if (closed || !sub.active) return;
      active.set(url, relay);
      established = true;
      refreshRoutes();
    })().catch(() => {
      // Other relays may still connect cleanly.
    });
  }

  return {
    close: () => {
      if (closed) return;
      closed = true;
      subscriptions.forEach((sub) => sub.close());
      pool.destroy();
      localSecret.fill(0);
    },
  };
}
