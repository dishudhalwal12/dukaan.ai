package ai.dukaan.pos

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import ai.dukaan.pos.bridge.DukaanNativePlugin
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import java.io.ByteArrayOutputStream
import java.net.HttpURLConnection
import java.net.URL

class DukaanFirebaseMessagingService : FirebaseMessagingService() {
    companion object {
        const val CHANNEL_ORDERS = "dukaan_orders_v3"
        const val CHANNEL_DEALS = "dukaan_deals_v3"
        const val CHANNEL_GENERAL = "dukaan_general_v3"
        // Legacy v2 ID alias for any callers referencing the old constant
        const val CHANNEL_ID = CHANNEL_ORDERS

        private fun soundUriForChannel(context: Context, channelId: String): Uri {
            return when (channelId) {
                CHANNEL_ORDERS -> Uri.parse("android.resource://${context.packageName}/${R.raw.dukaan_order_chime}")
                CHANNEL_DEALS -> Uri.parse("android.resource://${context.packageName}/${R.raw.dukaan_deal_alert}")
                else -> RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)
            }
        }

        fun resolveChannelId(rawStyleOrId: String?): String {
            val s = (rawStyleOrId ?: "").trim().lowercase()
            return when {
                s == "deal" || s == "deals" || s == CHANNEL_DEALS -> CHANNEL_DEALS
                s == "default" || s == "general" || s == CHANNEL_GENERAL -> CHANNEL_GENERAL
                else -> CHANNEL_ORDERS
            }
        }

        fun ensureAlertsNotificationChannel(context: Context) {
            ensureNotificationChannels(context)
        }

        fun ensureNotificationChannels(context: Context) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return

            val audioAttrs = AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build()

            val specs = listOf(
                Triple(CHANNEL_ORDERS, "Orders & Urgent Pings", "Loud crisp chime for new orders and urgent alerts"),
                Triple(CHANNEL_DEALS, "Deals & Promos", "Pleasant chime for Dukaan promotions and feature launches"),
                Triple(CHANNEL_GENERAL, "General Updates", "Standard system notification sound for general updates"),
            )

            for ((id, name, desc) in specs) {
                if (nm.getNotificationChannel(id) != null) continue
                val channel = NotificationChannel(id, name, NotificationManager.IMPORTANCE_HIGH).apply {
                    description = desc
                    lockscreenVisibility = Notification.VISIBILITY_PUBLIC
                    enableVibration(true)
                    vibrationPattern = if (id == CHANNEL_ORDERS) {
                        longArrayOf(0, 220, 120, 260)
                    } else {
                        longArrayOf(0, 180, 100, 180)
                    }
                    enableLights(true)
                    lightColor = Color.parseColor("#E6E6FA")
                    setShowBadge(true)
                    setSound(soundUriForChannel(context, id), audioAttrs)
                }
                nm.createNotificationChannel(channel)
            }
        }

        private fun parseAccentColor(raw: String?): Int {
            val candidate = (raw ?: "").trim()
            if (candidate.isNotEmpty()) {
                try {
                    return Color.parseColor(candidate)
                } catch (_: IllegalArgumentException) {
                    // Fall back to default accent below
                }
            }
            return Color.parseColor("#000000")
        }

        private fun downloadNotificationBitmap(imageUrl: String?): Bitmap? {
            val raw = (imageUrl ?: "").trim()
            if (!raw.startsWith("https://", ignoreCase = true)) return null
            var conn: HttpURLConnection? = null
            return try {
                conn = (URL(raw).openConnection() as HttpURLConnection).apply {
                    connectTimeout = 3500
                    readTimeout = 4500
                    instanceFollowRedirects = true
                    doInput = true
                }
                conn.connect()
                if (conn.responseCode !in 200..299) return null
                conn.inputStream.use { input ->
                    val out = ByteArrayOutputStream()
                    val buf = ByteArray(8192)
                    var total = 0
                    val maxBytes = 2 * 1024 * 1024
                    while (true) {
                        val n = input.read(buf)
                        if (n <= 0) break
                        total += n
                        if (total > maxBytes) return null
                        out.write(buf, 0, n)
                    }
                    val bytes = out.toByteArray()
                    BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
                }
            } catch (_: Throwable) {
                null
            } finally {
                try {
                    conn?.disconnect()
                } catch (_: Throwable) {
                }
            }
        }
    }

    override fun onNewToken(token: String) {
        super.onNewToken(token)
        DukaanNativePlugin.notifyNewToken(applicationContext, token)
    }

    override fun onMessageReceived(remoteMessage: RemoteMessage) {
        super.onMessageReceived(remoteMessage)

        val title = remoteMessage.notification?.title
            ?: remoteMessage.data["title"]
            ?: "Dukaan"
        val body = remoteMessage.notification?.body
            ?: remoteMessage.data["body"]
            ?: remoteMessage.data["message"]
            ?: "You have a new update."

        val channelId = resolveChannelId(
            remoteMessage.data["channelId"]
                ?: remoteMessage.notification?.channelId
                ?: remoteMessage.data["soundStyle"]
        )
        val accentColor = parseAccentColor(
            remoteMessage.data["color"] ?: remoteMessage.notification?.color
        )
        val imageUrl = remoteMessage.data["imageUrl"]
            ?: remoteMessage.notification?.imageUrl?.toString()
        val pushType = remoteMessage.data["type"] ?: "push"
        val orderId = remoteMessage.data["orderId"] ?: ""
        val targetTab = remoteMessage.data["tab"]
            ?: if (pushType == "new_order" || pushType == "demo_order" || orderId.isNotEmpty()) "orders" else ""

        showNotification(title, body, channelId, accentColor, imageUrl, pushType, targetTab, orderId)
    }

    private fun showNotification(
        title: String,
        body: String,
        channelId: String,
        accentColor: Int,
        imageUrl: String?,
        pushType: String,
        targetTab: String,
        orderId: String
    ) {
        ensureNotificationChannels(this)
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

        val notificationId = ((System.currentTimeMillis() and 0x7fffffff).toInt()).coerceAtLeast(1)

        val launchIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra("type", pushType)
            if (targetTab.isNotEmpty()) putExtra("tab", targetTab)
            if (orderId.isNotEmpty()) putExtra("orderId", orderId)
        }
        val pendingFlags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        val pendingIntent = PendingIntent.getActivity(this, notificationId, launchIntent, pendingFlags)

        val appLargeIcon = try {
            BitmapFactory.decodeResource(resources, R.mipmap.ic_launcher)
        } catch (_: Exception) {
            null
        }
        val heroBitmap = downloadNotificationBitmap(imageUrl)

        val builder = NotificationCompat.Builder(this, channelId)
            .setSmallIcon(R.drawable.ic_stat_dukaan)
            .setColor(accentColor)
            .setLargeIcon(heroBitmap ?: appLargeIcon)
            .setContentTitle(title)
            .setContentText(body)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setDefaults(NotificationCompat.DEFAULT_VIBRATE or NotificationCompat.DEFAULT_LIGHTS)
            .setSound(soundUriForChannel(this, channelId))
            .setAutoCancel(true)
            .setContentIntent(pendingIntent)

        if (heroBitmap != null) {
            builder.setStyle(
                NotificationCompat.BigPictureStyle()
                    .bigPicture(heroBitmap)
                    .bigLargeIcon(appLargeIcon)
                    .setSummaryText(body)
            )
        } else {
            builder.setStyle(NotificationCompat.BigTextStyle().bigText(body))
        }

        nm.notify(notificationId, builder.build())
    }
}
