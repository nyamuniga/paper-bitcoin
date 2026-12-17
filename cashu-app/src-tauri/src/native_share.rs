//! Native OS share bridge (Android `Intent.ACTION_SEND` chooser via Tauri mobile plugin).

use tauri::{AppHandle, Runtime};

#[cfg(target_os = "android")]
use serde::{Deserialize, Serialize};
#[cfg(target_os = "android")]
use tauri::Manager;

#[cfg(target_os = "android")]
struct AndroidShareHandle<R: Runtime>(tauri::plugin::PluginHandle<R>);

#[cfg(target_os = "android")]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AndroidShareTextReq {
    text: String,
    title: Option<String>,
}

#[cfg(target_os = "android")]
#[derive(Deserialize)]
struct AndroidShareTextResp {
    shared: bool,
}

pub fn init_plugin<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("native-share")
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            {
                let handle = _api.register_android_plugin("io.cashu.physical", "NativeSharePlugin")?;
                _app.manage(AndroidShareHandle(handle));
            }
            Ok(())
        })
        .build()
}

/// Opens the native Android Share Sheet (`Intent.ACTION_SEND`) when running on Android.
/// Returns `Ok(true)` if the native sheet was opened, or `Ok(false)` on platforms that should
/// fall back to Web Share API / clipboard.
#[tauri::command]
pub async fn share_text<R: Runtime>(
    app: AppHandle<R>,
    text: String,
    title: Option<String>,
) -> Result<bool, String> {
    if text.trim().is_empty() {
        return Err("Nothing to share".to_string());
    }

    #[cfg(target_os = "android")]
    {
        let handle = app
            .try_state::<AndroidShareHandle<R>>()
            .ok_or_else(|| "Native share plugin not initialized.".to_string())?;
        let resp = handle
            .0
            .run_mobile_plugin::<AndroidShareTextResp>(
                "shareText",
                AndroidShareTextReq { text, title },
            )
            .map_err(|e| e.to_string())?;
        return Ok(resp.shared);
    }

    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, text, title);
        Ok(false)
    }
}
