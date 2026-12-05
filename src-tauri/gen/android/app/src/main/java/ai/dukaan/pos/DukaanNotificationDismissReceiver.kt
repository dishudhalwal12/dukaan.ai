package ai.dukaan.pos

import android.app.NotificationManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** Cancels a rich notification when the user taps an inline "Later" / dismiss action button. */
class DukaanNotificationDismissReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        val notificationId = intent?.getIntExtra(EXTRA_NOTIFICATION_ID, 0) ?: 0
        if (notificationId <= 0) return
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        nm.cancel(notificationId)
    }

    companion object {
        const val EXTRA_NOTIFICATION_ID = "notificationId"
    }
}
