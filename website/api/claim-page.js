const fs = require("fs");
const path = require("path");

const CANONICAL_ORIGIN = "https://bit-notes.com";
const CLAIM_TITLE = "You received Bitcoin ecash — BitNotes Cash Link";
const CLAIM_DESCRIPTION =
    "Tap to claim instantly to Mobile Money, Lightning, or any Cashu wallet.";

let cachedClaimHtml = null;

function buildClaimHtml() {
    if (cachedClaimHtml !== null) return cachedClaimHtml;
    const htmlPath = path.join(process.cwd(), "index.html");
    const baseHtml = fs.readFileSync(htmlPath, "utf8");
    const ogUrl = `${CANONICAL_ORIGIN}/claim`;
    const ogImage = `${CANONICAL_ORIGIN}/assets/logo.png`;

    const metaBlock = [
        `<title>${CLAIM_TITLE}</title>`,
        `<meta name="description" content="${CLAIM_DESCRIPTION}">`,
        `<meta property="og:type" content="website">`,
        `<meta property="og:site_name" content="BitNotes">`,
        `<meta property="og:url" content="${ogUrl}">`,
        `<meta property="og:title" content="${CLAIM_TITLE}">`,
        `<meta property="og:description" content="${CLAIM_DESCRIPTION}">`,
        `<meta property="og:image" content="${ogImage}">`,
        `<meta name="twitter:card" content="summary">`,
        `<meta name="twitter:title" content="${CLAIM_TITLE}">`,
        `<meta name="twitter:description" content="${CLAIM_DESCRIPTION}">`,
        `<meta name="twitter:image" content="${ogImage}">`,
    ].join("\n    ");

    cachedClaimHtml = baseHtml
        .replace(/<title>[\s\S]*?<\/title>/i, "")
        .replace(/<meta\s+name="description"[\s\S]*?>/i, "")
        .replace(/<meta\s+property="og:type"[\s\S]*?>/i, "")
        .replace(/<meta\s+property="og:title"[\s\S]*?>/i, "")
        .replace(/<meta\s+property="og:description"[\s\S]*?>/i, "")
        .replace(/<meta\s+property="og:image"[\s\S]*?>/i, "")
        .replace(/<head>/i, `<head>\n    ${metaBlock}`);

    return cachedClaimHtml;
}

module.exports = function handler(req, res) {
    if (req.method !== "GET" && req.method !== "HEAD") {
        res.status(405).setHeader("Allow", "GET, HEAD").end("Method Not Allowed");
        return;
    }

    let html;
    try {
        html = buildClaimHtml();
    } catch {
        res.status(500).end("Unable to render claim page");
        return;
    }

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=300, s-maxage=3600");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    res.status(200).send(req.method === "HEAD" ? "" : html);
};
