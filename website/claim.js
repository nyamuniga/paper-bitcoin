(() => {
    "use strict";

    // ── Base64url helpers ────────────────────────────────────────────────────
    function base64UrlToBytes(input) {
        let b64 = input.replace(/-/g, "+").replace(/_/g, "/");
        while (b64.length % 4 !== 0) b64 += "=";
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) {
            bytes[i] = bin.charCodeAt(i);
        }
        return bytes;
    }

    function bytesToHex(bytes) {
        let out = "";
        for (let i = 0; i < bytes.length; i++) {
            out += bytes[i].toString(16).padStart(2, "0");
        }
        return out;
    }

    // ── NUT-00 hash_to_curve + NUT-07 /v1/checkstate ────────────────────────
    const SECP256K1_P = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2Fn;
    const SECP256K1_SQRT_EXP = (SECP256K1_P + 1n) >> 2n;
    const H2C_DOMAIN_BYTES = new TextEncoder().encode("Secp256k1_HashToCurve_Cashu_");

    function modPow(base, exp, mod) {
        let result = 1n;
        let b = ((base % mod) + mod) % mod;
        let e = exp;
        while (e > 0n) {
            if (e & 1n) result = (result * b) % mod;
            e >>= 1n;
            b = (b * b) % mod;
        }
        return result;
    }

    function bytesToBigIntBE(bytes) {
        let val = 0n;
        for (let i = 0; i < bytes.length; i++) {
            val = (val << 8n) | BigInt(bytes[i]);
        }
        return val;
    }

    function isValidSecp256k1X(xBytes) {
        const x = bytesToBigIntBE(xBytes);
        if (x >= SECP256K1_P) return false;
        const rhs = (modPow(x, 3n, SECP256K1_P) + 7n) % SECP256K1_P;
        const y = modPow(rhs, SECP256K1_SQRT_EXP, SECP256K1_P);
        return (y * y) % SECP256K1_P === rhs;
    }

    async function hashToCurveHex(secret) {
        const secretBytes = new TextEncoder().encode(String(secret));
        const preInput = new Uint8Array(H2C_DOMAIN_BYTES.length + secretBytes.length);
        preInput.set(H2C_DOMAIN_BYTES, 0);
        preInput.set(secretBytes, H2C_DOMAIN_BYTES.length);
        const preHash = new Uint8Array(await crypto.subtle.digest("SHA-256", preInput));

        const buf = new Uint8Array(36);
        buf.set(preHash, 0);
        const view = new DataView(buf.buffer);

        for (let counter = 0; counter < 65536; counter++) {
            view.setUint32(32, counter, true);
            const xBytes = new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
            if (isValidSecp256k1X(xBytes)) {
                return `02${bytesToHex(xBytes)}`;
            }
        }
        throw new Error("hash_to_curve failed");
    }

    async function checkTokenSpendState(mintUrl, proofs) {
        if (!mintUrl || !Array.isArray(proofs) || proofs.length === 0) return null;
        if (!window.crypto?.subtle) return null;
        const cleanMint = mintUrl.replace(/\/+$/, "");
        const ys = await Promise.all(proofs.map((p) => hashToCurveHex(p.secret)));
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 8000);
        try {
            const res = await fetch(`${cleanMint}/v1/checkstate`, {
                method: "POST",
                headers: { "Content-Type": "application/json", Accept: "application/json" },
                body: JSON.stringify({ Ys: ys }),
                signal: controller.signal,
            });
            if (!res.ok) return null;
            const data = await res.json();
            const states = Array.isArray(data?.states) ? data.states : [];
            if (states.length === 0) return null;
            const normalized = states.map((s) => String(s?.state || "").toUpperCase());
            const spentCount = normalized.filter((s) => s === "SPENT").length;
            const pendingCount = normalized.filter((s) => s === "PENDING").length;
            if (spentCount === proofs.length) return "SPENT";
            if (pendingCount === proofs.length) return "PENDING";
            if (spentCount > 0) return "PARTIALLY_SPENT";
            return "UNSPENT";
        } catch {
            return null;
        } finally {
            clearTimeout(timer);
        }
    }

    // ── Minimal RFC 8949 CBOR decoder (for Cashu V4 `cashuB` tokens) ────────
    const MAX_TOKEN_LEN = 28672;
    const MAX_CBOR_DEPTH = 12;
    const MAX_CBOR_ITEMS = 512;
    const MAX_PROOFS = 256;

    function decodeCbor(bytes) {
        let offset = 0;
        let itemsRead = 0;
        const textDecoder = new TextDecoder();

        function readUint(addl) {
            if (addl < 24) return addl;
            if (addl === 24) {
                if (offset + 1 > bytes.length) throw new Error("Unexpected end of CBOR data");
                return bytes[offset++];
            }
            if (addl === 25) {
                if (offset + 2 > bytes.length) throw new Error("Unexpected end of CBOR data");
                const v = (bytes[offset] << 8) | bytes[offset + 1];
                offset += 2;
                return v;
            }
            if (addl === 26) {
                if (offset + 4 > bytes.length) throw new Error("Unexpected end of CBOR data");
                const v =
                    ((bytes[offset] << 24) >>> 0) +
                    (bytes[offset + 1] << 16) +
                    (bytes[offset + 2] << 8) +
                    bytes[offset + 3];
                offset += 4;
                return v;
            }
            if (addl === 27) {
                if (offset + 8 > bytes.length) throw new Error("Unexpected end of CBOR data");
                let v = 0;
                for (let i = 0; i < 8; i++) {
                    v = v * 256 + bytes[offset++];
                }
                return v;
            }
            throw new Error("Unsupported CBOR integer length");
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
                    let total = 0;
                    while (offset < bytes.length && bytes[offset] !== 0xff) {
                        const chunk = readItem(depth + 1);
                        chunks.push(chunk);
                        total += chunk.length;
                    }
                    if (offset >= bytes.length) throw new Error("Unterminated CBOR byte string");
                    offset++;
                    const merged = new Uint8Array(total);
                    let pos = 0;
                    for (const c of chunks) {
                        merged.set(c, pos);
                        pos += c.length;
                    }
                    return merged;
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
                    while (offset < bytes.length && bytes[offset] !== 0xff) s += readItem(depth + 1);
                    if (offset >= bytes.length) throw new Error("Unterminated CBOR text string");
                    offset++;
                    return s;
                }
                const len = readUint(addl);
                if (offset + len > bytes.length) throw new Error("CBOR text string out of bounds");
                const slice = bytes.subarray(offset, offset + len);
                offset += len;
                return textDecoder.decode(slice);
            }

            if (major === 4) {
                const arr = [];
                if (addl === 31) {
                    while (offset < bytes.length && bytes[offset] !== 0xff) arr.push(readItem(depth + 1));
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
                if (addl === 24) return bytes[offset++];
                if (addl === 25) {
                    offset += 2;
                    return 0;
                }
                if (addl === 26) {
                    const dv = new DataView(bytes.buffer, bytes.byteOffset + offset, 4);
                    offset += 4;
                    return dv.getFloat32(0, false);
                }
                if (addl === 27) {
                    const dv = new DataView(bytes.buffer, bytes.byteOffset + offset, 8);
                    offset += 8;
                    return dv.getFloat64(0, false);
                }
            }
            throw new Error("Unsupported CBOR item");
        }

        return readItem(0);
    }

    // ── Cashu V3 (cashuA) & V4 (cashuB) Token Decoder ───────────────────────
    function decodeCashuToken(rawToken) {
        if (typeof rawToken !== "string" || rawToken.length > MAX_TOKEN_LEN) {
            throw new Error("Token is too large to decode");
        }
        const cleaned = rawToken.trim().replace(/^cashu:(\/\/)?/i, "");

        if (cleaned.startsWith("cashuA")) {
            const bytes = base64UrlToBytes(cleaned.slice(6));
            const json = JSON.parse(new TextDecoder().decode(bytes));
            const entries = Array.isArray(json.token) ? json.token : [];
            if (entries.length === 0) throw new Error("Token contains no proofs");
            const first = entries[0];
            const mint = String(first.mint || "").replace(/\/+$/, "");
            const proofs = [];
            for (const entry of entries) {
                if (Array.isArray(entry.proofs)) {
                    for (const p of entry.proofs) {
                        proofs.push({
                            id: String(p.id),
                            amount: Number(p.amount),
                            secret: String(p.secret),
                            C: String(p.C),
                            ...(p.witness ? { witness: p.witness } : {}),
                        });
                    }
                }
            }
            return finalizeDecodedToken(cleaned, mint, String(json.unit || "sat"), json.memo || "", proofs);
        }

        if (cleaned.startsWith("cashuB")) {
            const bytes = base64UrlToBytes(cleaned.slice(6));
            const cbor = decodeCbor(bytes);
            if (!cbor || typeof cbor !== "object" || !cbor.m || !Array.isArray(cbor.t)) {
                throw new Error("Invalid Cashu V4 token structure");
            }
            const mint = String(cbor.m).replace(/\/+$/, "");
            const unit = String(cbor.u || "sat");
            const memo = typeof cbor.d === "string" ? cbor.d : "";
            const proofs = [];
            for (const group of cbor.t) {
                const keysetId =
                    group.i instanceof Uint8Array ? bytesToHex(group.i) : String(group.i || "");
                if (!Array.isArray(group.p)) continue;
                for (const p of group.p) {
                    const cHex = p.c instanceof Uint8Array ? bytesToHex(p.c) : String(p.c || "");
                    proofs.push({
                        id: keysetId,
                        amount: Number(p.a),
                        secret: String(p.s),
                        C: cHex,
                        ...(p.w ? { witness: p.w } : {}),
                    });
                }
            }
            return finalizeDecodedToken(cleaned, mint, unit, memo, proofs);
        }

        throw new Error("Unsupported token format (expected cashuA or cashuB)");
    }

    function finalizeDecodedToken(raw, mint, unit, memo, proofs) {
        if (!mint || !/^https?:\/\//i.test(mint)) {
            throw new Error("Token has an invalid mint URL");
        }
        if (proofs.length === 0) {
            throw new Error("Token has no proofs");
        }
        if (proofs.length > MAX_PROOFS) {
            throw new Error("Token exceeds maximum supported proof count");
        }
        let totalAmount = 0;
        let isP2pkLocked = false;
        for (const p of proofs) {
            if (!Number.isFinite(p.amount) || p.amount <= 0) {
                throw new Error("Token contains an invalid proof amount");
            }
            totalAmount += p.amount;
            if (typeof p.secret === "string" && p.secret.trim().startsWith('["P2PK"')) {
                isP2pkLocked = true;
            }
        }
        let mintHost = mint;
        try {
            mintHost = new URL(mint).hostname;
        } catch {
            // keep raw mint string
        }
        return {
            raw,
            mint,
            mintHost,
            unit: unit.toLowerCase(),
            memo: typeof memo === "string" ? memo.trim() : "",
            proofs,
            totalAmount,
            isP2pkLocked,
        };
    }

    // ── Extract Cash Link Token from URL Hash / Query ───────────────────────
    function extractTokenFromLocation() {
        const hash = window.location.hash || "";
        if (hash.length > 1) {
            const rawHash = hash.slice(1);
            const params = new URLSearchParams(rawHash);
            const fromParam = params.get("token");
            if (fromParam && fromParam.trim()) {
                return fromParam.trim();
            }
            const cleanDirect = rawHash.trim().replace(/^cashu:(\/\/)?/i, "");
            if (cleanDirect.startsWith("cashuA") || cleanDirect.startsWith("cashuB")) {
                return cleanDirect;
            }
        }

        const searchParams = new URLSearchParams(window.location.search || "");
        const fromQuery = searchParams.get("token");
        if (fromQuery && fromQuery.trim()) {
            const cleanedQueryToken = fromQuery.trim();
            // Immediately move query-param token into hash so it is not leaked in Referer headers or analytics
            try {
                searchParams.delete("token");
                const remaining = searchParams.toString();
                const nextUrl = `${window.location.pathname}${remaining ? `?${remaining}` : ""}#token=${encodeURIComponent(cleanedQueryToken)}`;
                history.replaceState(null, "", nextUrl);
            } catch {
                // ignore if replaceState unavailable
            }
            return cleanedQueryToken;
        }
        return null;
    }

    // ── Live BTC/RWF Rate & Claim Minimums ──────────────────────────────────
    const RWF_USD_PEG = 1500;
    const MOMO_SPREAD = 0.05;
    const MOMO_FIXED_FEE_RWF = 120;
    const MIN_ONCHAIN_CLAIM_SATS = 2500;
    const MIN_MOMO_RWF = 100;
    const MAX_MOMO_RWF = 200000;

    async function fetchSatsPerRwf() {
        const res = await fetch("https://blockchain.info/ticker?cors=true", {
            headers: { Accept: "application/json" },
        });
        if (!res.ok) throw new Error("Failed to fetch exchange rate");
        const data = await res.json();
        const btcUsd = Number(data?.USD?.last || 0);
        if (!Number.isFinite(btcUsd) || btcUsd <= 0) {
            throw new Error("Invalid exchange rate");
        }
        return 100_000_000 / (btcUsd * RWF_USD_PEG);
    }

    function estimateMomoPayoutRwf(totalSats, satsPerRwf) {
        const networkReserve = Math.max(2, Math.ceil(totalSats * 0.015));
        const fundingSats = totalSats - networkReserve;
        if (fundingSats <= 0) return { grossRwf: Math.round(totalSats / satsPerRwf), netRwf: 0 };
        const grossRwf = Math.round(totalSats / satsPerRwf);
        const spendableRwf = fundingSats / satsPerRwf;
        const netRwf = Math.floor((spendableRwf - MOMO_FIXED_FEE_RWF) / (1 + MOMO_SPREAD));
        return { grossRwf, netRwf: Math.max(0, netRwf) };
    }

    function normalizeRwandaMomoPhone(raw) {
        const cleaned = String(raw || "").trim().replace(/[\s\-()]/g, "");
        if (/^\+?250(78|79)\d{7}$/.test(cleaned)) {
            return `0${cleaned.slice(-9)}`;
        }
        if (/^0(78|79)\d{7}$/.test(cleaned)) {
            return cleaned;
        }
        return null;
    }

    async function claimToMomo(decoded, phone, onStatus) {
        const normalized = normalizeRwandaMomoPhone(phone);
        if (!normalized) {
            throw new Error("Enter a valid MTN Rwanda number (078… or 079…)");
        }
        const endpoint = (window.ENV && window.ENV.CLAIM_MOMO_API_URL) || "/api/claim-momo";
        onStatus(`Sending payout to ${normalized}…`);
        const res = await fetch(endpoint, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                token: decoded.raw,
                phone: normalized,
            }),
        });
        const contentType = res.headers.get("content-type") || "";
        if (!contentType.includes("application/json")) {
            throw new Error(
                "Mobile Money web claim requires the deployed API endpoint. Copy the token or open BitNotes to cash out to MoMo."
            );
        }
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) {
            throw new Error(data.error || data.message || `Mobile Money claim failed (${res.status})`);
        }
        return {
            rwfAmount: Number(data.rwfAmount || 0),
            phone: normalized,
            referenceId: data.referenceId || null,
        };
    }

    // ── Direct Browser Lightning Melt (LN Address or BOLT11) ────────────────
    async function resolveLightningAddressInvoice(address, amountSats) {
        const [user, domain] = address.split("@");
        if (!user || !domain) throw new Error("Invalid Lightning address");
        const metaUrl = `https://${domain}/.well-known/lnurlp/${encodeURIComponent(user)}`;
        const metaRes = await fetch(metaUrl, { headers: { Accept: "application/json" } });
        if (!metaRes.ok) throw new Error(`Could not resolve ${address}`);
        const meta = await metaRes.json();
        if (meta.status === "ERROR") throw new Error(meta.reason || "Lightning address error");
        if (!meta.callback) throw new Error("Lightning address missing callback");
        let callbackUrl;
        try {
            callbackUrl = new URL(meta.callback);
        } catch {
            throw new Error("Lightning address returned an invalid callback URL");
        }
        if (callbackUrl.protocol !== "https:") {
            throw new Error("Lightning address callback must use HTTPS");
        }

        const amountMsats = amountSats * 1000;
        if (meta.minSendable && amountMsats < meta.minSendable) {
            throw new Error(`Minimum for ${address} is ${Math.ceil(meta.minSendable / 1000)} sats`);
        }
        if (meta.maxSendable && amountMsats > meta.maxSendable) {
            throw new Error(`Maximum for ${address} is ${Math.floor(meta.maxSendable / 1000)} sats`);
        }

        const sep = meta.callback.includes("?") ? "&" : "?";
        const invRes = await fetch(`${meta.callback}${sep}amount=${amountMsats}`, {
            headers: { Accept: "application/json" },
        });
        if (!invRes.ok) throw new Error("Failed to fetch Lightning invoice");
        const invData = await invRes.json();
        if (invData.status === "ERROR" || !invData.pr) {
            throw new Error(invData.reason || "Lightning provider did not return an invoice");
        }
        return invData.pr;
    }

    async function requestMeltQuote(mintUrl, bolt11, unit) {
        const res = await fetch(`${mintUrl}/v1/melt/quote/bolt11`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ request: bolt11, unit: unit || "sat" }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            throw new Error(data.detail || data.error || `Mint quote failed (${res.status})`);
        }
        return data;
    }

    async function executeMelt(mintUrl, quoteId, proofs) {
        const res = await fetch(`${mintUrl}/v1/melt/bolt11`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ quote: quoteId, inputs: proofs }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            throw new Error(data.detail || data.error || `Mint payment failed (${res.status})`);
        }
        return data;
    }

    function isOnchainAddress(raw) {
        const cleaned = String(raw || "").trim().replace(/^bitcoin:/i, "").split("?")[0].trim();
        return /^([13mn2][a-km-zA-HJ-NP-Z1-9]{25,34}|(bc1|tb1|bcrt1)[a-z0-9]{11,87})$/i.test(cleaned);
    }

    async function claimToLightning(decoded, destination, onStatus) {
        const trimmed = destination.trim().replace(/^lightning:/i, "");
        if (!trimmed) throw new Error("Enter a Lightning address or BOLT11 invoice");

        if (isOnchainAddress(trimmed)) {
            if (decoded.totalAmount < MIN_ONCHAIN_CLAIM_SATS) {
                throw new Error(
                    `On-chain Bitcoin requires at least ${MIN_ONCHAIN_CLAIM_SATS.toLocaleString()} sats. Claim via Lightning or open in BitNotes instead.`
                );
            }
            throw new Error(
                "On-chain Bitcoin claims are handled in the BitNotes wallet. Tap Open in Cashu Wallet or Copy Token."
            );
        }

        const isLnAddress = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(trimmed);
        const isBolt11 = /^ln(?:bc|tb|bcrt)[a-z0-9]{10,}$/i.test(trimmed);
        if (!isLnAddress && !isBolt11) {
            throw new Error("Enter a valid Lightning address (you@wallet.com), BOLT11 invoice, or MTN MoMo number");
        }

        let quote;
        let sendSats = decoded.totalAmount;

        if (isBolt11) {
            onStatus("Checking invoice with mint…");
            quote = await requestMeltQuote(decoded.mint, trimmed, decoded.unit);
            const needed = Number(quote.amount || 0) + Number(quote.fee_reserve || 0);
            if (needed > decoded.totalAmount) {
                throw new Error(
                    `Invoice + fee (${needed.toLocaleString()} sats) exceeds token value (${decoded.totalAmount.toLocaleString()} sats)`
                );
            }
            sendSats = Number(quote.amount || decoded.totalAmount);
        } else {
            // Try full amount first (works on zero-fee mints); if mint requires a fee reserve, adjust cleanly.
            let targetSats = decoded.totalAmount;
            onStatus(`Resolving ${trimmed}…`);
            let invoice = await resolveLightningAddressInvoice(trimmed, targetSats);
            onStatus("Quoting network fee with mint…");
            quote = await requestMeltQuote(decoded.mint, invoice, decoded.unit);

            const feeReserve = Number(quote.fee_reserve || 0);
            if (Number(quote.amount || targetSats) + feeReserve > decoded.totalAmount) {
                const adjustedSats = decoded.totalAmount - feeReserve;
                if (adjustedSats <= 0) {
                    throw new Error(
                        `This mint requires a ${feeReserve} sat Lightning routing fee, which exceeds this token's value. Open in BitNotes or copy the token to claim with zero fees.`
                    );
                }
                onStatus(`Adjusting for ${feeReserve} sat network fee…`);
                invoice = await resolveLightningAddressInvoice(trimmed, adjustedSats);
                quote = await requestMeltQuote(decoded.mint, invoice, decoded.unit);
                if (Number(quote.amount || adjustedSats) + Number(quote.fee_reserve || 0) > decoded.totalAmount) {
                    throw new Error(
                        "Token balance is not enough to cover the mint's Lightning fee reserve. Open in BitNotes or copy the token to claim with zero fees."
                    );
                }
                sendSats = adjustedSats;
            } else {
                sendSats = Number(quote.amount || targetSats);
            }
        }

        onStatus("Paying Lightning invoice…");
        const meltResult = await executeMelt(decoded.mint, quote.quote, decoded.proofs);
        const paid =
            meltResult.paid === true ||
            String(meltResult.state || "").toUpperCase() === "PAID";
        if (!paid) {
            throw new Error("Mint did not confirm payment yet. Please check your wallet.");
        }
        return { sendSats };
    }

    // ── DOM Helper ──────────────────────────────────────────────────────────
    function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
    }

    function clearTokenFromUrl() {
        try {
            history.replaceState(null, "", window.location.pathname + window.location.search.replace(/([?&])token=[^&]*(&|$)/, "$1").replace(/[?&]$/, ""));
        } catch {
            window.location.hash = "";
        }
    }

    // ── Render Claim Overlay ────────────────────────────────────────────────
    let currentOverlay = null;

    function removeOverlayElement() {
        if (currentOverlay) {
            currentOverlay.remove();
            currentOverlay = null;
        }
        document.body.classList.remove("cashlink-active");
    }

    function closeOverlay() {
        removeOverlayElement();
        if (/^\/claim(?:\.html)?\/?$/i.test(window.location.pathname)) {
            window.location.href = "/";
        }
    }

    function renderClaimView(rawToken) {
        removeOverlayElement();

        let decoded = null;
        let decodeError = null;
        try {
            decoded = decodeCashuToken(rawToken);
        } catch (err) {
            decodeError = err instanceof Error ? err.message : "This Cash Link appears to be invalid or incomplete.";
        }

        const overlay = el("div", "cashlink-overlay");
        overlay.id = "cashlink-claim-view";
        overlay.setAttribute("role", "dialog");
        overlay.setAttribute("aria-modal", "true");
        overlay.setAttribute("aria-label", "Claim Bitcoin Ecash");

        const shell = el("div", "cashlink-shell");

        // Topbar
        const topbar = el("div", "cashlink-topbar");
        const brand = el("a", "cashlink-brand");
        brand.href = "/";
        const brandImg = document.createElement("img");
        brandImg.src = "./assets/logo.png";
        brandImg.alt = "BitNotes";
        brand.appendChild(brandImg);
        brand.appendChild(el("span", "", "BitNotes"));
        brand.addEventListener("click", (e) => {
            e.preventDefault();
            closeOverlay();
        });

        const dismissBtn = el("button", "cashlink-dismiss-btn", "Visit Website");
        dismissBtn.type = "button";
        dismissBtn.addEventListener("click", closeOverlay);

        topbar.appendChild(brand);
        topbar.appendChild(dismissBtn);
        shell.appendChild(topbar);

        // Main Card
        const card = el("div", "cashlink-card");

        if (decodeError || !decoded) {
            const badgeRow = el("div", "cashlink-badge-row");
            badgeRow.appendChild(el("span", "cashlink-pill", "Invalid Cash Link"));
            card.appendChild(badgeRow);

            const hero = el("div", "cashlink-hero");
            hero.appendChild(el("div", "cashlink-subamount", decodeError || "Unable to decode this Cashu token."));
            card.appendChild(hero);

            const backBtn = el("button", "cashlink-btn-primary", "Explore BitNotes");
            backBtn.type = "button";
            backBtn.addEventListener("click", () => {
                clearTokenFromUrl();
                closeOverlay();
            });
            card.appendChild(backBtn);
        } else {
            const badgeRow = el("div", "cashlink-badge-row");
            const mainPill = el("span", "cashlink-pill", "Bitcoin Ecash Cash Link");
            badgeRow.appendChild(mainPill);
            if (decoded.isP2pkLocked) {
                badgeRow.appendChild(el("span", "cashlink-pill cashlink-pill--lock", "Locked (P2PK)"));
            }
            card.appendChild(badgeRow);

            // Amount Hero
            const hero = el("div", "cashlink-hero");
            const amountText =
                decoded.unit === "sat" || decoded.unit === "sats"
                    ? `₿${decoded.totalAmount.toLocaleString()}`
                    : `${decoded.totalAmount.toLocaleString()} ${decoded.unit.toUpperCase()}`;
            hero.appendChild(el("div", "cashlink-amount", amountText));
            const subAmountEl = el(
                "div",
                "cashlink-subamount",
                decoded.unit === "sat" || decoded.unit === "sats"
                    ? `${decoded.totalAmount.toLocaleString()} ${decoded.totalAmount === 1 ? "sat" : "sats"}`
                    : `${decoded.proofs.length} ecash ${decoded.proofs.length === 1 ? "proof" : "proofs"}`
            );
            hero.appendChild(subAmountEl);
            if (decoded.memo) {
                hero.appendChild(el("div", "cashlink-memo", decoded.memo));
            }
            card.appendChild(hero);

            // Mint Info Row
            const meta = el("div", "cashlink-meta");
            meta.appendChild(el("span", "cashlink-meta-label", "Backed by mint"));
            const metaVal = el("span", "cashlink-meta-value", decoded.mintHost);
            metaVal.title = decoded.mint;
            meta.appendChild(metaVal);
            card.appendChild(meta);

            // Spent / Pending banner (hidden unless NUT-07 check reports non-unspent)
            const spentNotice = el("div", "cashlink-spent-notice");
            spentNotice.hidden = true;
            card.appendChild(spentNotice);

            // Claimable container (hidden if all proofs are already SPENT)
            const claimableBody = el("div", "cashlink-claimable-body");
            let instantClaimSubmitBtn = null;

            // Primary Actions
            const actions = el("div", "cashlink-actions");

            const openWalletLink = el("a", "cashlink-btn-primary", "Open in Cashu Wallet");
            openWalletLink.href = `cashu:${decoded.raw}`;
            actions.appendChild(openWalletLink);

            const btnRow = el("div", "cashlink-btn-row");

            const copyBtn = el("button", "cashlink-btn-secondary", "Copy Token");
            copyBtn.type = "button";
            copyBtn.addEventListener("click", async () => {
                try {
                    await navigator.clipboard.writeText(decoded.raw);
                    copyBtn.textContent = "Copied!";
                    setTimeout(() => {
                        copyBtn.textContent = "Copy Token";
                    }, 2200);
                } catch {
                    copyBtn.textContent = "Select Below";
                }
            });
            btnRow.appendChild(copyBtn);

            const clearBtn = el("button", "cashlink-btn-secondary", "Clear Link");
            clearBtn.type = "button";
            clearBtn.title = "Remove token from the browser address bar";
            clearBtn.addEventListener("click", () => {
                clearTokenFromUrl();
                clearBtn.textContent = "Link Cleared";
                clearBtn.disabled = true;
            });
            btnRow.appendChild(clearBtn);

            actions.appendChild(btnRow);
            claimableBody.appendChild(actions);

            // Unified Instant Browser Claim (Lightning address, BOLT11 invoice, or MTN MoMo when >= 100 RWF)
            if (!decoded.isP2pkLocked && (decoded.unit === "sat" || decoded.unit === "sats")) {
                claimableBody.appendChild(el("div", "cashlink-divider", "or claim instantly"));

                const claimForm = el("form", "cashlink-ln-form");
                const momoEstEl = el("div", "cashlink-momo-est");
                momoEstEl.hidden = true;
                claimForm.appendChild(momoEstEl);

                const inputWrap = el("div", "cashlink-ln-input-wrap");

                const claimInput = el("input", "cashlink-ln-input");
                claimInput.type = "text";
                claimInput.placeholder = "0788 123 456, LN address, or invoice";
                claimInput.setAttribute("aria-label", "Mobile Money number, Lightning address, or invoice");
                claimInput.autocomplete = "off";
                claimInput.spellcheck = false;

                const claimSubmit = el("button", "cashlink-ln-submit", "Claim");
                claimSubmit.type = "submit";
                instantClaimSubmitBtn = claimSubmit;

                inputWrap.appendChild(claimInput);
                inputWrap.appendChild(claimSubmit);
                claimForm.appendChild(inputWrap);

                const statusBox = el("div", "cashlink-status");
                statusBox.hidden = true;
                claimForm.appendChild(statusBox);

                let momoEligible = false;

                claimForm.addEventListener("submit", async (e) => {
                    e.preventDefault();
                    const dest = claimInput.value.trim();
                    if (!dest) {
                        statusBox.hidden = false;
                        statusBox.className = "cashlink-status cashlink-status--error";
                        statusBox.textContent = momoEligible
                            ? "Enter a Lightning address, invoice, or MTN MoMo number."
                            : "Enter a Lightning address or invoice first.";
                        claimInput.focus();
                        return;
                    }

                    const normalizedPhone = normalizeRwandaMomoPhone(dest);
                    if (normalizedPhone && !momoEligible) {
                        statusBox.hidden = false;
                        statusBox.className = "cashlink-status cashlink-status--error";
                        statusBox.textContent =
                            "Mobile Money claim requires at least 100 RWF. Claim via Lightning or Open in Cashu Wallet instead.";
                        return;
                    }

                    claimSubmit.disabled = true;
                    claimInput.disabled = true;
                    claimSubmit.textContent = "Claiming…";
                    statusBox.hidden = false;
                    statusBox.className = "cashlink-status";
                    statusBox.textContent = normalizedPhone
                        ? "Preparing Mobile Money payout…"
                        : "Preparing Lightning claim…";

                    try {
                        if (normalizedPhone) {
                            const result = await claimToMomo(decoded, normalizedPhone, (msg) => {
                                statusBox.textContent = msg;
                            });
                            mainPill.textContent = "Claimed";
                            mainPill.className = "cashlink-pill cashlink-pill--success";
                            statusBox.className = "cashlink-status cashlink-status--success";
                            statusBox.textContent = `Sent ${result.rwfAmount.toLocaleString()} RWF to ${result.phone}! You can safely close this page.`;
                        } else {
                            const result = await claimToLightning(decoded, dest, (msg) => {
                                statusBox.textContent = msg;
                            });
                            mainPill.textContent = "Claimed";
                            mainPill.className = "cashlink-pill cashlink-pill--success";
                            statusBox.className = "cashlink-status cashlink-status--success";
                            statusBox.textContent = `Sent ₿${result.sendSats.toLocaleString()} to Lightning! You can safely close this page.`;
                        }
                        claimSubmit.textContent = "Claimed";
                        clearTokenFromUrl();
                    } catch (err) {
                        const msg = err instanceof Error ? err.message : String(err);
                        statusBox.className = "cashlink-status cashlink-status--error";
                        if (!normalizedPhone && msg.toLowerCase().includes("failed to fetch")) {
                            statusBox.textContent =
                                "Your browser blocked direct mint access (CORS). Tap Copy Token and paste it into BitNotes or any Cashu wallet.";
                        } else {
                            statusBox.textContent = msg;
                        }
                        claimSubmit.disabled = false;
                        claimInput.disabled = false;
                        claimSubmit.textContent = "Claim";
                    }
                });

                claimableBody.appendChild(claimForm);

                // Fetch live RWF rate to show fiat equivalent & enable MoMo phone input when >= 100 RWF
                fetchSatsPerRwf()
                    .then((satsPerRwf) => {
                        const { grossRwf, netRwf } = estimateMomoPayoutRwf(decoded.totalAmount, satsPerRwf);
                        if (grossRwf > 0) {
                            subAmountEl.textContent = `${decoded.totalAmount.toLocaleString()} ${decoded.totalAmount === 1 ? "sat" : "sats"} · ≈ ${grossRwf.toLocaleString()} RWF`;
                        }
                        if (netRwf >= MIN_MOMO_RWF && netRwf <= MAX_MOMO_RWF) {
                            momoEligible = true;
                            claimInput.placeholder = "0788 123 456, LN address, or invoice";
                            momoEstEl.hidden = false;
                            momoEstEl.textContent = "";
                            momoEstEl.appendChild(document.createTextNode("Lightning or MTN MoMo ("));
                            momoEstEl.appendChild(el("strong", "", `≈ ${netRwf.toLocaleString()} RWF`));
                            momoEstEl.appendChild(document.createTextNode(")"));
                        }
                    })
                    .catch(() => {
                        // Rate lookup failed; Lightning claim remains available
                    });
            } else if (decoded.isP2pkLocked) {
                const lockNote = el(
                    "div",
                    "cashlink-status",
                    "This ecash token is P2PK-locked to a specific recipient key. Open it in BitNotes or copy the token to claim with the matching wallet."
                );
                claimableBody.appendChild(lockNote);
            }

            // Expandable raw token fallback
            const details = el("details", "cashlink-token-details");
            details.appendChild(el("summary", "", "View raw ecash token"));
            details.appendChild(el("div", "cashlink-token-box", decoded.raw));
            claimableBody.appendChild(details);
            card.appendChild(claimableBody);

            // Check NUT-07 spend state immediately so already-claimed links don't waste the user's time
            checkTokenSpendState(decoded.mint, decoded.proofs).then((spendState) => {
                if (!overlay.isConnected || !spendState || spendState === "UNSPENT") return;
                if (spendState === "SPENT") {
                    mainPill.textContent = "Already Claimed";
                    mainPill.classList.add("cashlink-pill--spent");
                    hero.classList.add("is-spent");
                    claimableBody.hidden = true;
                    spentNotice.hidden = false;
                    spentNotice.innerHTML = "";
                    spentNotice.appendChild(
                        el("strong", "cashlink-spent-title", "This Cash Link has already been claimed")
                    );
                    spentNotice.appendChild(
                        el(
                            "p",
                            "cashlink-spent-desc",
                            "The ecash in this link was already redeemed and can no longer be claimed."
                        )
                    );
                    const homeBtn = el("button", "cashlink-btn-secondary", "Visit BitNotes");
                    homeBtn.type = "button";
                    homeBtn.addEventListener("click", () => {
                        clearTokenFromUrl();
                        closeOverlay();
                    });
                    spentNotice.appendChild(homeBtn);
                } else if (spendState === "PENDING") {
                    mainPill.textContent = "Claim In Progress";
                    mainPill.classList.add("cashlink-pill--spent");
                    spentNotice.hidden = false;
                    spentNotice.innerHTML = "";
                    spentNotice.appendChild(
                        el("strong", "cashlink-spent-title", "Claim currently in progress")
                    );
                    spentNotice.appendChild(
                        el(
                            "p",
                            "cashlink-spent-desc",
                            "Someone is already redeeming this Cash Link on the mint."
                        )
                    );
                    if (instantClaimSubmitBtn) instantClaimSubmitBtn.disabled = true;
                } else if (spendState === "PARTIALLY_SPENT") {
                    mainPill.textContent = "Partially Claimed";
                    mainPill.classList.add("cashlink-pill--spent");
                    spentNotice.hidden = false;
                    spentNotice.innerHTML = "";
                    spentNotice.appendChild(
                        el("strong", "cashlink-spent-title", "Part of this link was already claimed")
                    );
                    spentNotice.appendChild(
                        el(
                            "p",
                            "cashlink-spent-desc",
                            "Some proofs in this Cash Link are already spent, so instant claiming may fail."
                        )
                    );
                }
            });
        }

        shell.appendChild(card);

        // Download BitNotes strip
        const env = window.ENV || {};
        if (env.APK_LINK || env.MAC_LINK) {
            const dlStrip = el("div", "cashlink-download-strip");
            dlStrip.appendChild(el("p", "", "New to BitNotes? Download the wallet to claim & spend ecash:"));
            const links = el("div", "cashlink-download-links");
            if (env.APK_LINK) {
                const apk = el("a", "cashlink-dl-btn", "Download for Android");
                apk.href = env.APK_LINK;
                links.appendChild(apk);
            }
            if (env.MAC_LINK) {
                const mac = el("a", "cashlink-dl-btn", "Download for macOS");
                mac.href = env.MAC_LINK;
                links.appendChild(mac);
            }
            dlStrip.appendChild(links);
            shell.appendChild(dlStrip);
        }

        shell.appendChild(
            el(
                "p",
                "cashlink-privacy",
                "This link is bearer cash. Your ecash token stays locally in your browser and is never sent to BitNotes servers."
            )
        );

        overlay.appendChild(shell);
        document.body.appendChild(overlay);
        document.body.classList.add("cashlink-active");
        currentOverlay = overlay;
    }

    function checkCashLink() {
        const token = extractTokenFromLocation();
        if (token) {
            renderClaimView(token);
        }
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", checkCashLink);
    } else {
        checkCashLink();
    }
    window.addEventListener("hashchange", checkCashLink);
})();
