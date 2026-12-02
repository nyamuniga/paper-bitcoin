# BitNotes / Physical Ecash

**Current version: 0.1.20.** A Rust implementation of the [Cashu](https://github.com/cashubtc/nuts) blind-signature protocol for physical bearer notes and self-custodial ecash.

## Overview

Paper notes with tamper-evident seals represent redeemable Bitcoin value. Tokens are issued by Cashu-compatible mints using DHKE blind signatures, encoded into printable SVG notes, and can be verified offline before redemption via Lightning. 

The application goes beyond simple eCash management by providing **Lightning Addresses (via npub.cash)** and **seamless fiat integration (Mobile Money via Blink)**, creating a unified bridge between traditional finance and the Lightning Network.

```
┌──────────┐   blind sign   ┌──────────┐   SVG note   ┌──────────┐
│  Wallet  │─────────────→  │   Mint   │ ←─────────── │  Printer │
└──────────┘                └──────────┘               └──────────┘
     │                           │
     │ verify (offline)          │ redeem (online)
     ↓                           ↓
┌──────────┐               ┌──────────┐
│ Verifier │               │ Gateway  │
└──────────┘               └──────────┘
```

## Real-World Applications

Physical eCash bridges the gap between the abstract Lightning Network and tangible human cash. Some immediate use cases include:
- **The Ultimate Onboarding & Gifting Tool:** Hand someone a beautifully printed $10 Bitcoin note in a birthday card. They don't need an app or knowledge of Lightning to hold the value. They can scan it to claim the funds whenever they are ready.
- **Tipping:** Leave a 5,000 satoshi physical tip at a restaurant for a waiter who doesn't have a wallet yet.
- **Offline Circular Economies:** In places like farmers' markets or areas with spotty internet, a physical note can trade hands 50 times completely offline with zero fees and instant settlement. Only the final merchant needs to scan it.
- **Event "Drink Tickets":** Conferences can issue physical multi-mint notes as tickets. Vendors accept them physically and sweep them into their Lightning nodes at the end of the night, without having to trust the conference organizers.
- **Privacy-Preserving Cash:** When you hand someone a physical eCash note, there is zero digital footprint of that specific transaction. It is the ultimate privacy tool. A privacy advocate could issue a bunch of notes using their home node, go to a meetup, and trade them for goods with zero on-chain or Lightning surveillance possible until the final redemption.
- **Frictionless Remittances:** A user receives a physical eCash note from a relative abroad, scans it, and instantly withdraws the funds to their local Mobile Money account (e.g., Rwandan Francs) using the integrated Blink proxy.
- **Self-Custodial Savings:** Users can accumulate small amounts of eCash from physical notes or Lightning payments and hold them securely in their local wallet.

## Wallet features

- **Physical Paper Notes (Bearer & P2PK-Locked):** Print multi-mint SVG bearer notes funded via Lightning or directly from local balance, with optional **NUT-11 P2PK locking** to a recipient `npub`/hex public key, optional locktime expiry, issuer refund key, and offline Public QR verification.
- **Ecash & Offline Pocket Change:** Send and receive Cashu tokens (`cashuA`/`cashuB`) with automatic pocket-change denomination splitting (`1`–`64` sat buffer) and nearest-amount offline send suggestions when a mint is unreachable.
- **QR Ecash Invoices:** Single-use NUT-18 `creqA` requests over NIP-17 saved in History, compatible request scanning, and delivery retries using the same saved token. NFC is not supported.
- **Bitcoin (Lightning & On-Chain):** Self-custodial Lightning and on-chain Bitcoin sends/receives via Breez SDK – Spark, plus Lightning Addresses via `npub.cash`.
- **USD Stable Balance:** Optional conversion of part of an existing ecash balance into a Dollar balance, with protected review quotes, explicit fee/movement-buffer breakdowns, and durable recovery journals.
- **Mobile Money:** Send and receive Mobile Money (RWF) via the integrated Blink proxy (`Send Mobile Money` / `Receive Mobile Money`).
- **BTC/USD Balance Carousel & Mint Discovery:** Swipeable BTC/USD balance card with display currencies including BTC, USD, and RWF, plus mint discovery backed by `audit.imf.gg`.

Dollar holdings use a dollar-linked digital asset, not a bank deposit. Ecash depends on its issuing mint. See [security policy](SECURITY.md) for the trust boundaries and [release guide](RELEASING.md) for publishing prerequisites.

## Installation

**macOS (Homebrew)** — installs the `bitnotes` CLI binary:

```bash
brew install nyamuniga/tap/bitnotes
```

## Quick Start

Use Node.js 24 (`nvm use`), stable Rust and [Tauri platform prerequisites](https://v2.tauri.app/start/prerequisites/). Copy the public constants template to the ignored `constants.local.ts` file and configure optional integrations there. Uncomment and fill the template fields locally before building. Frontend environment values are visible in app bundles, so privileged credentials must stay on the backend.

You can run the system purely from the command line, or use the modern Tauri desktop/mobile app.

### Running the App (Frontend UI)

```bash
cd cashu-app
npm ci
cp src/constants.example.ts src/constants.local.ts
npm run tauri dev
```

### Building for Production

You can build the app for multiple platforms. Note that for macOS builds on headless environments (like CI), you may need to bypass the Finder automation script by setting `CI=true`.

**macOS:**
```bash
CI=true npm run tauri build
```

**Windows:**
```bash
npm run tauri build --target x86_64-pc-windows-msvc
```

**Linux:**
```bash
npm run tauri build
```

**Android:**
```bash
npm run tauri android build
```

**iOS:**
```bash
npm run tauri ios build
```

### Running the CLI

If you run `cargo run -p ecash-cli` without any subcommands, you will enter an **interactive menu**.

Alternatively, you can use the available subcommands directly:

| Command | Description |
|---------|-------------|
| `init` | Create a new wallet |
| `recover` | Recover a wallet using a 12-word seed phrase |
| `migrate` | Migrate an old wallet format to the new format |
| `info` | Display wallet status, mint balances, and keys |
| `issue` | Issue a physical note (`--direct`, `--p2pk`, `--locktime`, `--refund-pubkey`) |
| `verify` | Verify a note's integrity and cryptographic proofs |
| `redeem` | Redeem a note (supports `--direct` to sweep to balance) |
| `pay` | Pay a standard Lightning invoice (`bolt11`) |
| `history` | View your transaction history |
| `resume` | Resume/recover a pending or failed transaction |

By default, the CLI uses a remote mint.

```bash
# Build
cargo build --release

# Run step by step:
cargo run -p ecash-cli -- init                  # create wallet

# Issue 1000 sat note via Lightning payment → ./notes/
cargo run -p ecash-cli -- issue 1000

# Issue 1000 sat note directly from wallet balance
cargo run -p ecash-cli -- issue 1000 --direct

# Issue a NUT-11 P2PK-locked note (with optional locktime + refund key)
cargo run -p ecash-cli -- issue 1000 --direct \
  --p2pk npub1... \
  --locktime 1893456000 \
  --refund-pubkey npub1...

# Save payload to file
echo 'ECASHZ:NCFOA0/...' > note.txt

# Verify using the file
cargo run -p ecash-cli -- verify "$(cat note.txt)"

# Redeem via Lightning invoice payout
cargo run -p ecash-cli -- redeem "$(cat note.txt)"

# Redeem directly to wallet balance
cargo run -p ecash-cli -- redeem "$(cat note.txt)" --direct
```

## Production

Follow [RELEASING.md](RELEASING.md) for dependency audits, file hygiene, version checks, native device testing and release asset ordering. The website is maintained in `website/`; publish its matching GitHub assets before deploying new download URLs.

You can point `ECASH_MINT_URL` at any other real Cashu mint:

```bash
export ECASH_MINT_URL=https://mint.28waves.com
cargo run -p ecash-cli -- issue 1000
```

## Workspace Structure

| Crate | Purpose |
|-------|---------|
| `ecash-core` | Cashu NUT-00 DHKE blind signatures + shared types |
| `ecash-wallet` | Multi-mint wallet client + proof management |
| `ecash-encoder` | Physical note SVG generator (encodes block height + QR) |
| `ecash-verifier` | Offline integrity & format verifier |
| `ecash-cli` | End-to-end CLI (`bitnotes` binary) |
| `cashu-app` | Native Tauri React frontend (Desktop/Mobile) with QR scanning |

## Security & Architecture Notes

- This is a **prototype**. Cryptographic code has not been audited.
- Full blind-signature verification at redemption is done server-side by the mint.
- **Direct Issuance & Redemption**: Notes can be funded directly from and redeemed directly back to your local ecash wallet without incurring Lightning Network routing fees. The DLEQ proofs are securely preserved and transferred into the note's compact payload.
- **NUT-15 Multi-Path Payments (MPP)**: The system supports redeeming a single note containing tokens from multiple independent mints via a unified Lightning invoice payment. If any leg of the MPP payment fails due to routing errors, the backend gracefully recovers the unspent note proofs directly into your local wallet to ensure no funds are lost.
- **QR Code Robustness**: Our QR processing features case-insensitive prefix decoding to seamlessly support third-party hardware scanners, mobile keyboards, and various OCR tools which might alter capitalization.

- **NUT-11 P2PK Physical Notes (`v0x04`):** Issue and redeem single- or multi-mint physical notes optionally locked to a recipient secp256k1/Nostr (`npub`) public key, with optional locktime and issuer refund keys. All selected mints are verified for NUT-11 support before locking funds. Offline Public QR verification (`NUT-12` DLEQ + lock-bound validation hash) works for anyone without a private key, while redemption enforces BIP-340 Schnorr witness signing both locally and at the mint.
- **Hybrid Transaction History Engine:** Raw Lightning operations from the Rust backend are stitched to local UI state (`zustand`) using quote IDs and strict timestamp heuristics, providing accurate user-facing labels for Mobile Money transfers alongside adaptive pending-transaction reconciliation.

## References

- [Technical Documentation](TECHNICAL_DOCUMENTATION.md) — Hub-and-Spoke routing, `v0x04` P2PK notes, offline verification, and workspace architecture.
- [Stable Balance](cashu-app/STABLE_BALANCE.md) & [Conversion Quotes](CONVERSION_QUOTES.md) — USD stable balance conversions, protected review quotes, and recovery.
- [Ecash Payments](cashu-app/ECASH_PAYMENTS.md) — QR ecash invoices, NIP-17 delivery, and offline pocket-change sending.
- [Contributing](CONTRIBUTING.md) & [Security Policy](SECURITY.md) — architecture map, verification commands, and trust boundaries.

1. [Cashu NUTs](https://github.com/cashubtc/nuts) — protocol specification
2. [Cashu Dev Kit](https://github.com/cashubtc/cdk) — reference implementation
3. [k256](https://docs.rs/k256) — secp256k1 elliptic curve operations
