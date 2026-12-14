//! Cross-platform hardware-backed biometric vault (macOS Touch ID + Android Keystore BiometricPrompt).

use serde::{Deserialize, Serialize};
#[cfg(target_os = "android")]
use tauri::Manager;
use tauri::{AppHandle, Runtime};
use tauri_plugin_store::StoreExt;

const STORE_FILE: &str = "auth.bin";
const KEY_BIOMETRIC_ENABLED: &str = "biometric_enabled";
const KEY_BIOMETRIC_TIER: &str = "biometric_security_tier";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BiometricStatus {
    pub supported: bool,
    pub enrolled: bool,
    pub enabled: bool,
    pub biometry_type: String,
    pub security_tier: String,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BiometricError {
    Cancelled(String),
    Invalidated(String),
    Lockout(String),
    Unavailable(String),
    Failed(String),
}

impl BiometricError {
    pub fn to_command_message(&self) -> String {
        match self {
            Self::Cancelled(msg) => format!("BIOMETRIC_CANCELLED: {}", msg),
            Self::Invalidated(msg) => format!("BIOMETRIC_INVALIDATED: {}", msg),
            Self::Lockout(msg) => format!("BIOMETRIC_LOCKOUT: {}", msg),
            Self::Unavailable(msg) => format!("BIOMETRIC_UNAVAILABLE: {}", msg),
            Self::Failed(msg) => format!("BIOMETRIC_ERROR: {}", msg),
        }
    }

    pub fn from_tagged_message(raw: &str) -> Self {
        if let Some(rest) = raw.strip_prefix("BIOMETRIC_CANCELLED:") {
            Self::Cancelled(rest.trim().to_string())
        } else if let Some(rest) = raw.strip_prefix("BIOMETRIC_INVALIDATED:") {
            Self::Invalidated(rest.trim().to_string())
        } else if let Some(rest) = raw.strip_prefix("BIOMETRIC_LOCKOUT:") {
            Self::Lockout(rest.trim().to_string())
        } else if let Some(rest) = raw.strip_prefix("BIOMETRIC_UNAVAILABLE:") {
            Self::Unavailable(rest.trim().to_string())
        } else if let Some(rest) = raw.strip_prefix("BIOMETRIC_ERROR:") {
            Self::Failed(rest.trim().to_string())
        } else {
            Self::Failed(raw.trim().to_string())
        }
    }
}

pub fn zeroize_string(secret: &mut String) {
    // SAFETY: Replacing UTF-8 bytes with ASCII NUL (0x00) preserves UTF-8 validity before clearing.
    unsafe {
        secret.as_bytes_mut().fill(0);
    }
    secret.clear();
}

pub fn is_enabled<R: Runtime>(app: &AppHandle<R>) -> bool {
    app.store(STORE_FILE)
        .ok()
        .and_then(|s| s.get(KEY_BIOMETRIC_ENABLED))
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
}

pub fn set_enabled_flag<R: Runtime>(app: &AppHandle<R>, enabled: bool, security_tier: Option<&str>) {
    if let Ok(store) = app.store(STORE_FILE) {
        store.set(KEY_BIOMETRIC_ENABLED, serde_json::json!(enabled));
        if let Some(tier) = security_tier {
            store.set(KEY_BIOMETRIC_TIER, serde_json::json!(tier));
        } else if !enabled {
            store.delete(KEY_BIOMETRIC_TIER);
        }
        let _ = store.save();
    }
}

fn saved_security_tier<R: Runtime>(app: &AppHandle<R>) -> String {
    app.store(STORE_FILE)
        .ok()
        .and_then(|s| s.get(KEY_BIOMETRIC_TIER))
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_else(|| "unavailable".to_string())
}

#[cfg(target_os = "android")]
struct AndroidBiometricHandle<R: Runtime>(tauri::plugin::PluginHandle<R>);

pub fn init_plugin<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("biometric-vault")
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            {
                let handle = _api.register_android_plugin("io.cashu.physical", "BiometricVaultPlugin")?;
                _app.manage(AndroidBiometricHandle(handle));
            }
            Ok(())
        })
        .build()
}

// ─── macOS FFI Implementation ─────────────────────────────────────────────────

#[cfg(target_os = "macos")]
mod macos {
    use super::*;
    use std::ffi::{CStr, CString};
    use std::os::raw::c_char;

    #[repr(C)]
    struct BitnotesBiometricResult {
        code: i32,
        security_tier: i32,
        secret: *mut c_char,
        error_message: *mut c_char,
    }

    #[repr(C)]
    struct BitnotesBiometricStatusC {
        supported: i32,
        enrolled: i32,
        biometry_type: i32,
        reason: *mut c_char,
    }

    extern "C" {
        fn bitnotes_macos_biometric_status() -> BitnotesBiometricStatusC;
        fn bitnotes_macos_biometric_enroll(
            secret_utf8: *const c_char,
            reason_utf8: *const c_char,
        ) -> BitnotesBiometricResult;
        fn bitnotes_macos_biometric_unlock(reason_utf8: *const c_char) -> BitnotesBiometricResult;
        fn bitnotes_macos_biometric_clear();
        fn bitnotes_biometric_free_result(res: BitnotesBiometricResult);
        fn bitnotes_biometric_free_status(status: BitnotesBiometricStatusC);
    }

    fn map_tier(tier: i32) -> &'static str {
        match tier {
            1 => "hardware_gated",
            2 => "os_prompt_keychain",
            _ => "unavailable",
        }
    }

    fn map_type(t: i32) -> &'static str {
        match t {
            1 => "touchId",
            2 => "faceId",
            3 => "opticId",
            4 => "biometric",
            _ => "none",
        }
    }

    fn cstr_to_opt(ptr: *const c_char) -> Option<String> {
        if ptr.is_null() {
            return None;
        }
        unsafe { CStr::from_ptr(ptr) }
            .to_str()
            .ok()
            .map(str::to_string)
    }

    pub async fn status<R: Runtime>(app: &AppHandle<R>) -> BiometricStatus {
        let enabled = is_enabled(app);
        let tier = if enabled {
            saved_security_tier(app)
        } else {
            "unavailable".to_string()
        };

        let raw = tokio::task::spawn_blocking(|| unsafe {
            let st = bitnotes_macos_biometric_status();
            let supported = st.supported != 0;
            let enrolled = st.enrolled != 0;
            let btype = map_type(st.biometry_type).to_string();
            let reason = cstr_to_opt(st.reason);
            bitnotes_biometric_free_status(st);
            (supported, enrolled, btype, reason)
        })
        .await
        .unwrap_or((false, false, "none".to_string(), Some("Biometric check failed.".to_string())));

        BiometricStatus {
            supported: raw.0,
            enrolled: raw.1,
            enabled: enabled && raw.0 && raw.1,
            biometry_type: raw.2,
            security_tier: if raw.0 && raw.1 { tier } else { "unavailable".to_string() },
            reason: raw.3,
        }
    }

    pub async fn enroll(mut secret: String, reason: String) -> Result<String, BiometricError> {
        let result = tokio::task::spawn_blocking(move || {
            let c_secret = CString::new(secret.as_str()).map_err(|_| {
                BiometricError::Failed("Passphrase contains unsupported NUL byte.".to_string())
            })?;
            zeroize_string(&mut secret);
            let c_reason = CString::new(reason.as_str()).unwrap_or_else(|_| {
                CString::new("Enable Touch ID to unlock BitNotes").unwrap()
            });

            unsafe {
                let res = bitnotes_macos_biometric_enroll(c_secret.as_ptr(), c_reason.as_ptr());
                let code = res.code;
                let tier = map_tier(res.security_tier).to_string();
                let err_msg = cstr_to_opt(res.error_message)
                    .unwrap_or_else(|| "Biometric enrollment failed.".to_string());
                bitnotes_biometric_free_result(res);
                drop(c_secret);

                match code {
                    0 => Ok(tier),
                    1 => Err(BiometricError::Cancelled(err_msg)),
                    2 => Err(BiometricError::Invalidated(err_msg)),
                    3 => Err(BiometricError::Lockout(err_msg)),
                    4 => Err(BiometricError::Unavailable(err_msg)),
                    _ => Err(BiometricError::Failed(err_msg)),
                }
            }
        })
        .await
        .map_err(|e| BiometricError::Failed(format!("Biometric task failed: {}", e)))??;

        Ok(result)
    }

    pub async fn unlock(reason: String) -> Result<(String, String), BiometricError> {
        tokio::task::spawn_blocking(move || {
            let c_reason = CString::new(reason.as_str()).unwrap_or_else(|_| {
                CString::new("Unlock your BitNotes wallet with Touch ID").unwrap()
            });

            unsafe {
                let res = bitnotes_macos_biometric_unlock(c_reason.as_ptr());
                let code = res.code;
                let tier = map_tier(res.security_tier).to_string();
                let secret = cstr_to_opt(res.secret);
                let err_msg = cstr_to_opt(res.error_message)
                    .unwrap_or_else(|| "Biometric authentication failed.".to_string());
                bitnotes_biometric_free_result(res);

                match code {
                    0 => match secret {
                        Some(s) if !s.is_empty() => Ok((s, tier)),
                        _ => Err(BiometricError::Invalidated(
                            "Stored biometric credential was empty.".to_string(),
                        )),
                    },
                    1 => Err(BiometricError::Cancelled(err_msg)),
                    2 => Err(BiometricError::Invalidated(err_msg)),
                    3 => Err(BiometricError::Lockout(err_msg)),
                    4 => Err(BiometricError::Unavailable(err_msg)),
                    _ => Err(BiometricError::Failed(err_msg)),
                }
            }
        })
        .await
        .map_err(|e| BiometricError::Failed(format!("Biometric task failed: {}", e)))?
    }

    pub fn clear() {
        unsafe {
            bitnotes_macos_biometric_clear();
        }
    }
}

// ─── Android Native Plugin Implementation ─────────────────────────────────────

#[cfg(target_os = "android")]
mod android {
    use super::*;

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct AndroidStatusResp {
        supported: bool,
        enrolled: bool,
        biometry_type: String,
        reason: Option<String>,
        has_stored: bool,
    }

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct AndroidEnrollReq {
        secret: String,
        title: String,
        subtitle: String,
        cancel_title: String,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct AndroidEnrollResp {
        stored: bool,
        security_tier: Option<String>,
    }

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct AndroidUnlockReq {
        title: String,
        subtitle: String,
        cancel_title: String,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct AndroidUnlockResp {
        secret: String,
        security_tier: Option<String>,
    }

    pub async fn status<R: Runtime>(app: &AppHandle<R>) -> BiometricStatus {
        let Some(handle) = app.try_state::<AndroidBiometricHandle<R>>() else {
            return BiometricStatus {
                supported: false,
                enrolled: false,
                enabled: false,
                biometry_type: "none".to_string(),
                security_tier: "unavailable".to_string(),
                reason: Some("Biometric plugin not initialized.".to_string()),
            };
        };

        let enabled_flag = is_enabled(app);
        match handle.0.run_mobile_plugin::<AndroidStatusResp>("checkStatus", ()) {
            Ok(resp) => {
                if enabled_flag && !resp.has_stored {
                    set_enabled_flag(app, false, None);
                }
                let effective_enabled = enabled_flag && resp.has_stored && resp.supported && resp.enrolled;
                BiometricStatus {
                    supported: resp.supported,
                    enrolled: resp.enrolled,
                    enabled: effective_enabled,
                    biometry_type: resp.biometry_type,
                    security_tier: if effective_enabled {
                        "hardware_gated".to_string()
                    } else {
                        "unavailable".to_string()
                    },
                    reason: resp.reason,
                }
            }
            Err(err) => BiometricStatus {
                supported: false,
                enrolled: false,
                enabled: false,
                biometry_type: "none".to_string(),
                security_tier: "unavailable".to_string(),
                reason: Some(err.to_string()),
            },
        }
    }

    pub async fn enroll<R: Runtime>(
        app: &AppHandle<R>,
        mut secret: String,
        reason: String,
    ) -> Result<String, BiometricError> {
        let handle = app
            .try_state::<AndroidBiometricHandle<R>>()
            .ok_or_else(|| BiometricError::Unavailable("Biometric plugin not initialized.".to_string()))?;

        let req = AndroidEnrollReq {
            secret: secret.clone(),
            title: "Enable Biometric Unlock".to_string(),
            subtitle: reason,
            cancel_title: "Cancel".to_string(),
        };
        zeroize_string(&mut secret);

        let resp = handle
            .0
            .run_mobile_plugin::<AndroidEnrollResp>("enrollSecret", req)
            .map_err(|e| BiometricError::from_tagged_message(&e.to_string()))?;
        if !resp.stored {
            return Err(BiometricError::Failed(
                "Biometric credential was not stored.".to_string(),
            ));
        }
        Ok(resp.security_tier.unwrap_or_else(|| "hardware_gated".to_string()))
    }

    pub async fn unlock<R: Runtime>(
        app: &AppHandle<R>,
        reason: String,
    ) -> Result<(String, String), BiometricError> {
        let handle = app
            .try_state::<AndroidBiometricHandle<R>>()
            .ok_or_else(|| BiometricError::Unavailable("Biometric plugin not initialized.".to_string()))?;

        let req = AndroidUnlockReq {
            title: "Unlock BitNotes".to_string(),
            subtitle: reason,
            cancel_title: "Use Passphrase".to_string(),
        };

        let resp = handle
            .0
            .run_mobile_plugin::<AndroidUnlockResp>("unlockSecret", req)
            .map_err(|e| BiometricError::from_tagged_message(&e.to_string()))?;

        Ok((
            resp.secret,
            resp.security_tier.unwrap_or_else(|| "hardware_gated".to_string()),
        ))
    }

    pub fn clear<R: Runtime>(app: &AppHandle<R>) {
        if let Some(handle) = app.try_state::<AndroidBiometricHandle<R>>() {
            let _: Result<serde_json::Value, _> = handle.0.run_mobile_plugin("clearSecret", ());
        }
    }
}

// ─── Public Cross-Platform API ────────────────────────────────────────────────

pub async fn get_status<R: Runtime>(app: &AppHandle<R>) -> BiometricStatus {
    #[cfg(target_os = "macos")]
    {
        return macos::status(app).await;
    }
    #[cfg(target_os = "android")]
    {
        return android::status(app).await;
    }
    #[cfg(not(any(target_os = "macos", target_os = "android")))]
    {
        let _ = app;
        BiometricStatus {
            supported: false,
            enrolled: false,
            enabled: false,
            biometry_type: "none".to_string(),
            security_tier: "unavailable".to_string(),
            reason: Some("Biometric unlock is supported on macOS and Android.".to_string()),
        }
    }
}

pub async fn enroll<R: Runtime>(
    app: &AppHandle<R>,
    secret: String,
    reason: &str,
) -> Result<String, BiometricError> {
    #[cfg(target_os = "macos")]
    {
        let _ = app;
        return macos::enroll(secret, reason.to_string()).await;
    }
    #[cfg(target_os = "android")]
    {
        return android::enroll(app, secret, reason.to_string()).await;
    }
    #[cfg(not(any(target_os = "macos", target_os = "android")))]
    {
        let mut s = secret;
        zeroize_string(&mut s);
        let _ = (app, reason);
        Err(BiometricError::Unavailable(
            "Biometric unlock is not supported on this platform.".to_string(),
        ))
    }
}

pub async fn unlock<R: Runtime>(
    app: &AppHandle<R>,
    reason: &str,
) -> Result<(String, String), BiometricError> {
    #[cfg(target_os = "macos")]
    {
        let _ = app;
        return macos::unlock(reason.to_string()).await;
    }
    #[cfg(target_os = "android")]
    {
        return android::unlock(app, reason.to_string()).await;
    }
    #[cfg(not(any(target_os = "macos", target_os = "android")))]
    {
        let _ = (app, reason);
        Err(BiometricError::Unavailable(
            "Biometric unlock is not supported on this platform.".to_string(),
        ))
    }
}

pub fn clear<R: Runtime>(app: &AppHandle<R>) {
    #[cfg(target_os = "macos")]
    {
        macos::clear();
    }
    #[cfg(target_os = "android")]
    {
        android::clear(app);
    }
    set_enabled_flag(app, false, None);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tagged_biometric_errors_roundtrip() {
        let cases = [
            BiometricError::Cancelled("user cancelled".to_string()),
            BiometricError::Invalidated("biometrics changed".to_string()),
            BiometricError::Lockout("too many attempts".to_string()),
            BiometricError::Unavailable("no hardware".to_string()),
            BiometricError::Failed("unexpected error".to_string()),
        ];

        for case in cases {
            let msg = case.to_command_message();
            let parsed = BiometricError::from_tagged_message(&msg);
            assert_eq!(parsed, case);
        }
    }

    #[test]
    fn zeroize_string_clears_contents() {
        let mut s = String::from("super-secret-passphrase");
        zeroize_string(&mut s);
        assert!(s.is_empty());
        assert_eq!(s.len(), 0);
    }
}
