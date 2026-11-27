package com.detechtive.fleettracker.camera.stream

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import com.detechtive.fleettracker.camera.R
import com.detechtive.fleettracker.camera.ui.MainActivity

object Notifications {
    const val CHANNEL_STREAM = "stream"
    const val CHANNEL_ALERTS = "alerts"
    const val ID_STREAM = 1
    const val ID_RESUME = 2

    fun ensureChannels(ctx: Context) {
        val nm = ctx.getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CHANNEL_STREAM, ctx.getString(R.string.channel_stream), NotificationManager.IMPORTANCE_LOW).apply {
            description = ctx.getString(R.string.channel_stream_desc)
            setShowBadge(false)
        })
        nm.createNotificationChannel(NotificationChannel(CHANNEL_ALERTS, ctx.getString(R.string.channel_alerts), NotificationManager.IMPORTANCE_HIGH).apply {
            description = ctx.getString(R.string.channel_alerts_desc)
        })
    }

    private fun openApp(ctx: Context): PendingIntent = PendingIntent.getActivity(
        ctx, 0, Intent(ctx, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )

    fun streaming(ctx: Context, title: String, text: String): Notification {
        val stop = PendingIntent.getService(
            ctx, 1, Intent(ctx, StreamingService::class.java).setAction(StreamingService.ACTION_STOP), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        return Notification.Builder(ctx, CHANNEL_STREAM)
            .setSmallIcon(R.drawable.ic_stat_camera)
            .setContentTitle(title)
            .setContentText(text)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(Notification.CATEGORY_SERVICE)
            .setContentIntent(openApp(ctx))
            .addAction(Notification.Action.Builder(null, "Stop camera", stop).build())
            .apply { if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE) }
            .build()
    }

    fun resume(ctx: Context, text: String) {
        val nm = ctx.getSystemService(NotificationManager::class.java)
        nm.notify(ID_RESUME, Notification.Builder(ctx, CHANNEL_ALERTS)
            .setSmallIcon(R.drawable.ic_stat_camera)
            .setContentTitle("Camera streaming stopped")
            .setContentText(text)
            .setStyle(Notification.BigTextStyle().bigText(text))
            .setAutoCancel(true)
            .setContentIntent(openApp(ctx))
            .build())
    }
}
