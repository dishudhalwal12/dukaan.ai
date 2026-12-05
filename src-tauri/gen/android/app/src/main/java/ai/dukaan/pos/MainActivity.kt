package ai.dukaan.pos

import android.os.Bundle
import android.view.View
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import kotlin.math.max

class MainActivity : TauriActivity() {
  private var dukaanWebView: WebView? = null

  override val handleBackNavigation: Boolean = false

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)

    val controller = WindowCompat.getInsetsController(window, window.decorView)
    controller.isAppearanceLightStatusBars = false
    controller.isAppearanceLightNavigationBars = false

    DukaanFirebaseMessagingService.ensureNotificationChannels(this)

    val contentRoot = findViewById<View>(android.R.id.content)
    if (contentRoot != null) {
      ViewCompat.setOnApplyWindowInsetsListener(contentRoot) { view, insets ->
        val sysBars = insets.getInsets(
          WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
        )
        val imeBottom = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
        view.setPadding(sysBars.left, sysBars.top, sysBars.right, max(sysBars.bottom, imeBottom))
        WindowInsetsCompat.CONSUMED
      }
      ViewCompat.requestApplyInsets(contentRoot)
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
