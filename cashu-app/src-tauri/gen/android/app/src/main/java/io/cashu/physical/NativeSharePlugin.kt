package io.cashu.physical

import android.app.Activity
import android.content.Intent
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

@InvokeArg
class ShareTextArgs {
    lateinit var text: String
    var title: String? = null
}

@TauriPlugin
class NativeSharePlugin(private val activity: Activity) : Plugin(activity) {
    @Command
    fun shareText(invoke: Invoke) {
        val args = invoke.parseArgs(ShareTextArgs::class.java)
        val payload = args.text
        if (payload.isBlank()) {
            invoke.reject("Nothing to share")
            return
        }

        activity.runOnUiThread {
            try {
                val sendIntent = Intent(Intent.ACTION_SEND).apply {
                    type = "text/plain"
                    putExtra(Intent.EXTRA_TEXT, payload)
                    val subject = args.title?.takeIf { it.isNotBlank() }
                    if (subject != null) {
                        putExtra(Intent.EXTRA_SUBJECT, subject)
                    }
                }
                val chooser = Intent.createChooser(
                    sendIntent,
                    args.title?.takeIf { it.isNotBlank() } ?: "Share"
                )
                activity.startActivity(chooser)
                val result = JSObject()
                result.put("shared", true)
                invoke.resolve(result)
            } catch (err: Exception) {
                invoke.reject(err.message ?: "Unable to open Android share sheet")
            }
        }
    }
}
