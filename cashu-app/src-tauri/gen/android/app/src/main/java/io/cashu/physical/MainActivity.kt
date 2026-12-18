package io.cashu.physical

import android.content.Intent
import android.os.Bundle
import android.view.View
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge
import org.json.JSONObject

class MainActivity : TauriActivity() {
  private var activeWebView: WebView? = null
  private var pendingDeepLink: String? = null

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    captureDeepLink(intent)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    captureDeepLink(intent)
  }

  override fun onWebViewCreate(webView: WebView) {
    activeWebView = webView
    // Disable native overscroll glow/bounce so touch events reach
    // the JavaScript pull-to-refresh handler
    webView.overScrollMode = View.OVER_SCROLL_NEVER
    dispatchPendingDeepLink(webView)
  }

  override fun onResume() {
    super.onResume()
    activeWebView?.let { dispatchPendingDeepLink(it) }
  }

  private fun captureDeepLink(intent: Intent?) {
    if (intent?.action != Intent.ACTION_VIEW) return
    val uri = intent.dataString?.trim() ?: return
    if (uri.isEmpty()) return
    pendingDeepLink = uri
    activeWebView?.let { dispatchPendingDeepLink(it) }
  }

  private fun dispatchPendingDeepLink(webView: WebView) {
    val uri = pendingDeepLink ?: return
    val quoted = JSONObject.quote(uri)
    val script =
      "window.__BITNOTES_PENDING_DEEP_LINK__ = $quoted;" +
      "window.dispatchEvent(new CustomEvent('bitnotes:deep-link', { detail: $quoted }));"
    // Post both immediately and after a short delay so cold-start WebView pages receive it once JS mounts.
    webView.post { webView.evaluateJavascript(script, null) }
    webView.postDelayed({
      if (pendingDeepLink == uri) {
        webView.evaluateJavascript(script, null)
        pendingDeepLink = null
      }
    }, 900L)
  }
}
