package com.detechtive.fleettracker.camera.stream

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import com.detechtive.fleettracker.camera.net.SecureStore

/**
 * After a reboot Android (14+) does not allow a camera foreground service to
 * start without the user. If streaming was on before the reboot, remind the
 * user with a notification; tapping it opens the app to resume.
 */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BOOT_COMPLETED) return
        val store = SecureStore(context)
        if (store.shouldStream && store.loadPairing() != null) {
            Notifications.ensureChannels(context)
            Notifications.resume(context, "The phone restarted while it was streaming to DE-TECH-TIVE Fleet Tracker. Tap to resume the camera.")
        }
    }
}
