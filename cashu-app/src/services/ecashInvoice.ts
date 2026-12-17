import { PaymentRequest, PaymentRequestTransportType, getEncodedToken, decodePaymentRequest } from '@cashu/cashu-ts';
import type { Proof } from '@cashu/cashu-ts';
import { getPublicKey, nip19, verifyEvent } from 'nostr-tools';
import type { Event } from 'nostr-tools';
import { decrypt, getConversationKey } from 'nostr-tools/nip44';

export interface EcashInvoice {
  id: string;
  amount: number;
  mint: string;
  qr: string;
}
const normalize = (mint: string) => mint.replace(/\/+$/, '');
export class InvoiceMessageError extends Error {}

/** NUT-18 requires URL-safe Base64; cashu-ts 4.x currently emits the standard alphabet. */
function encodeInvoiceRequest(request: PaymentRequest): string {
  return request.toEncodedCreqA().replace(/\+/g, '-').replace(/\//g, '_');
}

/** Replace delivery addresses only after the recipient is listening on them. */
export function invoiceQrWithRelays(invoice: EcashInvoice, pubkey: string, relays: string[]): string {
  const request = decodePaymentRequest(invoice.qr);
  return encodeInvoiceRequest(new PaymentRequest([{ type: PaymentRequestTransportType.NOSTR,
    target: nip19.nprofileEncode({ pubkey, relays }), tags: [['n', '17']] }],
    invoice.id, invoice.amount, 'sat', [invoice.mint], request.description, true));
}

export function createInvoice(amount: number, mint: string, description: string, pubkey: string, relays: string[]): EcashInvoice {
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error('Enter a positive whole-sat amount.');
  if (new URL(mint).protocol !== 'https:') throw new Error('Select an HTTPS mint for this invoice.');
  if (description.length > 160) throw new Error('Keep the description under 160 characters.');
  if (!relays.length || relays.some(relay => new URL(relay).protocol !== 'wss:')) throw new Error('No secure delivery relay is available.');
  const id = crypto.randomUUID();
  const nprofile = nip19.nprofileEncode({ pubkey, relays });
  const qr = encodeInvoiceRequest(new PaymentRequest([{ type: PaymentRequestTransportType.NOSTR, target: nprofile, tags: [['n', '17']] }], id, amount, 'sat', [mint], description || undefined, true));
  return { id, amount, mint, qr };
}

/** Create a reusable amountless NUT-18 Cashu payment request (`creqA…`) for any-amount receives. */
export function createOpenCashuRequest(mint: string, pubkey: string, relays: string[]): string {
  if (new URL(mint).protocol !== 'https:') throw new Error('Select an HTTPS mint for this request.');
  if (!relays.length || relays.some(relay => new URL(relay).protocol !== 'wss:')) {
    throw new Error('No secure delivery relay is available.');
  }
  const nprofile = nip19.nprofileEncode({ pubkey, relays });
  return encodeInvoiceRequest(
    new PaymentRequest(
      [{ type: PaymentRequestTransportType.NOSTR, target: nprofile, tags: [['n', '17']] }],
      undefined,
      undefined,
      'sat',
      [mint],
      undefined,
      false,
    ),
  );
}

export function invoicePayloadToken(content: string, invoice: EcashInvoice): string {
  if (content.length > 100000) throw new InvoiceMessageError('Payment message is too large.');
  const payload = JSON.parse(content);
  if (!payload || payload.id !== invoice.id || payload.unit !== 'sat' || typeof payload.mint !== 'string' || normalize(payload.mint) !== normalize(invoice.mint)) {
    throw new InvoiceMessageError('Payment does not match this invoice.');
  }
  if (!Array.isArray(payload.proofs) || !payload.proofs.length || payload.proofs.length > 256) throw new InvoiceMessageError('Invalid payment proofs.');
  let total = 0;
  const proofs = payload.proofs.map((proof: Proof & { amount: unknown }) => {
    const amount = typeof proof.amount === 'string' && /^[0-9]{1,16}$/.test(proof.amount) ? Number(proof.amount) : proof.amount;
    if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount <= 0 || typeof proof.secret !== 'string' || proof.secret.length > 4096 || !/^[a-f0-9]{16,66}$/i.test(proof.id) || !/^(02|03)[a-f0-9]{64}$/i.test(proof.C)) {
      throw new InvoiceMessageError('Invalid payment proof.');
    }
    total += amount;
    return { ...proof, amount: amount as unknown as Proof['amount'] };
  });
  if (!Number.isSafeInteger(total) || total < invoice.amount) throw new InvoiceMessageError('Payment is below the requested amount.');
  return getEncodedToken({ mint: invoice.mint, unit: 'sat', proofs });
}

export function decryptInvoicePayment(event: Event, secret: Uint8Array, invoice: EcashInvoice, recipientPubkey?: string): string {
  if (typeof event.content !== 'string' || event.content.length > 200000) throw new InvoiceMessageError('Payment message is too large.');
  const expectedPubkey = recipientPubkey ?? getPublicKey(secret);
  // Verify a fresh object: do not trust a cached verification marker from a caller.
  const wrap = JSON.parse(JSON.stringify(event)) as Event;
  if (wrap.kind !== 1059 || !verifyEvent(wrap) || !wrap.tags.some(tag => tag[0] === 'p' && tag[1] === expectedPubkey)) {
    throw new InvoiceMessageError('The encrypted payment signature or recipient is invalid.');
  }
  let seal: Event;
  let message;
  try {
    seal = JSON.parse(decrypt(wrap.content, getConversationKey(secret, wrap.pubkey))) as Event;
    if (seal.kind !== 13 || !verifyEvent(seal)) throw new InvoiceMessageError('The payment sender signature is invalid.');
    message = JSON.parse(decrypt(seal.content, getConversationKey(secret, seal.pubkey)));
  } catch (error) {
    if (error instanceof InvoiceMessageError) throw error;
    throw new InvoiceMessageError('The encrypted payment could not be opened with this request’s receiving key. Reopen the original request in History to check again.');
  }
  // Some Cashu.me/CDK senders omit p tags inside the rumor. The signed, encrypted
  // wrapper already binds the recipient; the seal still must authenticate the rumor author.
  if (!message || typeof message !== 'object' || message.kind !== 14 || message.pubkey !== seal.pubkey || !Array.isArray(message.tags) || !message.tags.every((tag: unknown) => Array.isArray(tag) && tag.every(value => typeof value === 'string'))) {
    throw new InvoiceMessageError('The payment message has an invalid sender or format.');
  }
  const recipients = message.tags.filter((tag: string[]) => tag[0] === 'p');
  if (recipients.length && !recipients.some((tag: string[]) => tag[1] === expectedPubkey)) {
    throw new InvoiceMessageError('The payment message is addressed to another recipient.');
  }
  if (typeof message.content !== 'string') throw new InvoiceMessageError('The payment message has no invoice payload.');
  try { return invoicePayloadToken(message.content, invoice); }
  catch (error) {
    if (error instanceof InvoiceMessageError) throw error;
    throw new InvoiceMessageError('The payment message does not contain a readable Cashu invoice payload.');
  }
}

export interface OpenCashuPayment {
  token: string;
  amount: number;
  mint: string;
}

/**
 * Decrypt and validate a NIP-17 Cashu payment payload sent to an open (amountless) Cashu request.
 * Accepts any positive whole-sat amount from an accepted mint without requiring a fixed invoice ID.
 */
export function decryptOpenCashuPayment(
  event: Event,
  secret: Uint8Array,
  acceptedMints: readonly string[],
  recipientPubkey?: string,
): OpenCashuPayment {
  if (typeof event.content !== 'string' || event.content.length > 200000) {
    throw new InvoiceMessageError('Payment message is too large.');
  }
  const expectedPubkey = recipientPubkey ?? getPublicKey(secret);
  const wrap = JSON.parse(JSON.stringify(event)) as Event;
  if (
    wrap.kind !== 1059 ||
    !verifyEvent(wrap) ||
    !wrap.tags.some((tag) => tag[0] === 'p' && tag[1] === expectedPubkey)
  ) {
    throw new InvoiceMessageError('The encrypted payment signature or recipient is invalid.');
  }
  let seal: Event;
  let message: unknown;
  try {
    seal = JSON.parse(decrypt(wrap.content, getConversationKey(secret, wrap.pubkey))) as Event;
    if (seal.kind !== 13 || !verifyEvent(seal)) {
      throw new InvoiceMessageError('The payment sender signature is invalid.');
    }
    message = JSON.parse(decrypt(seal.content, getConversationKey(secret, seal.pubkey)));
  } catch (error) {
    if (error instanceof InvoiceMessageError) throw error;
    throw new InvoiceMessageError('Could not decrypt incoming NIP-17 payment.');
  }

  const msg = message as { kind?: unknown; pubkey?: unknown; tags?: unknown; content?: unknown } | null;
  if (
    !msg ||
    typeof msg !== 'object' ||
    msg.kind !== 14 ||
    msg.pubkey !== seal.pubkey ||
    !Array.isArray(msg.tags) ||
    !msg.tags.every((tag: unknown) => Array.isArray(tag) && tag.every((v) => typeof v === 'string'))
  ) {
    throw new InvoiceMessageError('The payment message has an invalid sender or format.');
  }
  const recipients = (msg.tags as string[][]).filter((tag) => tag[0] === 'p');
  if (recipients.length && !recipients.some((tag) => tag[1] === expectedPubkey)) {
    throw new InvoiceMessageError('The payment message is addressed to another recipient.');
  }
  if (typeof msg.content !== 'string' || msg.content.length > 100000) {
    throw new InvoiceMessageError('The payment message has no readable payload.');
  }

  let payload: unknown;
  try {
    payload = JSON.parse(msg.content);
  } catch {
    throw new InvoiceMessageError('The message is not a JSON Cashu payment payload.');
  }
  const body = payload as { unit?: unknown; mint?: unknown; proofs?: unknown } | null;
  if (!body || typeof body !== 'object' || body.unit !== 'sat' || typeof body.mint !== 'string') {
    throw new InvoiceMessageError('The payment payload is missing a valid sat mint.');
  }
  let parsedMintUrl: URL;
  try {
    parsedMintUrl = new URL(body.mint);
  } catch {
    throw new InvoiceMessageError('Invalid mint URL in payment payload.');
  }
  if (parsedMintUrl.protocol !== 'https:') {
    throw new InvoiceMessageError('Payment mint must use HTTPS.');
  }
  if (
    acceptedMints.length > 0 &&
    !acceptedMints.some((m) => normalize(m) === normalize(body.mint as string))
  ) {
    throw new InvoiceMessageError('Payment arrived for a mint not accepted by this request.');
  }
  if (!Array.isArray(body.proofs) || !body.proofs.length || body.proofs.length > 256) {
    throw new InvoiceMessageError('Invalid payment proofs.');
  }
  let total = 0;
  const proofs = body.proofs.map((proof: Proof & { amount: unknown }) => {
    const amount =
      typeof proof.amount === 'string' && /^[0-9]{1,16}$/.test(proof.amount)
        ? Number(proof.amount)
        : proof.amount;
    if (
      typeof amount !== 'number' ||
      !Number.isSafeInteger(amount) ||
      amount <= 0 ||
      typeof proof.secret !== 'string' ||
      proof.secret.length > 4096 ||
      !/^[a-f0-9]{16,66}$/i.test(proof.id) ||
      !/^(02|03)[a-f0-9]{64}$/i.test(proof.C)
    ) {
      throw new InvoiceMessageError('Invalid payment proof.');
    }
    total += amount;
    return { ...proof, amount: amount as unknown as Proof['amount'] };
  });
  if (!Number.isSafeInteger(total) || total <= 0) {
    throw new InvoiceMessageError('Payment has no positive sat amount.');
  }
  return {
    token: getEncodedToken({ mint: body.mint, unit: 'sat', proofs }),
    amount: total,
    mint: body.mint,
  };
}
