package ai.dukaan.pos

import android.os.Bundle
import android.view.View
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
  private var dukaanWebView: WebView? = null

  override val handleBackNavigation: Boolean = false

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    DukaanFirebaseMessagingService.ensureAlertsNotificationChannel(this)

    val contentRoot = findViewById<View>(android.R.id.content)
    if (contentRoot != null) {
      ViewCompat.setOnApplyWindowInsetsListener(contentRoot) { view, insets ->
        val imeBottom = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
        view.setPadding(view.paddingLeft, view.paddingTop, view.paddingRight, imeBottom)
        insets
      }
    }

    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        val wv = dukaanWebView
        if (wv == null) {
          moveTaskToBack(true)
          return
        }
        wv.evaluateJavascript("(function(){try{return window.__dukaanHandleBack ? Boolean(window.__dukaanHandleBack()) : false;}catch(e){return false;}})()") { result ->
          if (result == "true") return@evaluateJavascript
          if (wv.canGoBack()) {
            wv.goBack()
          } else {
            moveTaskToBack(true)
          }
        }
      }
    })
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    dukaanWebView = webView
  }
}
