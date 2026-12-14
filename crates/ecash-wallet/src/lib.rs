//! Multi-mint Cashu wallet.
//!
//! Manages the wallet seed, derivation index, and stored proofs.
//! Talks to Cashu-compatible mint HTTP APIs to issue and redeem tokens.
//!
//! # Security
//! Wallet state is persisted as AES-256-GCM encrypted JSON.
//! The encryption key is derived from a user passphrase via Argon2id.
//! The seed itself is the entropy of a BIP39 24-word mnemonic phrase.




pub const DEFAULT_MINT_URL: &str = "https://mint.28waves.com";


pub mod state;
pub mod storage;
pub mod stable;
pub mod client;
pub mod invoice;
pub mod swap;
pub mod melt;
pub mod mint;
pub mod history;
pub mod restore;
pub mod direct;
pub mod token;
pub mod deferred_ecash;
pub mod payment_request;
pub mod ecash_invoice;
pub mod proof_selection;
pub mod outgoing;
pub mod send;
pub mod send_error;
pub mod payment_quote;
pub mod p2pk;
pub mod batch_issue;
pub mod receive;
pub mod receive_input;
pub mod quote_recovery;

pub use state::*;
pub use invoice::*;
pub use mint::*;
pub use melt::*;
pub use token::*;
pub use history::*;
pub use swap::*;
pub use client::estimate_routing_fee_from_info;

const BLOCK_HEIGHT_CACHE_TTL_SECS: u64 = 180;

static BLOCK_HEIGHT_CACHE: std::sync::OnceLock<std::sync::Mutex<Option<(std::time::Instant, u64)>>> =
    std::sync::OnceLock::new();
#[cfg(not(test))]
static BLOCK_HEIGHT_CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();

pub async fn get_block_height() -> u64 {
    {
        let cache = BLOCK_HEIGHT_CACHE
            .get_or_init(|| std::sync::Mutex::new(None))
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some((until, height)) = *cache {
            if until > std::time::Instant::now() && height > 0 {
                return height;
            }
        }
    }

    #[cfg(test)]
    let client = reqwest::Client::builder()
        .user_agent("PaperBitcoin/1.0")
        .connect_timeout(std::time::Duration::from_secs(2))
        .timeout(std::time::Duration::from_secs(3))
        .build()
        .ok();
    #[cfg(not(test))]
    let client = Some(
        BLOCK_HEIGHT_CLIENT
            .get_or_init(|| {
                reqwest::Client::builder()
                    .user_agent("PaperBitcoin/1.0")
                    .connect_timeout(std::time::Duration::from_secs(2))
                    .timeout(std::time::Duration::from_secs(3))
                    .pool_idle_timeout(std::time::Duration::from_secs(90))
                    .build()
                    .unwrap_or_default()
            })
            .clone(),
    );

    let mut fetched = 0u64;
    if let Some(client) = client {
        match client.get("https://mempool.space/api/blocks/tip/height").send().await {
            Ok(resp) if resp.status().is_success() => {
                if let Ok(text) = resp.text().await {
                    fetched = text.trim().parse::<u64>().unwrap_or(0);
                }
            }
            Ok(resp) => {
                tracing::warn!("Mempool API returned HTTP {}: {}", resp.status(), resp.status().canonical_reason().unwrap_or("unknown"));
            }
            Err(e) => {
                tracing::warn!("Failed to reach mempool.space: {}", e);
            }
        }

        if fetched == 0 {
            if let Ok(fallback_resp) = client.get("https://blockstream.info/api/blocks/tip/height").send().await {
                if fallback_resp.status().is_success() {
                    if let Ok(text) = fallback_resp.text().await {
                        fetched = text.trim().parse::<u64>().unwrap_or(0);
                    }
                } else {
                    tracing::warn!("Blockstream API returned HTTP {}: {}", fallback_resp.status(), fallback_resp.status().canonical_reason().unwrap_or("unknown"));
                }
            }
        }
    }

    if fetched > 0 {
        let mut cache = BLOCK_HEIGHT_CACHE
            .get_or_init(|| std::sync::Mutex::new(None))
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *cache = Some((
            std::time::Instant::now() + std::time::Duration::from_secs(BLOCK_HEIGHT_CACHE_TTL_SECS),
            fetched,
        ));
    }
    fetched
}
