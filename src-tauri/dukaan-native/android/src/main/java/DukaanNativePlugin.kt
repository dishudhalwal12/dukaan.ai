package ai.dukaan.pos.bridge

import android.Manifest
import android.app.Activity
import android.app.ActivityManager
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.BatteryManager
import android.os.Build
import android.os.Environment
import android.os.StatFs
import android.provider.Settings
import android.telephony.TelephonyManager
import android.webkit.WebView
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import com.google.firebase.messaging.FirebaseMessaging
import java.util.Locale
import java.util.TimeZone
import kotlin.math.round

@TauriPlugin
class DukaanNativePlugin(private val activity: Activity) : Plugin(activity) {
    companion object {
        const val PREFS_NAME = "dukaan_fcm_prefs"
        const val PREFS_KEY_TOKEN = "dukaan_fcm_token"

        @Volatile
        private var instance: DukaanNativePlugin? = null

        @Volatile
        private var pendingNavTab: String? = null

        @Volatile
        private var pendingNavOrderId: String? = null

        fun setPendingNotificationNav(tab: String?, orderId: String?) {
            val cleanTab = tab?.trim()?.takeIf { it.isNotEmpty() }
            val cleanOrderId = orderId?.trim()?.takeIf { it.isNotEmpty() }
            if (cleanTab == null && cleanOrderId == null) return
            pendingNavTab = cleanTab ?: "orders"
            pendingNavOrderId = cleanOrderId
        }

        fun consumePendingNotificationNavData(): Pair<String?, String?> {
            val t = pendingNavTab
            val o = pendingNavOrderId
            pendingNavTab = null
            pendingNavOrderId = null
            return Pair(t, o)
        }

        fun notifyNewToken(context: Context, token: String) {
            context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putString(PREFS_KEY_TOKEN, token)
                .apply()

            instance?.let { plugin ->
                val data = JSObject()
                data.put("token", token)
                data.put("platform", "android")
                plugin.trigger("fcm-token", data)
            }
        }
    }

    override fun load(webView: WebView) {
        super.load(webView)
        instance = this
    }

    private fun readCachedToken(): String? {
        return activity.applicationContext
            .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .getString(PREFS_KEY_TOKEN, null)
    }

    private fun cacheToken(token: String) {
        activity.applicationContext
            .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putString(PREFS_KEY_TOKEN, token)
            .apply()
    }

    @Command
    fun getFcmToken(invoke: Invoke) {
        try {
            FirebaseMessaging.getInstance().token
                .addOnSuccessListener { token ->
                    if (!token.isNullOrBlank()) {
                        cacheToken(token)
                    }
                    val ret = JSObject()
                    ret.put("token", if (token.isNullOrBlank()) readCachedToken() else token)
                    ret.put("platform", "android")
                    invoke.resolve(ret)
                }
                .addOnFailureListener {
                    val ret = JSObject()
                    ret.put("token", readCachedToken())
                    ret.put("platform", "android")
                    invoke.resolve(ret)
                }
        } catch (_: Throwable) {
            val ret = JSObject()
            ret.put("token", readCachedToken())
            ret.put("platform", "android")
            invoke.resolve(ret)
        }
    }

    @Command
    fun getMobileDeviceInfo(invoke: Invoke) {
        val ctx = activity.applicationContext
        val ret = JSObject()

        ret.put("manufacturer", Build.MANUFACTURER)
        ret.put("model", Build.MODEL)
        ret.put("brand", Build.BRAND)
        ret.put("device", Build.DEVICE)
        ret.put("os_name", "Android")
        ret.put("os_version", Build.VERSION.RELEASE)
        ret.put("sdk_int", Build.VERSION.SDK_INT)

        // App version
        val appVersion = try {
            val pkgInfo = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                ctx.packageManager.getPackageInfo(
                    ctx.packageName,
                    android.content.pm.PackageManager.PackageInfoFlags.of(0)
                )
            } else {
                @Suppress("DEPRECATION")
                ctx.packageManager.getPackageInfo(ctx.packageName, 0)
            }
            pkgInfo.versionName
        } catch (_: Throwable) {
            null
        }
        ret.put("app_version", appVersion)

        // Battery
        try {
            val batteryIntent = ctx.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
            if (batteryIntent != null) {
                val level = batteryIntent.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
                val scale = batteryIntent.getIntExtra(BatteryManager.EXTRA_SCALE, -1)
                val pct = if (level >= 0 && scale > 0) ((level * 100f) / scale).toInt() else null
                val status = batteryIntent.getIntExtra(BatteryManager.EXTRA_STATUS, -1)
                val charging = status == BatteryManager.BATTERY_STATUS_CHARGING ||
                    status == BatteryManager.BATTERY_STATUS_FULL
                ret.put("battery_level_percentage", pct)
                ret.put("is_device_charging", charging)
            }
        } catch (_: Throwable) {
            ret.put("battery_level_percentage", null)
            ret.put("is_device_charging", null)
        }

        // RAM
        try {
            val am = ctx.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
            val memInfo = ActivityManager.MemoryInfo()
            am.getMemoryInfo(memInfo)
            val totalGb = round((memInfo.totalMem.toDouble() / (1024.0 * 1024.0 * 1024.0)) * 100.0) / 100.0
            ret.put("total_ram_gb", totalGb)
        } catch (_: Throwable) {
            ret.put("total_ram_gb", null)
        }

        // Internal storage
        try {
            val stat = StatFs(Environment.getDataDirectory().path)
            ret.put("storage_total_bytes", stat.totalBytes)
            ret.put("storage_free_bytes", stat.availableBytes)
        } catch (_: Throwable) {
            ret.put("storage_total_bytes", null)
            ret.put("storage_free_bytes", null)
        }

        // Network type
        ret.put("network_type", detectNetworkType(ctx))
        ret.put("locale", Locale.getDefault().toLanguageTag())
        ret.put("timezone", TimeZone.getDefault().id)

        invoke.resolve(ret)
    }

    @Command
    fun getNotificationStatus(invoke: Invoke) {
        val ctx = activity.applicationContext
        val permissionGranted = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS) ==
                PackageManager.PERMISSION_GRANTED
        } else {
            true
        }
        val osEnabled = try {
            NotificationManagerCompat.from(ctx).areNotificationsEnabled()
        } catch (_: Throwable) {
            permissionGranted
        }

        var soundEnabled = osEnabled && permissionGranted
        var channelBlocked = false
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            try {
                val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
                val channel = nm?.getNotificationChannel("dukaan_orders_v3")
                if (channel != null) {
                    if (channel.importance == NotificationManager.IMPORTANCE_NONE) {
                        channelBlocked = true
                        soundEnabled = false
                    } else if (channel.sound == null || channel.importance < NotificationManager.IMPORTANCE_DEFAULT) {
                        soundEnabled = false
                    }
                }
            } catch (_: Throwable) {
            }
        }

        val ret = JSObject()
        ret.put("supported", true)
        ret.put("platform", "android")
        ret.put("granted", permissionGranted && osEnabled)
        ret.put("notifications_enabled", osEnabled)
        ret.put("sound_enabled", soundEnabled)
        ret.put("channel_blocked", channelBlocked)
        invoke.resolve(ret)
    }

    @Command
    fun openNotificationSettings(invoke: Invoke) {
        val ctx = activity.applicationContext
        try {
            val intent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
                    putExtra(Settings.EXTRA_APP_PACKAGE, ctx.packageName)
                }
            } else {
                Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                    data = Uri.fromParts("package", ctx.packageName, null)
                }
            }
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            ctx.startActivity(intent)
        } catch (_: Throwable) {
            try {
                val fallback = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                    data = Uri.fromParts("package", ctx.packageName, null)
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                ctx.startActivity(fallback)
            } catch (_: Throwable) {
            }
        }
        val ret = JSObject()
        ret.put("opened", true)
        invoke.resolve(ret)
    }

    @Command
    fun consumePendingNotificationNav(invoke: Invoke) {
        val (tab, orderId) = consumePendingNotificationNavData()
        val ret = JSObject()
        ret.put("tab", tab)
        ret.put("order_id", orderId)
        invoke.resolve(ret)
    }

    private fun detectNetworkType(ctx: Context): String {
        return try {
            val cm = ctx.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
            val network = cm.activeNetwork ?: return "Offline"
            val caps = cm.getNetworkCapabilities(network) ?: return "Offline"
            when {
                caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "WiFi"
                caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "WiFi"
                caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> {
                    try {
                        val tm = ctx.getSystemService(Context.TELEPHONY_SERVICE) as TelephonyManager
                        @Suppress("DEPRECATION")
                        when (tm.dataNetworkType) {
                            TelephonyManager.NETWORK_TYPE_NR -> "5G"
                            TelephonyManager.NETWORK_TYPE_LTE -> "4G"
                            else -> "Cellular"
                        }
                    } catch (_: SecurityException) {
                        "Cellular"
                    }
                }
                else -> "Offline"
            }
        } catch (_: Throwable) {
            "Offline"
        }
    }
}
