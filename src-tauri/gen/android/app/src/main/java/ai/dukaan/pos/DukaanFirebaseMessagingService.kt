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
import android.graphics.drawable.Icon
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.content.FileProvider
import ai.dukaan.pos.bridge.DukaanNativePlugin
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import org.json.JSONArray
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import kotlin.math.max

class DukaanFirebaseMessagingService : FirebaseMessagingService() {
    companion object {
        const val CHANNEL_ORDERS = "dukaan_orders_v3"
        const val CHANNEL_DEALS = "dukaan_deals_v3"
        const val CHANNEL_VIP = "dukaan_vip_v3"
        const val CHANNEL_GENERAL = "dukaan_general_v3"
        // Legacy alias for older callers
        const val CHANNEL_ID = CHANNEL_ORDERS

        private val ALLOWED_TABS = setOf("orders", "dashboard", "catalog", "sales", "insights", "settings")

        private data class PushAction(
            val label: String,
            val action: String,
            val tab: String,
        )

        private data class DownloadedMedia(
            val bitmap: Bitmap?,
            val contentUri: Uri?,
            val isGif: Boolean,
        )

        private fun soundUriForChannel(context: Context, channelId: String): Uri {
            return when (channelId) {
                CHANNEL_ORDERS -> Uri.parse("android.resource://${context.packageName}/${R.raw.dukaan_order_chime}")
                CHANNEL_DEALS -> Uri.parse("android.resource://${context.packageName}/${R.raw.dukaan_deal_alert}")
                CHANNEL_VIP -> Uri.parse("android.resource://${context.packageName}/${R.raw.dukaan_vip_chime}")
                else -> RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)
            }
        }

        fun resolveChannelId(rawStyleOrId: String?): String {
            val s = (rawStyleOrId ?: "").trim().lowercase()
            return when {
                s == "vip" || s == "vip_sparkle" || s == CHANNEL_VIP || s == "dukaan_vip_chime" -> CHANNEL_VIP
                s == "deal" || s == "deals" || s == CHANNEL_DEALS || s == "dukaan_deal_alert" -> CHANNEL_DEALS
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
                Triple(CHANNEL_VIP, "VIP Sparkle", "High-priority sparkling chime for VIP store updates and rewards"),
                Triple(CHANNEL_GENERAL, "General Updates", "Standard system notification sound for general updates"),
            )

            for ((id, name, desc) in specs) {
                if (nm.getNotificationChannel(id) != null) continue
                val channel = NotificationChannel(id, name, NotificationManager.IMPORTANCE_HIGH).apply {
                    description = desc
                    lockscreenVisibility = Notification.VISIBILITY_PUBLIC
                    enableVibration(true)
                    vibrationPattern = when (id) {
                        CHANNEL_ORDERS -> longArrayOf(0, 220, 120, 260)
                        CHANNEL_VIP -> longArrayOf(0, 120, 80, 140, 80, 240)
                        else -> longArrayOf(0, 180, 100, 180)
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

        private fun parseActions(rawJson: String?, fallbackTab: String): List<PushAction> {
            val raw = (rawJson ?: "").trim()
            if (raw.isEmpty()) return emptyList()
            val out = mutableListOf<PushAction>()
            try {
                val arr = JSONArray(raw)
                for (i in 0 until arr.length()) {
                    val obj = arr.optJSONObject(i) ?: continue
                    val label = obj.optString("label", "").trim().take(28)
                    if (label.isEmpty()) continue
                    val action = obj.optString("action", "open").trim().lowercase()
                    val candidateTab = obj.optString("tab", fallbackTab).trim().lowercase()
                    val safeTab = if (action == "dismiss") "dismiss" else if (ALLOWED_TABS.contains(candidateTab)) candidateTab else fallbackTab
                    out.add(PushAction(label, if (action == "dismiss") "dismiss" else "open", safeTab))
                    if (out.size >= 2) break
                }
            } catch (_: Throwable) {
                // Ignore malformed action JSON cleanly
            }
            return out
        }

        private fun isGifHeader(bytes: ByteArray): Boolean {
            if (bytes.size < 6) return false
            val header = String(bytes, 0, 6, Charsets.US_ASCII)
            return header == "GIF87a" || header == "GIF89a"
        }

        private fun decodeDownsampledBitmap(bytes: ByteArray, maxDim: Int = 1024): Bitmap? {
            return try {
                val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
                var sampleSize = 1
                val largest = max(bounds.outWidth, bounds.outHeight)
                if (largest > maxDim) {
                    var half = largest / 2
                    while (half / sampleSize >= maxDim) {
                        sampleSize *= 2
                    }
                }
                val opts = BitmapFactory.Options().apply { inSampleSize = sampleSize.coerceAtLeast(1) }
                BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts)
            } catch (_: Throwable) {
                null
            }
        }

        private fun trimMediaCache(dir: File, maxFiles: Int = 15) {
            try {
                val files = dir.listFiles()?.sortedBy { it.lastModified() } ?: return
                if (files.size <= maxFiles) return
                for (i in 0 until (files.size - maxFiles)) {
                    files[i].delete()
                }
            } catch (_: Throwable) {
            }
        }

        private fun downloadNotificationMedia(
            context: Context,
            imageUrl: String?,
            hintIsGif: Boolean,
            notificationId: Int
        ): DownloadedMedia? {
            val raw = (imageUrl ?: "").trim()
            if (!raw.startsWith("https://", ignoreCase = true)) return null
            var conn: HttpURLConnection? = null
            return try {
                conn = (URL(raw).openConnection() as HttpURLConnection).apply {
                    connectTimeout = 4000
                    readTimeout = 6000
                    instanceFollowRedirects = false
                    doInput = true
                }
                conn.connect()
                if (conn.responseCode !in 200..299) return null
                val bytes = conn.inputStream.use { input ->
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
                    out.toByteArray()
                }
                if (bytes.isEmpty()) return null

                val looksLikeGif = hintIsGif || raw.contains(".gif", ignoreCase = true) || isGifHeader(bytes)
                val bitmap = decodeDownsampledBitmap(bytes, 1024)
                var contentUri: Uri? = null

                if (looksLikeGif && Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                    try {
                        val mediaDir = File(context.cacheDir, "push_media").apply { mkdirs() }
                        trimMediaCache(mediaDir)
                        val file = File(mediaDir, "push_${notificationId}.gif")
                        FileOutputStream(file).use { it.write(bytes) }
                        val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
                        context.grantUriPermission(
                            "com.android.systemui",
                            uri,
                            Intent.FLAG_GRANT_READ_URI_PERMISSION
                        )
                        contentUri = uri
                    } catch (_: Throwable) {
                        contentUri = null
                    }
                }

                if (bitmap == null && contentUri == null) null
                else DownloadedMedia(bitmap = bitmap, contentUri = contentUri, isGif = looksLikeGif)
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
        val hintIsGif = (remoteMessage.data["isGif"] ?: "").equals("true", ignoreCase = true)
        val subText = (remoteMessage.data["subText"] ?: "").trim().take(32)
        val pushType = remoteMessage.data["type"] ?: "push"
        val orderId = remoteMessage.data["orderId"] ?: ""
        val rawTab = (remoteMessage.data["tab"] ?: "").trim().lowercase()
        val targetTab = when {
            ALLOWED_TABS.contains(rawTab) -> rawTab
            pushType == "new_order" || pushType == "demo_order" || orderId.isNotEmpty() -> "orders"
            else -> "dashboard"
        }
        val actions = parseActions(remoteMessage.data["actions"], targetTab)

        showNotification(
            title = title,
            body = body,
            channelId = channelId,
            accentColor = accentColor,
            subText = subText,
            imageUrl = imageUrl,
            hintIsGif = hintIsGif,
            pushType = pushType,
            targetTab = targetTab,
            orderId = orderId,
            actions = actions,
        )
    }

    private fun showNotification(
        title: String,
        body: String,
        channelId: String,
        accentColor: Int,
        subText: String,
        imageUrl: String?,
        hintIsGif: Boolean,
        pushType: String,
        targetTab: String,
        orderId: String,
        actions: List<PushAction>,
    ) {
        ensureNotificationChannels(this)
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

        // Keep request codes within 32-bit signed range cleanly even when multiplying by 10 for action buttons
        val notificationId = ((System.currentTimeMillis() and 0x07ffffff).toInt()).coerceAtLeast(1)

        val launchIntent = Intent(this, MainActivity::class.java).apply {
            action = "ai.dukaan.pos.NOTIF_TAP_$notificationId"
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra("type", pushType)
            putExtra("tab", targetTab)
            if (orderId.isNotEmpty()) putExtra("orderId", orderId)
        }
        val pendingFlags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        val pendingIntent = PendingIntent.getActivity(this, notificationId * 10, launchIntent, pendingFlags)

        val appLargeIcon = try {
            BitmapFactory.decodeResource(resources, R.mipmap.ic_launcher)
        } catch (_: Exception) {
            null
        }
        val media = downloadNotificationMedia(this, imageUrl, hintIsGif, notificationId)

        val builder = NotificationCompat.Builder(this, channelId)
            .setSmallIcon(R.drawable.ic_stat_dukaan)
            .setColor(accentColor)
            .setLargeIcon(media?.bitmap ?: appLargeIcon)
            .setContentTitle(title)
            .setContentText(body)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setDefaults(NotificationCompat.DEFAULT_VIBRATE or NotificationCompat.DEFAULT_LIGHTS)
            .setSound(soundUriForChannel(this, channelId))
            .setAutoCancel(true)
            .setContentIntent(pendingIntent)

        if (subText.isNotEmpty()) {
            builder.setSubText(subText)
        }

        if (media != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE && media.isGif && media.contentUri != null) {
            builder.setStyle(
                NotificationCompat.BigPictureStyle()
                    .bigPicture(Icon.createWithContentUri(media.contentUri))
                    .bigLargeIcon(null as Bitmap?)
                    .setSummaryText(body)
            )
        } else if (media?.bitmap != null) {
            builder.setStyle(
                NotificationCompat.BigPictureStyle()
                    .bigPicture(media.bitmap)
                    .bigLargeIcon(null as Bitmap?)
                    .setSummaryText(body)
            )
        } else {
            builder.setStyle(NotificationCompat.BigTextStyle().bigText(body))
        }

        actions.forEachIndexed { idx, act ->
            val reqCode = notificationId * 10 + idx + 1
            val actionPending = if (act.action == "dismiss") {
                val dismissIntent = Intent(this, DukaanNotificationDismissReceiver::class.java).apply {
                    action = "ai.dukaan.pos.NOTIF_DISMISS_$reqCode"
                    putExtra(DukaanNotificationDismissReceiver.EXTRA_NOTIFICATION_ID, notificationId)
                }
                PendingIntent.getBroadcast(this, reqCode, dismissIntent, pendingFlags)
            } else {
                val actIntent = Intent(this, MainActivity::class.java).apply {
                    action = "ai.dukaan.pos.NOTIF_ACTION_$reqCode"
                    flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                    putExtra("type", pushType)
                    putExtra("tab", act.tab)
                    if (orderId.isNotEmpty()) putExtra("orderId", orderId)
                    putExtra("dismissNotificationId", notificationId)
                }
                PendingIntent.getActivity(this, reqCode, actIntent, pendingFlags)
            }
            builder.addAction(0, act.label, actionPending)
        }

        nm.notify(notificationId, builder.build())
    }
}
