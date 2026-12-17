import crypto from "node:crypto";
import dns from "node:dns/promises";
import net from "node:net";

/**
 * Vercel Serverless Function: POST /api/claim-momo
 *
 * Redeems an unlocked Cashu token (cashuA / cashuB) directly into an MTN Rwanda
 * Mobile Money payout (>= 100 RWF) using server-side proxy credentials.
 *
 * Security invariants:
 *   1. Never trusts the mint's `paid: true` claim — independently verifies on Blink
 *      (`lnInvoicePaymentStatus`) that the invoice was settled before paying out MoMo.
 *   2. Blocks SSRF on attacker-controlled mint URLs (HTTPS-only, DNS resolution check
 *      against private/loopback/link-local IPs, `redirect: "error"`, 10s timeout).
 *   3. Bounds token length, CBOR recursion depth, item count, and proof count.
 *   4. Restricts browser `Origin` to trusted BitNotes origins.
 *
 * Required Vercel Environment Variables:
 *   - MOMO_API_BASE_URL
 *   - LIGHTNING_API_ENDPOINT
 *   - ENCRYPTION_KEY (base64-encoded 32-byte AES-256 key)
 *
 * Optional Environment Variables:
 *   - RWF_USD_PEG (default: 1500)
 *   - MOMO_SPREAD (default: 0.05)
 *   - MOMO_WITHDRAWAL_FIXED_FEE (default: 120)
 *   - ALLOWED_ORIGINS (comma-separated list of extra allowed origins)
 */

const MIN_MOMO_RWF = 100;
const MAX_MOMO_RWF = 200000;
const MAX_TOKEN_LEN = 28672;
const MAX_CBOR_DEPTH = 12;
const MAX_CBOR_ITEMS = 512;
const MAX_PROOFS = 256;
const FETCH_TIMEOUT_MS = 10000;

function isPrivateOrReservedIp(ip) {
    const family = net.isIP(ip);
    if (family === 4) {
        const parts = ip.split(".").map(Number);
        const [a, b] = parts;
        if (a === 0 || a === 10 || a === 127) return true;
        if (a === 169 && b === 254) return true; // link-local / cloud metadata
        if (a === 172 && b >= 16 && b <= 31) return true;
        if (a === 192 && b === 168) return true;
        if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
        if (a >= 224) return true; // multicast / reserved
        return false;
    }
    if (family === 6) {
        const lower = ip.toLowerCase();
        if (lower === "::1" || lower === "::") return true;
        if (lower.startsWith("fc") || lower.startsWith("fd")) return true; // ULA
        if (lower.startsWith("fe8") || lower.startsWith("fe9") || lower.startsWith("fea") || lower.startsWith("feb")) {
            return true; // link-local
        }
        if (lower.startsWith("::ffff:")) {
            return isPrivateOrReservedIp(lower.slice(7));
        }
        return false;
    }
    return true;
}

async function assertSafeMintUrl(rawMint) {
    let url;
    try {
        url = new URL(rawMint);
    } catch {
        throw new Error("Invalid mint URL");
    }
    if (url.protocol !== "https:") {
        throw new Error("Mint URL must use HTTPS");
    }
    if (url.username || url.password) {
        throw new Error("Mint URL must not include credentials");
    }
    if (url.search || url.hash) {
        throw new Error("Mint URL must not include query parameters or fragments");
    }
    const host = url.hostname.toLowerCase();
    if (
        !host ||
        host === "localhost" ||
        host.endsWith(".localhost") ||
        host.endsWith(".local") ||
        host.endsWith(".internal")
    ) {
        throw new Error("Mint host is not allowed");
    }
    if (net.isIP(host)) {
        if (isPrivateOrReservedIp(host)) {
            throw new Error("Mint IP address is not allowed");
        }
    } else {
        let records;
        try {
            records = await dns.lookup(host, { all: true });
        } catch {
            throw new Error("Could not resolve mint hostname");
        }
        if (!records || records.length === 0) {
            throw new Error("Mint hostname resolved to no addresses");
        }
        for (const rec of records) {
            if (isPrivateOrReservedIp(rec.address)) {
                throw new Error("Mint hostname resolves to a restricted IP address");
            }
        }
    }
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

function isAllowedOrigin(originHeader) {
    if (!originHeader) return true; // non-browser / same-origin requests without Origin header
    try {
        const url = new URL(originHeader);
        const host = url.hostname.toLowerCase();
        if (
            url.protocol === "https:" &&
            (host === "bit-notes.com" || host === "www.bit-notes.com")
        ) {
            return true;
        }
        if (
            url.protocol === "http:" &&
            (host === "localhost" || host === "127.0.0.1")
        ) {
            return true;
        }
        const extra = (process.env.ALLOWED_ORIGINS || "")
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
        return extra.includes(originHeader);
    } catch {
        return false;
    }
}

function encryptProxyPayload(data, base64Key) {
    const key = Buffer.from(base64Key, "base64");
    const iv = crypto.randomBytes(16);
    const dataString = JSON.stringify(data);

    const cipher = crypto.createCipheriv("aes-256-cbc", key, iv);
    const encrypted = Buffer.concat([
        cipher.update(dataString, "utf8"),
        cipher.final(),
    ]).toString("base64");

    const hmac = crypto.createHmac("sha256", key).update(dataString, "utf8").digest("hex");

    return {
        encrypted,
        iv: iv.toString("hex"),
        hmac,
        timestamp: Date.now(),
    };
}

function base64UrlToBuffer(input) {
    let b64 = input.replace(/-/g, "+").replace(/_/g, "/");
    while (b64.length % 4 !== 0) b64 += "=";
    return Buffer.from(b64, "base64");
}

function decodeCbor(bytes) {
    let offset = 0;
    let itemsRead = 0;

    function readUint(addl) {
        if (addl < 24) return addl;
        if (addl === 24) {
            if (offset + 1 > bytes.length) throw new Error("Unexpected end of CBOR data");
            return bytes[offset++];
        }
        if (addl === 25) {
            if (offset + 2 > bytes.length) throw new Error("Unexpected end of CBOR data");
            const v = bytes.readUInt16BE(offset);
            offset += 2;
            return v;
        }
        if (addl === 26) {
            if (offset + 4 > bytes.length) throw new Error("Unexpected end of CBOR data");
            const v = bytes.readUInt32BE(offset);
            offset += 4;
            return v;
        }
        if (addl === 27) {
            if (offset + 8 > bytes.length) throw new Error("Unexpected end of CBOR data");
            let v = 0;
            for (let i = 0; i < 8; i++) v = v * 256 + bytes[offset++];
            return v;
        }
        throw new Error("Unsupported CBOR integer");
    }

    function readItem(depth) {
        if (depth > MAX_CBOR_DEPTH) throw new Error("CBOR nesting depth exceeded");
        if (++itemsRead > MAX_CBOR_ITEMS) throw new Error("CBOR item limit exceeded");
        if (offset >= bytes.length) throw new Error("Unexpected end of CBOR data");

        const initial = bytes[offset++];
        const major = initial >> 5;
        const addl = initial & 0x1f;
        if (major === 0) return readUint(addl);
        if (major === 1) return -1 - readUint(addl);
        if (major === 2) {
            if (addl === 31) {
                const chunks = [];
                while (offset < bytes.length && bytes[offset] !== 0xff) {
                    chunks.push(readItem(depth + 1));
                }
                if (offset >= bytes.length) throw new Error("Unterminated CBOR byte string");
                offset++;
                return Buffer.concat(chunks);
            }
            const len = readUint(addl);
            if (offset + len > bytes.length) throw new Error("CBOR byte string out of bounds");
            const slice = bytes.subarray(offset, offset + len);
            offset += len;
            return slice;
        }
        if (major === 3) {
            if (addl === 31) {
                let s = "";
                while (offset < bytes.length && bytes[offset] !== 0xff) {
                    s += readItem(depth + 1);
                }
                if (offset >= bytes.length) throw new Error("Unterminated CBOR text string");
                offset++;
                return s;
            }
            const len = readUint(addl);
            if (offset + len > bytes.length) throw new Error("CBOR text string out of bounds");
            const slice = bytes.subarray(offset, offset + len);
            offset += len;
            return slice.toString("utf8");
        }
        if (major === 4) {
            const arr = [];
            if (addl === 31) {
                while (offset < bytes.length && bytes[offset] !== 0xff) {
                    arr.push(readItem(depth + 1));
                }
                if (offset >= bytes.length) throw new Error("Unterminated CBOR array");
                offset++;
            } else {
                const len = readUint(addl);
                if (len > MAX_CBOR_ITEMS) throw new Error("CBOR array too large");
                for (let i = 0; i < len; i++) arr.push(readItem(depth + 1));
            }
            return arr;
        }
        if (major === 5) {
            const obj = Object.create(null);
            if (addl === 31) {
                while (offset < bytes.length && bytes[offset] !== 0xff) {
                    const k = String(readItem(depth + 1));
                    const v = readItem(depth + 1);
                    if (k !== "__proto__" && k !== "constructor" && k !== "prototype") {
                        obj[k] = v;
                    }
                }
                if (offset >= bytes.length) throw new Error("Unterminated CBOR map");
                offset++;
            } else {
                const len = readUint(addl);
                if (len > MAX_CBOR_ITEMS) throw new Error("CBOR map too large");
                for (let i = 0; i < len; i++) {
                    const k = String(readItem(depth + 1));
                    const v = readItem(depth + 1);
                    if (k !== "__proto__" && k !== "constructor" && k !== "prototype") {
                        obj[k] = v;
                    }
                }
            }
            return obj;
        }
        if (major === 6) {
            readUint(addl);
            return readItem(depth + 1);
        }
        if (major === 7) {
            if (addl === 20) return false;
            if (addl === 21) return true;
            if (addl === 22) return null;
            if (addl === 23) return undefined;
            if (addl === 24) {
                if (offset + 1 > bytes.length) throw new Error("Unexpected end of CBOR data");
                return bytes[offset++];
            }
        }
        throw new Error("Unsupported CBOR item");
    }
    return readItem(0);
}

function decodeCashuToken(rawToken) {
    if (typeof rawToken !== "string" || rawToken.length > MAX_TOKEN_LEN) {
        throw new Error("Token is missing or exceeds maximum allowed size");
    }
    const cleaned = rawToken.trim().replace(/^cashu:(\/\/)?/i, "");
    let mint = "";
    let unit = "sat";
    const proofs = [];

    if (cleaned.startsWith("cashuA")) {
        const json = JSON.parse(base64UrlToBuffer(cleaned.slice(6)).toString("utf8"));
        const entries = Array.isArray(json.token) ? json.token : [];
        if (entries.length === 0) throw new Error("Token contains no proofs");
        mint = String(entries[0].mint || "").replace(/\/+$/, "");
        unit = String(json.unit || "sat").toLowerCase();
        for (const entry of entries) {
            for (const p of entry.proofs || []) {
                if (proofs.length >= MAX_PROOFS) throw new Error("Token exceeds maximum proof count");
                proofs.push({
                    id: String(p.id),
                    amount: Number(p.amount),
                    secret: String(p.secret),
                    C: String(p.C),
                    ...(p.witness ? { witness: p.witness } : {}),
                });
            }
        }
    } else if (cleaned.startsWith("cashuB")) {
        const cbor = decodeCbor(base64UrlToBuffer(cleaned.slice(6)));
        mint = String(cbor?.m || "").replace(/\/+$/, "");
        unit = String(cbor?.u || "sat").toLowerCase();
        for (const group of cbor?.t || []) {
            const keysetId = Buffer.isBuffer(group.i) ? group.i.toString("hex") : String(group.i || "");
            for (const p of group.p || []) {
                if (proofs.length >= MAX_PROOFS) throw new Error("Token exceeds maximum proof count");
                const cHex = Buffer.isBuffer(p.c) ? p.c.toString("hex") : String(p.c || "");
                proofs.push({
                    id: keysetId,
                    amount: Number(p.a),
                    secret: String(p.s),
                    C: cHex,
                    ...(p.w ? { witness: p.w } : {}),
                });
            }
        }
    } else {
        throw new Error("Unsupported Cashu token format");
    }

    if (unit !== "sat" && unit !== "sats") throw new Error("Only sat ecash tokens can be claimed to MoMo");
    if (proofs.length === 0) throw new Error("Token has no proofs");

    let totalAmount = 0;
    for (const p of proofs) {
        if (!Number.isSafeInteger(p.amount) || p.amount <= 0) throw new Error("Invalid proof amount");
        if (typeof p.secret === "string" && p.secret.trim().startsWith('["P2PK"')) {
            throw new Error("Locked (P2PK) tokens must be claimed in BitNotes");
        }
        totalAmount += p.amount;
    }
    return { mint, unit, proofs, totalAmount };
}

async function queryBlinkProxy(endpoint, encryptionKey, query, variables) {
    const nonce = crypto.randomUUID();
    const payload = {
        transaction: { query, variables },
        security: { nonce, timestamp: Date.now() },
    };
    const encrypted = encryptProxyPayload(payload, encryptionKey);
    const res = await fetch(endpoint, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "X-Encrypted": "true",
            "X-Request-ID": nonce,
        },
        body: JSON.stringify(encrypted),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.errors) {
        throw new Error(data.errors?.[0]?.message || data.message || `Lightning proxy error (${res.status})`);
    }
    return data.data;
}

async function createBlinkInvoice(endpoint, encryptionKey, amountSats, memo) {
    const meData = await queryBlinkProxy(
        endpoint,
        encryptionKey,
        "query Me { me { defaultAccount { wallets { id walletCurrency } } } }",
        {}
    );
    const btcWallet = meData?.me?.defaultAccount?.wallets?.find((w) => w.walletCurrency === "BTC");
    if (!btcWallet?.id) throw new Error("Could not resolve Blink BTC wallet");

    const invData = await queryBlinkProxy(
        endpoint,
        encryptionKey,
        `mutation LnInvoiceCreate($input: LnInvoiceCreateInput!) {
            lnInvoiceCreate(input: $input) {
                invoice { paymentRequest paymentHash }
                errors { message }
            }
        }`,
        { input: { walletId: btcWallet.id, amount: amountSats, memo } }
    );
    const invoice = invData?.lnInvoiceCreate?.invoice?.paymentRequest;
    if (!invoice) {
        throw new Error(invData?.lnInvoiceCreate?.errors?.[0]?.message || "Failed to create Lightning invoice");
    }
    return invoice;
}

async function verifyBlinkInvoicePaid(endpoint, encryptionKey, paymentRequest) {
    const query = `
        query lnInvoicePaymentStatus($input: LnInvoicePaymentStatusInput!) {
            lnInvoicePaymentStatus(input: $input) {
                status
            }
        }
    `;
    const delaysMs = [0, 800, 1500];
    for (const delay of delaysMs) {
        if (delay > 0) {
            await new Promise((resolve) => setTimeout(resolve, delay));
        }
        try {
            const data = await queryBlinkProxy(endpoint, encryptionKey, query, {
                input: { paymentRequest },
            });
            if (data?.lnInvoicePaymentStatus?.status === "PAID") {
                return true;
            }
        } catch {
            // retry on transient proxy error
        }
    }
    return false;
}

async function sendMomoPayout(baseUrl, encryptionKey, txId, rwfAmount, satsAmount, phone) {
    const nonce = crypto.randomUUID();
    const externalId = `web_payout_${Date.now()}`;
    const payload = {
        transaction: {
            txId,
            amount: String(rwfAmount),
            btcamount: String(satsAmount),
            currency: "RWF",
            externalId,
            phone,
            payerMessage: "BitNotes Cash Link",
            payeeNote: `CashLink ${externalId}`,
        },
        security: { nonce, timestamp: Date.now() },
    };
    const encrypted = encryptProxyPayload(payload, encryptionKey);
    const res = await fetch(`${baseUrl}/payment/payout/octoba`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "X-Encrypted": "true",
            "X-Request-ID": nonce,
        },
        body: JSON.stringify(encrypted),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.status !== "success" || !data.data?.reference_id) {
        throw new Error(data.message || `MoMo payout failed (${res.status})`);
    }
    return data.data.reference_id;
}

export default async function handler(req, res) {
    if (req.method !== "POST") {
        return res.status(405).json({ success: false, error: "Method not allowed" });
    }

    if (!isAllowedOrigin(req.headers.origin)) {
        return res.status(403).json({ success: false, error: "Origin not allowed" });
    }

    const momoBaseUrl = process.env.MOMO_API_BASE_URL;
    const lightningEndpoint = process.env.LIGHTNING_API_ENDPOINT;
    const encryptionKey = process.env.ENCRYPTION_KEY;
    if (!momoBaseUrl || !lightningEndpoint || !encryptionKey) {
        return res.status(503).json({
            success: false,
            error: "Mobile Money web claim is not configured on this server yet.",
        });
    }

    const rwfUsdPeg = Number(process.env.RWF_USD_PEG || 1500);
    const spread = Number(process.env.MOMO_SPREAD || 0.05);
    const fixedFee = Number(process.env.MOMO_WITHDRAWAL_FIXED_FEE || 120);

    try {
        const { token, phone } = req.body || {};
        const cleanPhone = String(phone || "").trim().replace(/[\s\-()]/g, "");
        const normalizedPhone = /^\+?250(78|79)\d{7}$/.test(cleanPhone)
            ? `0${cleanPhone.slice(-9)}`
            : cleanPhone;
        if (!/^07[89]\d{7}$/.test(normalizedPhone)) {
            return res.status(400).json({ success: false, error: "Enter a valid MTN Rwanda number (078… or 079…)." });
        }

        const decoded = decodeCashuToken(token);
        const safeMintUrl = await assertSafeMintUrl(decoded.mint);

        const tickerRes = await fetch("https://blockchain.info/ticker", {
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        if (!tickerRes.ok) throw new Error("Failed to fetch BTC exchange rate");
        const ticker = await tickerRes.json();
        const btcUsd = Number(ticker?.USD?.last || 0);
        if (!Number.isFinite(btcUsd) || btcUsd <= 0) throw new Error("Invalid BTC exchange rate");
        const satsPerRwf = 100_000_000 / (btcUsd * rwfUsdPeg);

        const computeNetRwf = (availableSats) => {
            const spendableRwf = availableSats / satsPerRwf;
            return Math.floor((spendableRwf - fixedFee) / (1 + spread));
        };

        const computeFundingSats = (rwfAmount) => {
            const feeRwf = fixedFee + Math.ceil(rwfAmount * spread);
            return Math.ceil((rwfAmount + feeRwf) * satsPerRwf);
        };

        const initialReserve = Math.max(2, Math.ceil(decoded.totalAmount * 0.015));
        let netRwf = computeNetRwf(decoded.totalAmount - initialReserve);
        if (netRwf < MIN_MOMO_RWF) {
            return res.status(400).json({
                success: false,
                error: "Token amount is below the 100 RWF Mobile Money minimum.",
            });
        }
        if (netRwf > MAX_MOMO_RWF) {
            return res.status(400).json({
                success: false,
                error: "Token amount exceeds the 200,000 RWF Mobile Money maximum. Claim it in BitNotes instead.",
            });
        }

        const txId = crypto.randomUUID();
        let fundingSats = computeFundingSats(netRwf);
        let invoice = await createBlinkInvoice(lightningEndpoint, encryptionKey, fundingSats, `BitNotes Web Claim ${txId}`);

        const requestQuote = async (bolt11) => {
            const qRes = await fetch(`${safeMintUrl}/v1/melt/quote/bolt11`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ request: bolt11, unit: decoded.unit }),
                redirect: "error",
                signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
            });
            const qData = await qRes.json().catch(() => ({}));
            if (!qRes.ok || !qData.quote) {
                throw new Error(qData.detail || qData.error || `Mint quote failed (${qRes.status})`);
            }
            return qData;
        };

        let quote = await requestQuote(invoice);
        const actualReserve = Number(quote.fee_reserve || 0);
        if (Number(quote.amount || fundingSats) + actualReserve > decoded.totalAmount) {
            netRwf = computeNetRwf(decoded.totalAmount - actualReserve);
            if (netRwf < MIN_MOMO_RWF) {
                return res.status(400).json({
                    success: false,
                    error: "After mint routing fees, this token is below the 100 RWF Mobile Money minimum.",
                });
            }
            fundingSats = computeFundingSats(netRwf);
            invoice = await createBlinkInvoice(lightningEndpoint, encryptionKey, fundingSats, `BitNotes Web Claim ${txId}`);
            quote = await requestQuote(invoice);
            if (Number(quote.amount || fundingSats) + Number(quote.fee_reserve || 0) > decoded.totalAmount) {
                return res.status(400).json({
                    success: false,
                    error: "Token value is not enough to cover the Lightning routing fee reserve.",
                });
            }
        }

        const meltRes = await fetch(`${safeMintUrl}/v1/melt/bolt11`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ quote: quote.quote, inputs: decoded.proofs }),
            redirect: "error",
            signal: AbortSignal.timeout(20000),
        });
        const meltData = await meltRes.json().catch(() => ({}));
        const mintReportedPaid =
            meltRes.ok &&
            (meltData.paid === true || String(meltData.state || "").toUpperCase() === "PAID");
        if (!mintReportedPaid) {
            throw new Error(meltData.detail || meltData.error || "Mint did not confirm payment for this token.");
        }

        // CRITICAL: Never trust an untrusted mint's response alone — verify settlement on Blink.
        const blinkSettled = await verifyBlinkInvoicePaid(lightningEndpoint, encryptionKey, invoice);
        if (!blinkSettled) {
            return res.status(402).json({
                success: false,
                error: "Lightning settlement could not be verified. Mobile Money payout was not sent.",
            });
        }

        const referenceId = await sendMomoPayout(
            momoBaseUrl,
            encryptionKey,
            txId,
            netRwf,
            fundingSats,
            normalizedPhone
        );

        return res.status(200).json({
            success: true,
            rwfAmount: netRwf,
            satsAmount: fundingSats,
            referenceId,
        });
    } catch (err) {
        return res.status(400).json({
            success: false,
            error: err instanceof Error ? err.message : "Failed to claim to Mobile Money.",
        });
    }
}
