package ai.dukaan.pos

import android.os.Bundle
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    DukaanFirebaseMessagingService.ensureAlertsNotificationChannel(this)
  }
}
