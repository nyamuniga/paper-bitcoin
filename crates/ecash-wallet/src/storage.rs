//! Encrypted wallet file persistence, atomic replacement and path helpers.
//!
//! Preserves the v1 AES-256-GCM + Argon2id JSON format, `.json.tmp` atomic
//! replacement behavior and legacy plaintext migration reads.

use crate::state::WalletState;
use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

/// Default CLI wallet path (`~/.ecash/wallet.json`).
pub fn default_wallet_path() -> PathBuf {
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".ecash")
        .join("wallet.json")
}

/// Temporary file path used for atomic write-and-rename replacement.
pub fn temp_wallet_path(path: &Path) -> PathBuf {
    path.with_extension("json.tmp")
}

/// Backup file path preserving the previous known-good encrypted wallet.
pub fn backup_wallet_path(path: &Path) -> PathBuf {
    path.with_extension("json.bak")
}

fn sync_parent_dir(path: &Path) {
    #[cfg(unix)]
    if let Some(parent) = path.parent() {
        if let Ok(dir) = std::fs::File::open(parent) {
            let _ = dir.sync_all();
        }
    }
}

fn load_encrypted_wallet_single(path: &Path, passphrase: &str) -> Result<WalletState> {
    let data =
        std::fs::read_to_string(path).context("Wallet not found — run `ecash init` first")?;
    // Support both encrypted and legacy plaintext wallets for migration
    if let Ok(enc) = serde_json::from_str::<EncryptedWallet>(&data) {
        if enc.version == 1 {
            let mut plaintext = decrypt_wallet(&enc, passphrase)?;
            let state = serde_json::from_slice::<WalletState>(&plaintext);
            plaintext.fill(0);
            return Ok(state?);
        }
    }
    // Fallback: legacy plaintext wallet
    Err(anyhow!(
        "Wallet appears to be unencrypted. Run `ecash migrate` to encrypt it."
    ))
}

/// Persistence boundary for wallet operations that save updated wallet state.
pub trait WalletStorage {
    fn save(&mut self, state: &WalletState) -> Result<()>;
}

/// Concrete encrypted-file storage delegating to `WalletState::save_encrypted`.
pub struct EncryptedFileStorage<'a> {
    path: &'a PathBuf,
    passphrase: &'a str,
}

impl<'a> EncryptedFileStorage<'a> {
    pub fn new(path: &'a PathBuf, passphrase: &'a str) -> Self {
        Self { path, passphrase }
    }
}

impl WalletStorage for EncryptedFileStorage<'_> {
    fn save(&mut self, state: &WalletState) -> Result<()> {
        state.save_encrypted(self.path, self.passphrase)
    }
}

fn backup_previous_wallet(path: &Path) {
    let Ok(meta) = std::fs::metadata(path) else {
        return;
    };
    if !meta.is_file() || meta.len() == 0 {
        return;
    }
    let bak_path = backup_wallet_path(path);
    #[cfg(unix)]
    {
        // O(1) zero-copy atomic backup: wallet.json is replaced via rename to a new inode,
        // so hard-linking the old inode preserves the previous known-good snapshot intact.
        let bak_tmp = path.with_extension("json.bak.tmp");
        let _ = std::fs::remove_file(&bak_tmp);
        if std::fs::hard_link(path, &bak_tmp).is_ok() {
            if std::fs::rename(&bak_tmp, &bak_path).is_ok() {
                return;
            }
            let _ = std::fs::remove_file(&bak_tmp);
        }
    }
    let _ = std::fs::copy(path, &bak_path);
}

/// Save wallet state as AES-256-GCM encrypted JSON (Argon2id key derivation).
/// Uses an atomic write-to-temp, `sync_all`, rename, and parent-dir sync so
/// crashes or power loss mid-write never corrupt the wallet file.
pub fn save_encrypted_wallet(state: &WalletState, path: &Path, passphrase: &str) -> Result<()> {
    use std::io::Write;

    let mut plaintext = serde_json::to_vec(state)?;
    let encrypted = encrypt_wallet(&plaintext, passphrase);
    plaintext.fill(0);
    let encrypted = encrypted?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let serialized = serde_json::to_string_pretty(&encrypted)?;
    let tmp_path = temp_wallet_path(path);
    {
        let mut tmp_file = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .open(&tmp_path)?;
        tmp_file.write_all(serialized.as_bytes())?;
        tmp_file.sync_all()?;
    }

    // Best-effort backup of the previous valid encrypted wallet before replacing it.
    backup_previous_wallet(path);

    std::fs::rename(&tmp_path, path)?;
    sync_parent_dir(path);
    Ok(())
}

/// Read and decrypt a v1 encrypted wallet file without applying post-load mutations.
/// Falls back to the `.json.bak` copy if the primary file is truncated/corrupted on disk.
pub fn load_encrypted_wallet(path: &Path, passphrase: &str) -> Result<WalletState> {
    match load_encrypted_wallet_single(path, passphrase) {
        Ok(state) => Ok(state),
        Err(primary_err) => {
            let primary_is_corrupt = match std::fs::read_to_string(path) {
                Ok(raw) => {
                    raw.trim().is_empty() || serde_json::from_str::<EncryptedWallet>(&raw).is_err()
                }
                Err(_) => false,
            };
            if primary_is_corrupt {
                let bak_path = backup_wallet_path(path);
                if bak_path.exists() {
                    if let Ok(recovered) = load_encrypted_wallet_single(&bak_path, passphrase) {
                        tracing::warn!(
                            "Primary wallet file {} was corrupt/truncated; recovered from backup {}",
                            path.display(),
                            bak_path.display()
                        );
                        return Ok(recovered);
                    }
                }
            }
            Err(primary_err)
        }
    }
}

/// Read a legacy plaintext wallet file without applying post-load mutations.
pub fn load_plaintext_wallet(path: &Path) -> Result<WalletState> {
    let data =
        std::fs::read_to_string(path).context("Wallet not found — run `ecash init` first")?;
    let state: WalletState = serde_json::from_str(&data)?;
    Ok(state)
}

// ─── Wallet Encryption ────────────────────────────────────────────────────────

#[derive(Debug, Serialize, Deserialize)]
pub struct EncryptedWallet {
    pub version: u8,
    /// Argon2id salt, hex-encoded (32 bytes).
    pub salt: String,
    /// AES-GCM nonce, hex-encoded (12 bytes).
    pub nonce: String,
    /// Ciphertext (AES-256-GCM encrypted JSON), hex-encoded.
    pub ciphertext: String,
}

struct CachedDerivedKey {
    salt: [u8; 32],
    key: [u8; 32],
    verifier: [u8; 32],
}

impl Drop for CachedDerivedKey {
    fn drop(&mut self) {
        self.salt.fill(0);
        self.key.fill(0);
        self.verifier.fill(0);
    }
}

const MAX_CACHED_DERIVED_KEYS: usize = 4;

static DERIVED_KEY_CACHE: OnceLock<Mutex<Vec<CachedDerivedKey>>> = OnceLock::new();

fn derived_key_cache() -> &'static Mutex<Vec<CachedDerivedKey>> {
    DERIVED_KEY_CACHE.get_or_init(|| Mutex::new(Vec::new()))
}

fn passphrase_verifier(salt: &[u8; 32], passphrase: &str) -> [u8; 32] {
    use k256::sha2::{Digest, Sha256};

    let mut hasher = Sha256::new();
    hasher.update(b"bitnotes-wallet-key-cache-v1:");
    hasher.update(salt);
    hasher.update(passphrase.as_bytes());
    hasher.finalize().into()
}

fn ct_eq_32(a: &[u8; 32], b: &[u8; 32]) -> bool {
    let mut diff = 0u8;
    for i in 0..32 {
        diff |= a[i] ^ b[i];
    }
    diff == 0
}

fn lookup_cached_key_for_encrypt(passphrase: &str) -> Option<([u8; 32], [u8; 32])> {
    let cache = derived_key_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    for entry in cache.iter().rev() {
        let candidate = passphrase_verifier(&entry.salt, passphrase);
        if ct_eq_32(&entry.verifier, &candidate) {
            return Some((entry.salt, entry.key));
        }
    }
    None
}

fn lookup_cached_key_for_decrypt(salt: &[u8], passphrase: &str) -> Option<[u8; 32]> {
    let salt_arr: [u8; 32] = salt.try_into().ok()?;
    let candidate = passphrase_verifier(&salt_arr, passphrase);
    let cache = derived_key_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    for entry in cache.iter().rev() {
        if ct_eq_32(&entry.salt, &salt_arr) && ct_eq_32(&entry.verifier, &candidate) {
            return Some(entry.key);
        }
    }
    None
}

fn store_cached_key(salt: [u8; 32], key: [u8; 32], passphrase: &str) {
    let verifier = passphrase_verifier(&salt, passphrase);
    let mut cache = derived_key_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    cache.retain(|entry| !ct_eq_32(&entry.salt, &salt));
    if cache.len() >= MAX_CACHED_DERIVED_KEYS {
        cache.remove(0);
    }
    cache.push(CachedDerivedKey {
        salt,
        key,
        verifier,
    });
}

/// Zeroize and evict all cached Argon2id derived wallet keys from memory.
/// Called when locking or resetting the wallet.
pub fn clear_derived_key_cache() {
    let mut cache = derived_key_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    cache.clear();
}

fn derive_key(passphrase: &str, salt: &[u8]) -> Result<[u8; 32]> {
    use argon2::{Algorithm, Argon2, Params, Version};
    let params =
        Params::new(65536, 3, 4, Some(32)).map_err(|e| anyhow!("Argon2 params error: {}", e))?;
    let argon2 = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let mut key = [0u8; 32];
    argon2
        .hash_password_into(passphrase.as_bytes(), salt, &mut key)
        .map_err(|e| anyhow!("Key derivation failed: {}", e))?;
    Ok(key)
}

pub fn encrypt_wallet(plaintext: &[u8], passphrase: &str) -> Result<EncryptedWallet> {
    use aes_gcm::aead::Aead;
    use aes_gcm::{Aes256Gcm, KeyInit};
    use rand::RngCore;

    let mut nonce_bytes = [0u8; 12];
    rand::rngs::OsRng.fill_bytes(&mut nonce_bytes);

    let (salt, mut key_bytes) = if let Some(cached) = lookup_cached_key_for_encrypt(passphrase) {
        cached
    } else {
        let mut salt = [0u8; 32];
        rand::rngs::OsRng.fill_bytes(&mut salt);
        let derived = derive_key(passphrase, &salt)?;
        store_cached_key(salt, derived, passphrase);
        (salt, derived)
    };

    let key = Aes256Gcm::new_from_slice(&key_bytes).map_err(|e| anyhow!("Key init failed: {}", e));
    key_bytes.fill(0);
    let key = key?;
    let nonce = aes_gcm::Nonce::from(nonce_bytes);

    let ciphertext = key
        .encrypt(&nonce, plaintext)
        .map_err(|e| anyhow!("Encryption failed: {}", e))?;

    Ok(EncryptedWallet {
        version: 1,
        salt: hex::encode(salt),
        nonce: hex::encode(nonce_bytes),
        ciphertext: hex::encode(ciphertext),
    })
}

pub fn decrypt_wallet(enc: &EncryptedWallet, passphrase: &str) -> Result<Vec<u8>> {
    use aes_gcm::aead::Aead;
    use aes_gcm::{Aes256Gcm, KeyInit};

    let salt = hex::decode(&enc.salt).context("Invalid salt")?;
    let nonce_bytes = hex::decode(&enc.nonce).context("Invalid nonce")?;
    let ciphertext = hex::decode(&enc.ciphertext).context("Invalid ciphertext")?;

    let (mut key_bytes, from_cache) =
        if let Some(cached) = lookup_cached_key_for_decrypt(&salt, passphrase) {
            (cached, true)
        } else {
            (derive_key(passphrase, &salt)?, false)
        };
    let nonce_arr: [u8; 12] = nonce_bytes
        .try_into()
        .map_err(|_| anyhow!("Nonce must be 12 bytes"))?;
    let nonce = aes_gcm::Nonce::from(nonce_arr);
    let cipher =
        Aes256Gcm::new_from_slice(&key_bytes).map_err(|e| anyhow!("Key init failed: {}", e));
    let cipher = match cipher {
        Ok(c) => c,
        Err(e) => {
            key_bytes.fill(0);
            return Err(e);
        }
    };

    let plaintext = cipher
        .decrypt(&nonce, ciphertext.as_ref())
        .map_err(|_| anyhow!("Decryption failed — wrong passphrase?"));

    if plaintext.is_ok() && !from_cache {
        if let Ok(salt_arr) = <[u8; 32]>::try_from(salt.as_slice()) {
            store_cached_key(salt_arr, key_bytes, passphrase);
        }
    }
    key_bytes.fill(0);
    plaintext
}
