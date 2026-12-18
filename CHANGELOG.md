# Changelog

All notable changes to the Bitnotes / Physical Ecash project will be documented in this file.

## [Unreleased]

## [0.2.5] - 2026-12-18

### Fixed
- **Bulletproof Failed On-Chain Send Rollback:** Fixed a bug where failed on-chain Bitcoin sends could leave funds stranded in the Spark bridge or bury the rollback sweep under an older receive placeholder's timestamp (causing it to falsely expire). Failed sends now immediately verify the live Spark balance, sweep funds back with an adaptive Lightning fee buffer, keep the rollback visible at the top of History, and show a clear confirmation message.

### Added
- **Recover On-Chain Bridge (Settings → Wallet Management):** Added a one-tap recovery option to inspect the Spark bridge balance and sweep any stranded sats back into your wallet with clear status feedback.

## [0.2.4] - 2026-12-18

### Added
- **Android Deep-Link Support (`cashu:`, `lightning:`, `bitcoin:`):** Registered BitNotes as a handler for Cashu, Lightning, and Bitcoin links on Android so tapping **Open in Cashu Wallet** (or any `cashu:`, `lightning:`, or `bitcoin:` link) shows BitNotes in the app chooser and routes directly to the matching receive or payment screen after unlock.
- **Website Cash Link Spent Detection:** Opening a Cash Link at `bit-notes.com/claim#token=...` now checks proof spend state directly against the mint (NUT-07) and immediately marks already-claimed links instead of letting users waste time trying to redeem them.
- **Unified Website Download Modal:** Consolidated website download buttons into a single **Download BitNotes App** button opening a modal with Zapstore, Android APK, and macOS Desktop options.

### Fixed
- **Lightning Send Timeout & Status Reconciliation:** Lowered melt request timeout from 120s to 45s, added melt-quote recovery on HTTP 5xx/timeout responses, queried the authoritative melt quote first during status checks, and refreshed wallet state after failed/pending sends.
- **Duplicate Startup Ecash Toast:** Persisted non-reversible fingerprints of claimed open Cashu payments and guarded notifications against idempotent Nostr replays on app launch.
- **Done Button Navigation on Cashu Requests:** Clicking **Done** on the success overlay after paying an ecash request now navigates cleanly back to the Home screen.

## [0.2.3] - 2026-12-17

### Added
- **Unified Send To Page:** New single-entry **Send** flow accepting phone numbers, Lightning addresses, on-chain Bitcoin addresses, BOLT11 invoices, Cashu requests (`creqA...`), and contact names in one input, alongside quick **Send Cash Link**, **Print Paper Note**, Address Book picker, and scrollable recent contacts.
- **Swipeable Receive From Page:** Unified **Receive** screen with a swipeable QR carousel for Lightning Address, On-Chain Bitcoin, and amountless Cashu Requests (`creqA...`), each with protocol-branded QR logos, inline Lightning username editing, centered Copy/Share/Print actions, an in-place **Create Invoice** bottom sheet, and a **Mobile Money** shortcut.
- **Amountless Cashu Request Payments & Same-Wallet Support:** Added full flow to receive and pay open (amountless) NUT-18 Cashu requests via Nostr, including same-wallet sends.
- **Native Share Sheet (Android & Desktop):** Added Share Token, Share Cash Link, and Copy actions on generated ecash tokens using Android's native share sheet (`NativeSharePlugin`).
- **Website Cash Link Claim:** Recipients opening `bit-notes.com/claim#token=...` can decode and claim ecash links directly in the browser to Lightning, MTN Mobile Money (RWF), or any Cashu wallet, with a private Cash Link social preview card.

### Changed
- **Faster Lightning Sends & Receives:** Parallelized melt quotes with mint keyset/key fetches, pre-warmed mint caches on Send, pre-fetched BOLT11 melt quotes on the Lightning review screen, tightened Lightning Address claim polling (2.5s while static QR is visible, 15s foreground fallback), and removed redundant pre-claim disk writes.
- **Streamlined Scan & Review Screens:** Simplified the Scan screen to fit any viewport height and route valid scans directly; unified Lightning and Cashu payment review screens to match the Mobile Money review layout; updated input placeholders with concrete examples.

### Fixed
- **Deferred Pending Ecash Cleanup:** Re-claiming or checking already-claimed deferred `ReceiveEcash` transactions now updates status cleanly and prunes stale duplicate `Pending` entries.
- **On-Chain Invoice Settlement Detection:** Fixed an issue where creating an on-chain invoice on a reusable static Bitcoin address could falsely trigger an instant received overlay from prior deposits.

## [0.2.2] - 2026-12-14

### Added
- **Encrypted Wallet Backup to Nostr & One-Step Seed Recovery:** Automatic (enabled by default, with an opt-out switch in Settings → Wallet Backup) and manual NIP-44 v2 encrypted backups (`kind: 30078`) of active mint URLs, custom Nostr key, relays, preferred mint, and Address Book contacts to Nostr relays using a domain-separated seed-derived backup key. Entering a 24-word recovery phrase automatically discovers the backup and shows a confirmation preview listing discovered mints, contact/relay counts, and the resolved `npub` before restoring.
- **Restore Transaction by Quote ID:** Added **Restore by Quote ID** (accessible from History and Settings → Wallet Management) with `MintBalancePicker` and automatic mint/melt quote detection to inspect live quote state, claim paid unminted Lightning quotes with crash-safe durability checkpoints, recover already-issued proofs, track unpaid quotes, or reconcile melt quotes with payment preimage display.
- **Biometric Unlock (macOS & Android):** Added strict hardware-backed biometric unlock using macOS Touch ID (`LocalAuthentication` + Keychain) and Android `BiometricPrompt` + `AndroidKeyStore` `CryptoObject`, with automatic prompt on cold launch, passphrase fallback on cancel, and a toggle in Settings → Wallet Management while keeping Recovery Phrase and `nsec` passphrase-only.

### Changed
- **Mobile Money Currency Swapping:** Mobile Money RWF amount entry now swaps against the user's selected display currency (or sats when currency is RWF or BTC).

## [0.2.1] - 2026-12-10

### Added
- **Transaction Currency Estimates:** Display compact `~` preferred-currency estimates on all transaction cards and below the hero amount in transaction details, clamping sub-minimum non-zero amounts cleanly (e.g. `<$0.01`, `<1 RWF`).
- **Swappable Fiat / Sats Amount Entry:** Added an interactive currency estimate pill below the amount across Send/Receive Bitcoin, Send/Receive Ecash, Mobile Money Top Up/Cash Out, and Paper Note issuance with spring motion animation to enter amounts in fiat/RWF or sats interchangeably.
- **Main Scanner P2PK Pubkey Recognition:** Main Scan page now recognizes `npub1...`, `nostr:npub1...`, and 64/66-character hex pubkeys and routes directly to Send Ecash with the lock pubkey pre-filled.

### Changed
- **Native Full-Sheet Bottom Sheet Drag:** Bottom sheets can now be dragged down from anywhere on the sheet panel when scrolled to the top, while preserving inner scrolling when scrolled down.
- **Auto-Fit Amount Typography:** Large amounts in `AmountDisplay` dynamically scale down to stay on a single crisp line without wrapping.
- **Privacy Balance Masking on Mints Page:** Hiding balance on the Home card now also masks per-mint balances on the Mints page.

## [0.2.0] - 2026-12-09

### Added
- **Optional NUT-11 P2PK Multi-Mint Physical Notes (`v0x04`):** Issue single- or multi-mint paper notes optionally locked to a recipient secp256k1/Nostr (`npub`) public key, with optional locktime expiry and issuer refund key across both Lightning-funded (Hub-and-Spoke) and direct wallet-balance issuance, plus CLI flags (`--p2pk`, `--locktime`, `--refund-pubkey`) and interactive CLI prompts.
- **Offline Verification & Schnorr Witness Redemption for P2PK Notes:** Public QR offline verification validates NUT-12 DLEQ proofs and lock-bound validation hashes without requiring a private key; redemption enforces recipient/refund authorization and attaches BIP-340 Schnorr witnesses automatically across direct sweeps, NUT-15 MPP melts, and legacy consolidation melts.
- **Circular-Economy Physical Notes & Batch Printing:** Added issuer attestation (`npub` formatting on printed notes, own-issuer recognition, and issuer Lightning Address resolution), printable batch cut-sheet PDFs with embedded artwork, polished verification checklists, and mobile-responsive batch summary/success screens.
- **Offline Ecash Pocket Change & Suggestions:** Online receives and swaps proactively maintain a `2×` buffer of `1`–`64` sat denominations (`split_for_pocket_change`), and offline sends suggest verified nearest lower/higher sendable amounts (`nearest_offline_amounts`) when exact proofs are unavailable.
- **Lightning Address Domain Migration & Branded QR Export:** Added Lightning Address migration to `bit-notes.com` with offline handle preservation, styled Lightning Address QR cards, icon actions, and branded PNG export.
- **Transaction History Filtering & Richer Details:** Replaced the manual refresh button on History with a filter sheet (direction, type, status, timeframe) and active filter chips, and added MoMo recipient phone numbers, Lightning invoices/addresses, and Address Book contact matching to transaction details.
- **Conversion Review Fee Breakdown:** Protected conversion reviews display `Estimated spend`, `Fees`, and `Movement buffer` separately.
- **Website Updates:** Replaced How It Works with an interactive multi-mint issuance and redemption animation, and added Umami download tracking and GitHub Releases download helpers.

### Changed
- **Send/Receive Performance Overhaul (Tiers 0–3):**
  - Cached Argon2id wallet encryption keys, switched wallet backups to O(1) hard links, eliminated redundant wallet saves and mint metadata RTTs, and added an exact-proof melt fast-path.
  - Parallelized multi-mint operations, eliminated O(N) scaling bottlenecks in proof/DLEQ/P2PK paths, added lock-free `Arc<WalletReadSnapshot>` reads, and reused NWC clients.
  - Added per-relay Nostr delivery racing, fixed NIP-59 push notifications, coalesced wallet refreshes, deduplicated history fetches, and sped up Ecash/scan/QR flows.
  - Optimized Spark (warm SDK, parallel setup, event-driven settlement waits), Stable conversions (cached Spark address, parallel setup), MoMo (Blink prefetch, parallel entry, journal coalescing), zero-ms paste/scan LNURL validation, active Lightning QR polling, and progressive mint settlement backoff.
- **Virtualized History & Compact Summary/Detail IPC:** Added compact `TransactionSummary` IPC with on-demand `get_transaction_detail` loading and a zero-dependency virtualized transaction list capable of scrolling smoothly through thousands of transactions.
- **Send/Receive Action Menu, Navigation & Visual Polish:** Clarified Send/Receive action menus and Mobile Money titles, redesigned the Home BTC/USD swipeable balance carousel with sub-cent fiat display, scoped floating bottom navigation to bottom-nav routes, standardized safe-area-aware bottom-sheet max heights (`90dvh` mobile / `85dvh` desktop), and standardized `Ecash` spelling across the app and docs.
- **Mint Discovery Registry:** Switched public mint discovery in `DiscoverMints` to `audit.imf.gg`.
- **Codebase Cleanup, Bundle Splitting & Guardrails:** Removed dead code, unused assets, and obsolete dependencies; finalized clean-code separation for wallet operations/storage (`WalletStorage`, explicit `normalize_proofs_for_persistence()`), split initial entry JS below Vite's 500 kB threshold (`1,623 kB` → `310.85 kB` largest JS chunk, 0 warnings), and added CI guardrails (`check:format`, `check:boundaries`, `check:no-any`, `check:release`).

### Fixed
- **Fund-Safety Hardening:** Hardened state persistence, recovery paths, and guards across the wallet engine, Mobile Money, physical notes, conversions, Bitcoin, NWC, and Ecash flows, plus NUT-09 wallet recovery, quoted Spark sweep preservation, and explicit save-failure diagnostics.
- **History Navigation Glitch & Scroll Preservation:** Fixed the transition glitch when navigating to `/history` and preserved list scroll position when opening and closing transaction details.
- **Pending Lightning Reconciliation & Backoff:** Fixed stuck pending Lightning transactions by adding `Mint` polling, limiting Cashu polling suppression strictly to active in-flight foreground MoMo transfers, and adding age-based intervals with exponential error backoff (capped at 60s).
- **Conversion Quote Fitting:** Stopped double-counting swap fees in quote fitting, tightened funding quotes, and preserved valid quotes when an upward adjustment overshoots.
- **Scanner, Bottom Sheets & Build Stability:** Added camera cleanup guards, prevented batch sweep tray overlap, surfaced invoice QR errors cleanly with re-scan support and QR-only camera filtering, fixed UR progress pill sizing on Scan, preserved immediate taps after Android bottom-sheet pull-down, and ensured the `Buffer` polyfill initializes before `vendor-ur` and `cbor-sync`.

## [0.1.20] - Source metadata alignment

### Fixed

- Aligned app, Tauri, workspace, lockfile and website release metadata at 0.1.20. This records source preparation; it does not establish publication or availability of the corresponding app artifacts.

## [0.1.19] - 2026-11-13

## Changed
Raised Mobile Money HTTP timeouts for real-world 2G/3G links: connectTimeout 10s → 30s, whole-request deadline 30s → 60s. Existing receive_lightning, pay_invoice, and MoMo status calls inherit the new default.

Mint confirmation now budgets 20s per status check (up from 5s) and 90s total (up from 30s), so a single slow tick no longer consumes the entire window.

Pre-flight mint status check before invoice payment now uses a 20s deadline (up from 10s).

MoMo polling tolerates transient failures and keeps retrying until the configured POLLING_TIMEOUT_MS budget expires, instead of aborting on the first error.

Mobile Money submissions use a deterministic externalId derived from the transaction id (payment_<txId> / payout_<txId>), making retries idempotent on the backend.

## Added

Shared withRetries helper with exponential backoff and retryable-error classification, for idempotent payment-service reads. Not enabled for submissions pending backend dedupe confirmation.

ProxyRequestError now carries a retryable flag; network resets, timeouts, 5xx, 408, and 429 are flagged retryable, while INVALID_ENCRYPTED_REQUEST and 4xx are permanently non-retryable.

## Fixed

A single status-check timeout during Mobile Money verification no longer surfaces a false "recovery required" state for transfers that already succeeded. The initial status check now falls through to the polling loop on failure, and the poll loops wrap each attempt so a transient exception cannot silently end polling.

Definitive provider rejections from initiateMomoPaymentRequest and initiateMomoPayout (server returned status: 'failed' with a message) are now reported as submission: 'rejected' with retryable: false, instead of being collapsed into submission: 'unknown'. Users can retry immediately without being placed in recovery for what was a clean rejection.

checkStatus now propagates a permanent flag on non-retryable ProxyRequestErrors (e.g. stale app credentials) so poll loops stop early and surface the specific message rather than spinning until POLLING_TIMEOUT_MS.

------------------

## [0.1.18] - 2026-11-10

### Added
- Dedicated ecash, Bitcoin, top-up, and cashout pages with fixed headers and responsive amount entry, number pads, and actions.
- Scanned ecash token previews with QR codes, mint/value details, and a claim-later option available from recent activity and history.
- Top-up and cashout review screens showing the phone number, amount, and fees before confirmation.

### Changed
- Updated the Scan page to match the square QR scanner, paste field, and orange action-button style used for Bitcoin sends.
- Simplified Bitcoin deposit and send reviews, compacted navigation, and improved issue-note and conversion layouts on short screens.
- Synchronized app, workspace, and website versions and download URLs for 0.1.18.

### Fixed
- The first tap after swiping a bottom sheet closed is recognized immediately.
- The wallet mint selector applies a subtle page-wide blur while keeping its button and menu visible.
- Unavailable Dollar balances show a loading shimmer, and Mobile Money confirmation rejects worse terms than those reviewed.

### Conversion protection

- Conversion estimates refresh from a shared ticker while entering an amount. New reviews fix a minimum received and maximum spent for 60 seconds, with an explicit 3% movement allowance.
- Fund Bitcoin conversion headroom within the approved budget and enforce the source ceiling at the SDK pre-send boundary. Return unused Bitcoin automatically when the return threshold is met; preserve existing journals and never retry ambiguous sends.


---

## [0.1.17] - 2026-11-09

### Added
- Voluntary Bitcoin/Dollar conversions from existing ecash, with explicit review, durable recovery journals and the shared animated success overlay.
- Live review quotes refreshed every 20 seconds while visible, preserving the original spending ceiling and reusing payment invoices when possible.
- Persistent QR ecash payment requests, interoperable Cashu request encoding and authenticated NIP-17 delivery, resumable from History and Recent activity.
- Compact BTC/USD wallet tabs with swipe transitions, shared balance visibility, consistent Dollar formatting, and BTC as a selectable display currency.

### Fixed
- Both conversion directions use a five-attempt fee-fitting cap and short-lived observed fee hints. Receive invoices stay temporary through Review/rate refresh; only confirmation prepares the selected quote's recoverable receive transaction, without generating a replacement invoice.
- Mobile Money requests have bounded network waits, explicit update-required rejection handling, and restart recovery for saved initiation steps. Closing a transfer preserves uncertain/funded records; status recovery does not re-fund or re-submit cashouts.
- Pending Mobile Money transfers no longer take over new top-up/cashout forms. Saved transfers reconcile independently by ID, remain available for status checks, and cannot overwrite a new transfer when they finish.
- Completed Cashu receipts no longer report Pending during later checks; late network results cannot regress settled receipts.
- Typing conversion amounts no longer creates mint quotes. Review stops at the first valid fee-inclusive quote and respects mint retry delays.
- Conversion status reconciliation no longer waits for unrelated Spark sync/balance work when a Cashu receipt is authoritative.
- Simplified invoice payment review, fee totals, saved-token delivery retries, receive/request keypad and transaction actions.

### Release and security
- Removed NFC support and its platform permissions; QR/token payments remain supported.
- Replaced the private constants-file dependency with tracked, credential-free environment configuration and a public setup template.
- Removed authentication/payment-response, phone-number and proof-secret debug output.
- Corrected proxy encryption byte packing so generated AES keys are 32 bytes and IVs are 16 bytes, verified against independent AES-256-CBC/HMAC implementations.
- Updated npm/Rust dependencies, including k256 0.14 and patched cryptographic arithmetic, synchronized release versions and website downloads, and added release/file-hygiene checks and reproducible lockfiles.
- Updated contributor, configuration, security and release documentation. See the release guide for native device validation and advisory review requirements.

## [0.1.16] - 2026-11-06

### ⚡ Self-Custodial On-Chain Bitcoin via Breez SDK – Spark
- **Replaced FixedFloat with Breez SDK – Spark (`@breeztech/breez-sdk-spark`)**: Transitioned on-chain Bitcoin sends and deposits from custodial exchange swaps to a fully self-custodial Spark L2 bridge derived deterministically from the user's BIP39 wallet seed.
- **Exact Receiver Amount Guarantee (`feesExcluded` + Auto Deficit Top-Up)**: Calibrated pre-bridge cooperative exit fee estimation to match Spark SSP parameters (`750 sats` base service fee + `250 vB` L1 broadcast fee + Lightning bridge buffer) and added automatic deficit top-up (`spark_topup_for_send`) so recipients always receive the exact inputted satoshi amount on-chain.
- **Fee-Inclusive On-Chain Deposits & Mint Binding**: Added Spark L1 deposit claim + Lightning sweep fee estimation into BIP-21 deposit URIs/QR codes so users receive their full requested amount in Cashu, while strictly preserving the user-selected mint and deduplicating pending receive entries across app restarts.
- **Universal Bitcoin Address & BIP-21 Scanning**: Upgraded the Scan page (`Scan.tsx` & `bitcoinValidation.ts`) to detect on-chain Bitcoin addresses and BIP-21 URIs (`bitcoin:bc1q...?amount=...`) with instant pre-filled handoff to the Bitcoin send flow.
- **Security Hardening & Android Build Support**: Added AES-256-GCM encryption for stored credentials in `settings.bin`, memory zeroization for temporary seed buffers, automatic SDK disconnect on wallet lock/reset, and compile-time `.env` key injection via `build.rs` and Vite `envPrefix` for Android APK builds with zero hardcoded keys in source code.

## [0.1.15] - 2026-10-30

### 🔒 FixedFloat Security & In-Transit Encrypted Backend Proxy
- **Zero-Secret Client Architecture**: Removed direct client-side FixedFloat API credential requirements, protecting open-source binaries and mobile builds from API key exposure.
- **Secure Server Proxy Dispatch**: Routed swap limits, price quotes, order creations, and status checks through the payment backend proxy (`/api/fixedfloat`).
- **End-to-End In-Transit Encryption**: Secured client-proxy communication using AES-256-CBC with PKCS7 padding, HMAC-SHA256 integrity verification, and dynamic 15-minute replay-prevention timestamps matching the MoMo processor security model.
- **Dynamic Credential & Key Discovery**: Automatically detects transit encryption keys and proxy base URLs from runtime environments, compile-time flags, or local `.env` files without hardcoding any secrets into source code.

## [0.1.14] - 2026-10-29

### 🎨 UI Unification & Component Polish
- **Android Native Clipboard Integration**: Resolved paste and copy button failures on Android WebViews by integrating Tauri v2's native clipboard plugin (`@tauri-apps/plugin-clipboard-manager` and `tauri-plugin-clipboard-manager`) with universal fallback across all forms, dialogs, and screens.
- **Harmonized Field Palette**: Standardized all input fields, textareas, and credential containers across Modals, Scan, Issue, Settings, and Auth flows with the dark obsidian green surface (`bg-[#0c1b14]`, `border border-[#142d20]`, `focus:ring-1 focus:ring-primary`).
- **Consistent Action Toolbars**: Relocated action and QR scanning buttons to the bottom-right action bar across Receive Ecash, Send Bitcoin, Scan, Pay, and Redeem Note flows for uniform ergonomics.
- **Dynamic Ecash Token Generation**: Automatically hides the "Create Token" button once tokens are generated to streamline the workflow and prevent duplicate submissions.
- **Clean Ecash Format Tabs**: Replaced verbose format labels with minimal `cashuA` and `cashuB` segmented selectors powered by the smooth animated `SlidingSegmentedControl`.
- **Address Book Modal & Form Polish**: Pinned the search bar and "+ Add New Contact" button above the contacts list with independent scrollability; prevented parent sheet dismissals on contact selection; styled new contact modal action button with primary orange ochre.
- **Button Radius Normalization**: Standardized modal action buttons and "Add New Mint" controls to `rounded-xl` / square geometry for visual consistency across cards and dialogs.
- **Interactive Quick-Pick Chips**: Currency quick-pick chips now use an orange outline border (`border-primary`) when active instead of solid fill, matching the design system.

## [0.1.13] - 2026-10-29

### 📇 Integrated Address Book & Contact Management
- **Full Contact Management**: Dedicated Address Book route (`/address-book`) supporting full CRUD operations for frequent Mobile Money phone numbers and Lightning addresses (LNURL / Lightning addresses).
- **Automated Contact Capture**: Successfully completing a MoMo Cash Out, MoMo Top-Up, or Lightning payment prompts an automatic contact-saving workflow or auto-updates last-used timestamps.
- **Smart Auto-Complete & Inline Picker**: Instant contact suggestion overlay in Bitcoin Send and MoMo modals with one-tap destination autofill.
- **Unified Settings Card**: Added an Address Book accordion in Settings featuring quick-action buttons, recently used contacts, and instant management navigation.

### 🎛️ Unified Sliding Segmented Controls
- **Smooth Animated Pill Tabs**: Reusable `SlidingSegmentedControl` component featuring cubic-bezier spring easing, amber active highlights, and tactile interaction.
- **Multi-Step Adoption**:
  - **Top Navigation**: Replaced static buttons with the smooth sliding pill indicator.
  - **Address Book**: Seamless toggle between All, MoMo, and Lightning contacts.
  - **Note Issuance (`IssueSummaryStep`)**: Unified sliding selectors for Funding Method (Wallet Balance vs. Direct Lightning) and Denomination Strategy (Optimal Denominations vs. Uniform Notes).
  - **Bitcoin Receive Modal**: Unified sliding toggle between Lightning and On-Chain deposit modes.

### ⚡ Bitcoin Modal & Destination Input Refinements
- **Redesigned Destination Card**: Redesigned the Bitcoin send destination textarea into a structured card with an unbroken placeholder and a dedicated bottom action bar.
- **Quick Action Bar**: One-tap `Paste`/`Clear` on the left and dedicated `[ 📖 Contacts ]` and `[ 📷 Scan ]` pill buttons on the right.
- **Balanced Spacing & Validations**: Equalized vertical rhythm between amount display and number pad in the Bitcoin Receive modal; added disabled state guards to prevent requesting on-chain addresses when deposit bounds are not satisfied (`12,500` to `18,000,000` sats).

### ⚙️ UI Polish & Cleanups
- **Settings Card Alignment**: Standardized Address Book card styling to match all other settings cards with obsidian glass containers, ambient glow, and circular badge icons.
- **Clean Badges & Labels**: Removed redundant network badges ("MTN") and eliminated duplicate label text when contact names match their destination address.

## [0.1.12] - 2026-10-27

### 🛡️ Automatic Proof Self-Healing & Keyset Resolution
- **Unverified Proof Isolation & Purge**: Implemented automated isolation and purging of corrupted or unverified ecash tokens when mints return `Token not verified` (NUT-00/NUT-03).
- **Auto-Retrying Coin Selection**: Pre-melt swaps and Lightning payments automatically isolate faulty tokens, purge them from storage, and retry coin selection with remaining healthy proofs without interrupting the user.
- **Accurate Keyset Public Key Lookups**: Restoring ecash tokens from inactive or historical keysets now fetches and matches public keys directly by Keyset ID (`sig_id`), preventing signature corruption from rotated keysets.
- **Active Clean Wallet Proof Consolidation**: Clean Wallet now actively tests and consolidates proofs with mints, purging unknown keysets and broken tokens while optimizing denominations.

## [0.1.11] - 2026-10-27

### ⚡ Direct On-Chain Bitcoin Swaps
- **Seamless L1 Onboarding & Withdrawals**: Replaced legacy protocol layer with a direct on-chain swap engine supporting Bitcoin L1 send and receive.
- **Real-Time Limit Feedback**: Added live on-chain send and receive limit indicators that dynamically validate satoshi amounts against routing capacity as the user types.
- **BIP-21 Amount Encoding**: QR codes and payment URIs now include `?amount=` parameter so desktop wallets (Sparrow, Electrum) and mobile scanner apps automatically pre-fill the exact satoshi amount.
- **Automatic Background Claiming**: On-chain deposit addresses automatically persist pending transactions in the wallet database, allowing background services to unblind and claim ecash tokens even if the app or modal was closed.
- **Safe Proof Rollback**: Complete atomic rollback protection safely restores all spendable proofs back to the wallet if an outgoing payment cannot find a route.

## [0.1.10] - 2026-10-25

### 🌐 Multi-Currency Portfolio Valuation
- **Live Currency Support**: Integrated live exchange rates for all 34 global fiat currencies from `https://blockchain.info/ticker` (USD, EUR, GBP, NGN, GHS, CAD, AUD, JPY, CHF, CNY, INR, BRL, and more) alongside Rwandan Franc (RWF).
- **Settings Currency Selector**: Added a new **Currency** settings accordion card with quick-pick chips for popular currencies and a searchable list of all 35 currencies displaying live 1 BTC exchange rates.
- **Intelligent Spread Handling**:
  - `RWF`: Retains the configured spread (`SPREAD = 0.021`) to reflect actual mobile money cash-out settlement value.
  - All other global currencies: Rendered at **pure spot market rates** without spread, matching standard Bitcoin wallet valuations.
- **Auto-Closing Accordion**: Selecting any currency instantly saves preferences and closes the selector card.
- **Persistent & Fast**: Cached rates in `localStorage` ensure zero-delay startup with smooth animated rolling counters during balance or rate fluctuations.

### 🧹 Minimalist Transaction History & Enhanced Details Modal
- **Clean Card Faces**: Removed all cluttered action buttons and inline error banners from transaction cards on both the History page and Recent Activity.
- **Obsidian Dark Aesthetic**: Transaction cards now feature a minimalist layout with an asset/direction badge, status indicator (`Pending ·`, `Failed ·`, `Mint Error ·`, or relative time), and formatted sat amounts.
- **Full Action Suite in Details Modal**: Clicking anywhere on any transaction card opens the detailed modal, centralizing all contextual actions:
  - `Download SVG / PDF` for exported notes.
  - `Retry Mint` for pending Lightning deposits.
  - `Check Status & Resume` for pending note issuances.
  - `Check Status & Claim / Recover / Refund` for Ecash claims, note redemptions, and Lightning payments.
  - `Check Note Spend Status / Check if Claimed` for tracking offline and online proof states.
  - `Retry Claim` for failed Ecash claims.
- **Mint Settlement Error Guidance**: For transactions flagged with `FailedMintError` (where proofs were spent by the mint but Lightning invoice routing failed), an explanation alert is rendered in the modal alongside copyable Quote IDs and invoices for mint operator support.

### 🎨 Unified Icon Alignment
- **Banknote (`<Banknote />`)**: Replaced generic document icons (`FileText`) and paper plane icons (`Send`) with the official banknote icon across:
  - Bottom Navigation "Issue" tab.
  - Send Action Sheet ("Printable Note").
  - Transaction History Cards & Recent Activity ("Exported Note").
  - Transaction Details Modal hero badge.
- **Bitcoin (`<Bitcoin />`)**: Replaced lightning bolts (`Zap`) in action menus and the Bitcoin Modal header with the official **₿** symbol, establishing a unified financial triad (`Banknote` for physical cash, `Coins` for Ecash tokens, and `Bitcoin` for the base network).
- **Consistent Sizing**: Standardized icon sizes across all bottom action sheets (`size={20}`).

### ⚡ Note Redemption & Settlement Fixes
- **Redeemed Note Status Checks**: Added native transaction status inspection for `TransactionType::Redeem` via `OfflineVerifier::check_spend_state`, resolving the *"cannot check status of this type of transaction"* error.
- **Stale Quote Expiration**: Unpaid `ReceiveLightning` and `Mint` quotes past their expiration timestamp or older than 24 hours now safely transition from `Pending` to `Failed`, preventing permanently stuck pending transactions.
- **NUT-15 MPP Compliance**: Standardized melt quote requests to use sat amounts per NUT-15 specifications.
- **Derivation Synchronization**: Preserved correct derivation indices across external invoice redemptions and cross-mint hops.

### 🔍 Universal Scanner & Vocabulary Standardization
- **Scan Subtitle**: Updated Scan page header from `"Redeem ecash voucher"` to **`"Scan notes, Ecash tokens, or Lightning invoices"`**, clarifying that the scanner universally handles physical notes, Cashu Ecash tokens, and Lightning / LNURL invoices.
- **Vocabulary Consistency**: Completely eradicated the inconsistent term `"voucher"` across all UI strings, loaders, and alerts in favor of `"note"` (for physical ecash) and `"token"` (for digital Cashu tokens).
- **Issuance Wizard Title**: Renamed Step 1 of the note issuance flow from `"Issue Note"` to **`"Enter Amount"`**, creating a consistent 3-step hierarchy (*Step 1: Enter Amount*, *Step 2: Select Mints*, *Step 3: Confirm & Create*).
- **Activity Label Clarity**: Standardized activity naming to `"Exported Note"` for physical notes generated, and `"Printable Note"` in the Send menu.
