package ai.dukaan.pos

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.view.View
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import ai.dukaan.pos.bridge.DukaanNativePlugin
import com.google.firebase.messaging.FirebaseMessaging
import org.json.JSONObject
import kotlin.math.max

class MainActivity : TauriActivity() {
  private var dukaanWebView: WebView? = null

  override val handleBackNavigation: Boolean = false

  companion object {
    private const val REQ_POST_NOTIFICATIONS = 4101
    private const val PREF_NOTIF_OS_PROMPTED = "notif_os_prompted"
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)

    val controller = WindowCompat.getInsetsController(window, window.decorView)
    controller.isAppearanceLightStatusBars = false
    controller.isAppearanceLightNavigationBars = false

    DukaanFirebaseMessagingService.ensureNotificationChannels(this)
    requestFirstLaunchNotificationPermission()
    handleNotificationIntent(intent)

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

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    handleNotificationIntent(intent)
  }

  private fun requestFirstLaunchNotificationPermission() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
    val granted = ContextCompat.checkSelfPermission(
      this,
      Manifest.permission.POST_NOTIFICATIONS
    ) == PackageManager.PERMISSION_GRANTED
    if (granted) return

    val prefs = applicationContext.getSharedPreferences(DukaanNativePlugin.PREFS_NAME, Context.MODE_PRIVATE)
    if (!prefs.getBoolean(PREF_NOTIF_OS_PROMPTED, false)) {
      prefs.edit().putBoolean(PREF_NOTIF_OS_PROMPTED, true).apply()
      ActivityCompat.requestPermissions(
        this,
        arrayOf(Manifest.permission.POST_NOTIFICATIONS),
        REQ_POST_NOTIFICATIONS
      )
    }
  }

  override fun onRequestPermissionsResult(
    requestCode: Int,
    permissions: Array<out String>,
    grantResults: IntArray
  ) {
    super.onRequestPermissionsResult(requestCode, permissions, grantResults)
    if (requestCode == REQ_POST_NOTIFICATIONS) {
      val granted = grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED
      if (granted) {
        DukaanFirebaseMessagingService.ensureNotificationChannels(this)
        try {
          FirebaseMessaging.getInstance().token.addOnSuccessListener { token ->
            if (!token.isNullOrBlank()) {
              DukaanNativePlugin.notifyNewToken(applicationContext, token)
            }
          }
        } catch (_: Throwable) {
        }
      }
      dispatchPermissionEventToWebView(granted)
    }
  }

  private fun dispatchPermissionEventToWebView(granted: Boolean) {
    val wv = dukaanWebView ?: return
    wv.post {
      wv.evaluateJavascript(
        "window.dispatchEvent(new CustomEvent('dukaan-notif-permission', { detail: { granted: $granted } }));",
        null
      )
    }
  }

  private fun handleNotificationIntent(incoming: Intent?) {
    if (incoming == null) return
    val extras = incoming.extras ?: return
    val dismissId = extras.getInt("dismissNotificationId", 0)
    if (dismissId > 0) {
      try {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? android.app.NotificationManager
        nm?.cancel(dismissId)
      } catch (_: Throwable) {
      }
      incoming.removeExtra("dismissNotificationId")
    }

    val rawType = extras.getString("type") ?: ""
    val rawOrderId = extras.getString("orderId") ?: extras.getString("order_id") ?: ""
    var rawTab = extras.getString("tab") ?: ""

    if (rawTab.isBlank() && (rawType == "new_order" || rawType == "demo_order" || rawOrderId.isNotBlank())) {
      rawTab = "orders"
    }

    if (rawTab.isBlank() && rawOrderId.isBlank()) return

    val cleanTab = rawTab.trim().lowercase()
    val cleanOrderId = rawOrderId.trim()
    DukaanNativePlugin.setPendingNotificationNav(cleanTab, cleanOrderId)

    incoming.removeExtra("tab")
    incoming.removeExtra("orderId")
    incoming.removeExtra("order_id")

    val wv = dukaanWebView
    if (wv != null) {
      val detail = JSONObject().apply {
        put("tab", cleanTab)
        if (cleanOrderId.isNotEmpty()) put("orderId", cleanOrderId)
      }.toString()
      wv.post {
        wv.evaluateJavascript(
          "window.dispatchEvent(new CustomEvent('dukaan-notif-nav', { detail: $detail }));",
          null
        )
      }
    }
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    dukaanWebView = webView
  }
}
