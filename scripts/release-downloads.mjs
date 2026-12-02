#!/usr/bin/env node
/**
 * Fetches GitHub Releases download counts for BitNotes (free public GitHub API).
 *
 * Usage:
 *   node scripts/release-downloads.mjs
 *   GITHUB_TOKEN=ghp_... node scripts/release-downloads.mjs   # optional, raises rate limit
 */

const REPO = 'nyamuniga/paper-bitcoin';
const API_URL = `https://api.github.com/repos/${REPO}/releases?per_page=100`;

const headers = {
  Accept: 'application/vnd.github+json',
  'User-Agent': 'bitnotes-release-downloads',
};

if (process.env.GITHUB_TOKEN) {
  headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
}

const response = await fetch(API_URL, { headers });

if (!response.ok) {
  const body = await response.text();
  console.error(`GitHub API error (${response.status}): ${body}`);
  process.exit(1);
}

const releases = await response.json();

let totalApk = 0;
let totalMac = 0;
let totalOther = 0;

const rows = releases.map((release) => {
  let apk = 0;
  let mac = 0;
  let other = 0;

  for (const asset of release.assets ?? []) {
    const count = asset.download_count ?? 0;
    const name = (asset.name ?? '').toLowerCase();
    if (name.endsWith('.apk')) {
      apk += count;
    } else if (name.endsWith('.dmg')) {
      mac += count;
    } else {
      other += count;
    }
  }

  totalApk += apk;
  totalMac += mac;
  totalOther += other;

  return {
    Release: release.tag_name,
    Published: release.published_at ? release.published_at.slice(0, 10) : '-',
    'Android (.apk)': apk,
    'macOS (.dmg)': mac,
    Other: other,
    Total: apk + mac + other,
  };
});

console.log(`\nGitHub Release Downloads — ${REPO}\n`);
console.table(rows);
console.log(
  `Grand Total: ${totalApk + totalMac + totalOther} ` +
    `(Android: ${totalApk}, macOS: ${totalMac}, Other: ${totalOther})\n`
);
