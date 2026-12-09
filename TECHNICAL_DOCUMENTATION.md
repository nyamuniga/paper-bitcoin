# Physical Ecash: Technical Documentation

This document outlines the architecture and mechanics of BitNotes (both the `bitnotes` CLI and the Tauri desktop/mobile app), covering multi-mint Hub-and-Spoke note issuance, NUT-15 redemption, optional NUT-11 P2PK physical notes (`v0x04`), offline verification, fund-safety recovery, and workspace layout.

## 1. Core Concept

The system allows users to issue physical bearer instruments (paper notes with QR codes) backed by Bitcoin via the Cashu protocol. To prevent a single point of failure, notes can be backed by funds split across multiple independent Mints.

Because Cashu proofs are locked to specific Mints, aggregating funds from multiple Mints requires routing Lightning Network payments between them. This is completely abstracted from the user through the **Hub-and-Spoke Routing Engine**.

## 2. Hub-and-Spoke Routing Engine

To coordinate multi-mint tokens without burdening the user with multiple invoices, the system utilizes a **Hub-and-Spoke** routing model.

```text
====================================================================
                     1. ISSUANCE FLOW (Auto-Distribution)
====================================================================
 
         [ USER ] ──(1. Pays Single Master Invoice)──┐
                                                     ▼
┌─────────────────────────────────┐           [ HUB MINT ]
│         WALLET ENGINE           │                  │
│  (Orchestrator / ecash-wallet)  │                  │ (3. Pays Child
│                                 │                  │     Invoices via
│  [Quote Math]                   │                  │     Lightning)
│  Child = Allocation + Buffer    │                  ▼
│  Hub = FaceVal + Σ(Buffers)     │      ┌───────────┴───────────┐
│                                 │      ▼                       ▼
│  1. Requests Hub Master Quote   │ [ CHILD MINT A ]        [ CHILD MINT B ]
│  2. Requests Child Quotes       │      ▲                       ▲
│  3. Commands Hub to pay Children│      │                       │
│  4. Fetches & Saves Signatures  ├──────┴────────(4)────────────┘
└─────────────────────────────────┘ 


====================================================================
                     2A. REDEMPTION FLOW (Legacy Auto-Consolidation)
====================================================================

         [ USER ] ◄──(4. Final Lightning Payout)─────┐
            ▲                                        │
            │(1. Provides Note & Invoice)            │
            │                                        │
┌───────────┴─────────────────────┐            [ HUB MINT ]
│         WALLET ENGINE           │                  ▲
│  (Orchestrator / ecash-wallet)  │                  │
│                                 │                  │ (3. Sweeps child
│  [Quote Math]                   │                  │     funds via LN)
│  DummyQuote = Child Balance     │                  │
│  EstFee = Child.Estimate(Dummy) │      ┌───────────┴───────────┐
│  RealQuote = Balance - EstFee   │      │                       │
│                                 │ [ CHILD MINT A ]        [ CHILD MINT B ]
│  1. Scans Note & Gets User Inv  │      ▲                       ▲
│  2. Computes Exact Routing Fees │      │                       │
│  3. Melts Child Tokens to Hub   ├──────┴────────(3)────────────┘
│  4. Melts Hub Tokens to User    │      
└─────────────────────────────────┘ 

====================================================================
                     2B. REDEMPTION FLOW (Modern NUT-15 MPP)
====================================================================

         [ USER ] ◄──(3. Partial Lightning Payouts)──┐
            ▲                                        │
            │(1. Provides Note & Invoice)            │
            │                                        │
┌───────────┴─────────────────────┐            [ MINT A ]
│         WALLET ENGINE           │                  ▲
│  (Orchestrator / ecash-wallet)  │                  │
│                                 │                  │ (2. Melt proportional
│  [Quote Math]                   │                  │     shares in parallel)
│  Share = Prop. % of Total       │                  │
│  Quote = Mint.Quote(Inv, Share) │      ┌───────────┴───────────┐
│                                 │      │                       │
│  1. Scans Note & Gets User Inv  │ [ MINT B ]              [ MINT C ]
│  2. Calculates Proportional     │      ▲                       ▲
│     Shares for each Mint        │      │                       │
│  3. Melts Tokens in Parallel    ├──────┴────────(2)────────────┘
│     via NUT-15                  │      
└─────────────────────────────────┘ 
====================================================================
```

- **The Hub Mint:** One mint is dynamically designated as the central "Hub". It acts as the primary liquidity pool for the operation.
- **The Child Mints (Spokes):** The remaining mints act as "spokes". Funds are routed between the Hub and the Spokes via the Lightning Network.
- **The Routing Agent:** The `ecash-wallet` engine orchestrates these swaps seamlessly in the background.

By treating one mint as a central clearinghouse, complex multi-party swaps are reduced to a series of direct Lightning payments.

## 3. Note Issuance (Auto-Distribution)

When a user issues a multi-mint note, they only interact with a single Lightning invoice.

### The Over-Funding Strategy
Sweeping funds between mints incurs Lightning Network routing fees. To ensure the final recipient can redeem the physical note for its exact Face Value without paying these fees out-of-pocket, the note is **over-funded** at issuance.

1. **Allocation & Buffer:** The CLI divides the desired Face Value across the requested mints. It then calculates a hidden fee reserve for each mint (`max(10 sats, 3% of allocation)`).
2. **Hub Selection:** The CLI selects the first mint as the "Hub Mint" and requests a single master Lightning invoice covering the total Face Value + all fee reserves.
3. **The Mint Swap:** The user pays this massive invoice from their phone. The CLI then sequentially generates quotes at the child mints and pays them using the funds sitting at the Hub Mint.
4. **Result:** The physical note is printed with valid, over-funded Cashu proofs distributed securely across all the mints.

## 4. Note Redemption

When a recipient scans a physical note, they can either **sweep directly** into their local ecash wallet balance (`--direct` / Receive to Wallet) or provide a **Lightning invoice** for the Face Value. For Lightning payouts across multi-mint notes, the engine supports two strategies:

### Strategy A: Modern NUT-15 (Multi-Path Payments)

The CLI utilizes **NUT-15 (Partial Multi-Path Payments)** to pay the single invoice simultaneously from multiple mints. This avoids consolidation entirely:

1. **Proportional Split:** The CLI calculates a proportional share of the total required amount (Face Value + Lightning fees) for each mint based on its available balance.
2. **Partial Quotes:** It requests a partial melt quote from each mint for its specific share of the invoice.
3. **Parallel Melting:** All mints are commanded to pay their portion of the invoice to the Lightning Network simultaneously using `join_all`.
4. **Atomic Refund:** If any single leg of the multi-path payment fails, the protocol ensures safety—the failing leg's funds remain intact, and we locally refund the other portions to the user's wallet state.

### Strategy B: Legacy Auto-Consolidation (Hub-and-Spoke)

The legacy flow uses a "Hub-and-Spoke" model where all child mints are swept into a central Hub mint before paying the final invoice. While this incurs double fees and sequential latency, it remains a supported fallback.

#### Dynamic Full-Balance Sweeps
1. The CLI queries the Hub Mint for a "dummy quote" of the exact balance held on the child mint.
2. It asks the child mint to estimate the EXACT Lightning routing fee required to pay that dummy quote.
3. It then requests a real quote from the Hub Mint for exactly `Balance - Exact Fee` and melts the child proofs to pay it.
4. This perfectly funnels every available satoshi to the Hub Mint without leaving unnecessary change behind.

#### The Final Payout
Once all funds are consolidated at the Hub Mint, the CLI asks the Hub Mint to pay the user's external Lightning invoice. 

> [!TIP]
> **What happens to the leftover routing buffer?**
> Since the original note was over-funded during issuance to cover routing fees, the actual Lightning routing fees are often cheaper than the buffer. The Mint returns the unused buffer as *change*. The CLI unblinds these change signatures and deposits them safely into the user's local Wallet Dashboard.

## 5. Failure State Management

Multi-stage Lightning swaps are inherently fragile. A routing node might go offline, or the user might provide an expired/invalid invoice. 

If the final Lightning payout fails after the funds have already been consolidated at the Hub Mint, the original physical note proofs are now technically *spent*. If the CLI simply exited, the user's funds would be permanently lost.

### Transaction Journal & Safe Recovery
To prevent data loss and optimize network performance, the backend engine executes operations with high concurrency while keeping state mutations atomic.

- **Concurrent Swaps:** When redeeming from multiple child mints, the engine spawns asynchronous futures (via `join_all`) to melt proofs simultaneously across all mints. 
- **Idempotency & Retries:** If a Mint connection times out during issuance, it might return an `outputs already signed` error on retry. The frontend handles these transient idempotency errors gracefully through background polling without alarming the user.
- **Background Receives (Nostr):** The application supports receiving Lightning payments in the background via Nostr (`npub.cash`). To handle app restarts and prevent concurrent background processes from creating race conditions (e.g., fetching and swapping the same pending token twice), the frontend utilizes a strict singleton claim loop. Meanwhile, the backend `receive_ecash` command enforces idempotency by detecting "proofs already spent" errors and recovering the output proofs deterministically via a `restore` fallback instead of abandoning the operation.
- **Journaled Transactions:** Before sweeping, minting, sending ecash, or paying a Lightning invoice, a `Pending` transaction is persisted to the encrypted `WalletState` (via `normalize_proofs_for_persistence()` + atomic `.json.tmp` rename). If the app crashes or the network drops mid-flight, the transaction remains recoverable in History.
- **Adaptive Pending Reconciliation:** Background reconciliation polls pending `ReceiveLightning`, `ReceiveOnchain`, `Mint`, `Melt`, `Send`, and `SendOnchain` records with age-based intervals (2s under 2 minutes, 10s under 15 minutes, 30s afterward) and exponential error backoff capped at 60s. Cashu polling is only suppressed for the quote actively in flight in a foreground Mobile Money transfer, preventing stuck pending receipts.
- **Unified Recovery UI:** The frontend leverages `check_transaction_status` so users can reconcile any Pending transaction in History to claim stranded tokens, detect settled receipts without regressing terminal states, or mark failed attempts cleanly without losing funds.
- **Atomic Commits:** The engine persists updated proofs to disk *before* propagating success to the user, ensuring funds are never orphaned.

### Offline Mints During Redemption (The "All-or-Nothing" Rule)
Because a physical note's total Face Value is distributed across $N$ mints, what happens if one of those mints is completely offline when the recipient tries to redeem the note?

To ensure the recipient **always receives the full Face Value**, the routing engine enforces an **All-or-Nothing** atomic constraint.
1. The engine pings all $N$ mints before attempting any swaps.
2. If any child mint is unreachable, its allocated portion of the Face Value is inaccessible.
3. Rather than performing a partial redemption (which would pay the user less than the printed Face Value and break the bearer instrument contract), the orchestrator immediately **aborts the transaction**.
4. All proofs remain perfectly intact and unspent. The user is instructed to simply try the redemption again later when the mint's server returns online.

The funds are caught in the user's local dashboard, where they can be manually withdrawn or retried if a remote mint temporarily goes offline.

## 6. Wallet Architecture & Offline Ecash

The encrypted `WalletState` (`~/.ecash/wallet.json` for CLI, `gui-wallet.json` under Tauri app-data for the app) acts as both the recovery safety net and a full multi-mint Cashu wallet.

- **Offline Ignorance:** When paying an invoice directly from the wallet, the engine skips unreachable mints rather than letting a single offline mint block healthy funds.
- **Change Collection & Pocket-Change Buffer:** Lightning payments collect unused fee-reserve change as fresh blind signatures. Online ecash receives and swaps also run `split_for_pocket_change()` to keep a `2×` buffer of power-of-2 denominations (`1, 2, 4, 8, 16, 32, 64` sats), making offline exact-amount sends significantly more reliable.
- **Nearest Offline Amounts:** When a user tries to send an ecash amount offline that cannot be matched exactly by current proofs, `nearest_offline_amounts()` computes verified lower and higher amounts sendable immediately without contacting the mint.
- **Mint Discovery:** The app discovers public Cashu mints via `https://audit.imf.gg/api/mints/?skip=0&limit=1000`.

## 7. Mobile Money & Fiat Bridges

The app provides fiat integration via a Blink proxy wallet (`Send Mobile Money` / `Receive Mobile Money`), converting between Mobile Money (e.g., Rwandan Francs — RWF) and ecash without manual Lightning invoice management.
- **Receive Mobile Money (RWF → SATS):** The proxy initiates a MoMo payment request, the app creates a mint Lightning invoice, and once fiat settles, the proxy pays the invoice and the wallet claims the newly minted ecash.
- **Send Mobile Money (SATS → RWF):** The proxy returns a Lightning invoice for the quote, the app melts user ecash to pay it, and the proxy dispatches the fiat payout to the recipient's phone number.

## 8. Hybrid Transaction History Engine

Because the Rust backend tracks fiat transfers as generic Lightning `Mint` or `Melt` operations, the frontend uses a **Hybrid History Engine** to surface accurate user-facing labels.

1. **Local State (`transactionStore` / `momoHistory`):** When a Mobile Money transfer starts, the frontend stores its phase, direction, quote metadata, and recovery message in `zustand` local storage.
2. **Strict Matching:** When rendering History, the engine stitches raw Rust transactions to local Mobile Money records primarily via `quote_id`, falling back to a strict amount + 2-minute timestamp heuristic for melts without a shared quote ID.

## 9. NUT-11 Pay-to-Public-Key (P2PK) & Multi-Mint Physical Notes (`v0x04`)

BitNotes supports optional **NUT-11 P2PK** spending conditions on both standard ecash and single-/multi-mint physical paper notes (Lightning-funded Hub-and-Spoke and direct wallet-balance issuance).

### Wire Format (`v0x03` vs `v0x04`)
- **Unlocked bearer notes** continue to use compact wire format **`v0x03`** (`ECASHZ:` / `ECASH:`) for full backward compatibility.
- **P2PK-locked physical notes** use compact wire format **`v0x04`**, which prepends a compact P2PK lock header containing:
  - Recipient compressed secp256k1 public key (normalized from Nostr `npub1...`, 32-byte x-only hex, or 33-byte compressed hex; `02` prefix prepended for x-only keys).
  - Forward-compatible multisig fields (`extra_pubkeys`, `n_sigs`) alongside optional `locktime` (Unix timestamp) and optional `refund_pubkeys`. The v1 UI exposes single-recipient locking plus optional locktime and issuer refund key while preserving multisig decoding on the wire.
- **Lock-Bound Validation Hash:** `compute_note_validation_hash()` binds both the proofs and the `p2pk_lock` metadata into the note's validation hash, ensuring lock conditions cannot be altered or stripped without failing verification.

### Pre-Flight NUT-11 Verification & Hub-and-Spoke Rule
- **Mandatory Pre-Flight Check:** Before locking or funding any P2PK note, `verify_mints_support_nut11()` inspects `/v1/info` across every selected mint and aborts if any mint does not advertise NUT-11 support.
- **Hub-and-Spoke Intermediate Proofs:** During Lightning-funded multi-mint P2PK issuance (`mint.rs`), temporary Hub proofs that must be melted to fund child mints remain **unlocked** so the issuer can execute the inter-mint swaps without the recipient's private key. Only the final note slices minted at the Hub and child mints carry P2PK-locked secrets.

### Offline Public QR Verification Without Private Keys
- Anyone can verify a P2PK-locked physical note offline via its Public QR code without holding any private key.
- `ecash-verifier` validates NUT-12 DLEQ proofs (`verify_dleq(mint_pk, C_, B_, dleq)`) against cached mint keysets, checks the lock-bound validation hash, and surfaces the note's lock metadata (recipient pubkey, locktime, refund key). Only **redemption** requires an authorized private key.

### Authorization & Automated BIP-340 Schnorr Witness Signing
- On redemption, `ecash-wallet/src/p2pk.rs` evaluates local authorization against the wallet's Nostr private key (`WalletState::get_nostr_privkey()`), honoring recipient keys before locktime and refund keys after locktime.
- `sign_p2pk_proofs()` signs each proof's raw serialized UTF-8 `secret` (letting `k256` compute the BIP-340 SHA-256 digest without double-hashing) and attaches the NUT-11 witness JSON string (`{"signatures":["..."]}`) automatically across direct wallet sweeps (`swap.rs`), NUT-15 MPP melts, and legacy consolidation melts (`melt.rs`).

## 10. Codebase Navigation

The repository is organized as a modular Cargo workspace paired with a Tauri 2 + React frontend:

### 1. `ecash-core` (Protocol & Cryptographic Primitives)
- **`src/dhke.rs`**: NUT-00 DHKE `hash_to_curve`, blind-signature verification, NUT-12 DLEQ verification, and lock-bound `compute_note_validation_hash()`.
- **`src/p2pk.rs`**: NUT-11 `P2pkLock` model, BIP-173 `npub` / hex pubkey normalization, locktime/refund validation, and NUT-10/NUT-11 secret formatting.
- **`src/compact.rs`**: Compact binary QR encoding/decoding (`v0x03` unlocked notes and `v0x04` P2PK-locked notes).
- **`src/derivation.rs`**: Deterministic blinding and secret derivation helpers.
- **`src/types.rs`**: Shared `TokenV3`, `Proof`, `BlindSignature`, `Transaction`, and note payload types.

### 2. `ecash-wallet` (Multi-Mint Wallet & Routing Engine)
- **`src/state.rs` & `src/storage.rs`**: `WalletState`, explicit `normalize_proofs_for_persistence()`, AES-256-GCM + Argon2id encrypted storage (`WalletStorage` / `EncryptedFileStorage`), and atomic `.json.tmp` writes.
- **`src/client.rs`**: HTTP mint client, keyset caching, and NUT-11 mint capability checks (`supports_nut11`, `check_mints_nut11`, `verify_mints_support_nut11`).
- **`src/mint.rs` & `src/direct.rs`**: Multi-mint Hub-and-Spoke Lightning issuance and local-balance direct note issuance (both supporting optional `P2pkLock`).
- **`src/melt.rs` & `src/swap.rs`**: NUT-15 MPP and legacy consolidation note redemption, proof swaps, and change collection.
- **`src/p2pk.rs`**: Shared BIP-340 Schnorr witness signing (`sign_p2pk_proofs`) and redemption authorization checks.
- **`src/send.rs`, `src/receive.rs`, `src/proof_selection.rs`, `src/outgoing.rs`, `src/payment_quote.rs`, `src/receive_input.rs`**: Ecash send/receive orchestration, pocket-change splitting, nearest offline sendable amounts, and dual V3/V4 token encoding.
- **`src/history.rs`, `src/restore.rs`, `src/stable.rs`, `src/ecash_invoice.rs`**: Transaction reconciliation, NUT-09 deterministic restore, USD conversion journals, and NUT-18 invoice persistence.

### 3. `ecash-encoder` (Physical Note SVG Generator)
- **`src/lib.rs`**: Generates printable dual-QR (Public + Private) SVG notes, including P2PK lock visual metadata (recipient badge, locktime/refund info) when present.

### 4. `ecash-verifier` (Offline Auditor)
- **`src/lib.rs`**: `OfflineVerifier` and `verify_offline_integrity()` — validates DLEQ proofs, lock-bound validation hashes, and P2PK lock metadata without network access or private keys.

### 5. `cashu-app` (Tauri 2 + React App)
- **`src-tauri/src/commands/`**: Thin native IPC command handlers (`issue.rs`, `verify.rs`, `redeem.rs`, `send.rs`, `receive.rs`, `pay.rs`, `history.rs`, `spark.rs`, `stable.rs`, `momo.rs`, `ecash_invoice.rs`, `auth.rs`, `wallet.rs`).
- **`src/features/`**: Domain-isolated UI modules for `bitcoin/`, `momo/`, `ecash/`, and `conversion/`.
- **`src/components/`**: Shared UI primitives (`components/shared/`), home cards/modals (`ActionMenuModal`, `WalletBalanceCard`), note issuance (`issue/`), scanning/redemption (`scan/`), navigation (`navigation/`), history, and settings.
- **`src/hooks/`**: Lifecycle bindings (`useIssue`, `useScan`, `useHistory`, `useEcash`, `useBitcoin`, `useMints`, `useTransactionProcessor`, `useNostr`).
- **`src/services/`**: Typed IPC adapters and external integrations (`noteNativeAdapter.ts`, `noteP2pk.ts`, `ecashNativeAdapter.ts`, `walletReconciliation.ts`, `flowServices.ts`, `momoService.ts`, `stableBalanceService.ts`, `sparkService.ts`, `lnurlService.ts`).
- **`src/constants.local.ts`**: Ignored local configuration copied from `src/constants.example.ts`.

### 6. `ecash-cli` (Terminal Interface)
- **`src/main.rs`**: `bitnotes` binary built with `clap` and `inquire`, exposing both an interactive menu and direct subcommands (`init`, `recover`, `migrate`, `info`, `issue`, `verify`, `redeem`, `pay`, `history`, `resume`).

## 11. Release & Packaging Notes

The application imports the ignored local file `cashu-app/src/constants.local.ts` (copied from the blank template `cashu-app/src/constants.example.ts`); private `.env` files and signing credentials are excluded from version control. See [security policy](SECURITY.md) for frontend credential limitations and logging rules. Both npm and Cargo lockfiles are committed for reproducible builds.

Dollar conversions and saved QR invoices use backward-compatible encrypted wallet records. Their state transitions, protected quote fitting, fee checks, and recovery constraints are documented in [stable balance](cashu-app/STABLE_BALANCE.md), [conversion quotes](CONVERSION_QUOTES.md), and [ecash payments](cashu-app/ECASH_PAYMENTS.md). Cashu receipt reconciliation preserves stored terminal statuses and ignores late results once a receipt has settled. NFC transport has been removed.

Release versions and publishable files are verified by `scripts/check-release.mjs`; see [release guide](RELEASING.md) for the full validation and rollout sequence.
