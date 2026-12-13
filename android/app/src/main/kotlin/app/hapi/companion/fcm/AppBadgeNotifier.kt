package app.hapi.companion.fcm

import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import androidx.core.app.NotificationCompat
import app.hapi.companion.MainActivity
import app.hapi.companion.R
import app.hapi.companion.di.localizedForAppLanguage
import app.hapi.companion.feature.sessions.SessionBadgeUpdate
import app.hapi.companion.feature.settings.AppLanguage

/** Android has no portable bare launcher-badge API: post one silent, private count notification. */
internal class AppBadgeNotifier(context: Context) {
    private val app = context.applicationContext

    // AppGraph serializes calls and sends Clear on sign-out, switch-off, and a Hold from a new hub.
    private var lastCount: Int? = null
    private var retryAfterBlock = false

    @SuppressLint("MissingPermission") // Rechecked at both the runtime- and app-permission layers.
    fun apply(update: SessionBadgeUpdate, language: AppLanguage) {
        val shouldClear = update == SessionBadgeUpdate.Clear || (update is SessionBadgeUpdate.Count && update.value <= 0)
        when {
            shouldClear -> {
                lastCount = null
                retryAfterBlock = false
            }
            update is SessionBadgeUpdate.Count -> lastCount = update.value
        }
        val manager = app.getSystemService(NotificationManager::class.java) ?: return
        try {
            val status = NotificationChannels.appBadgeStatus(app, language, manager)
            if (shouldClear || status.isBlocked) {
                retryAfterBlock = lastCount != null
                manager.cancel(TAG, NOTIFICATION_ID)
                return
            }
            if (status != BadgeNotificationStatus.AVAILABLE || (update == SessionBadgeUpdate.Hold && !retryAfterBlock)) return
            val count = lastCount ?: return
            val localized = app.localizedForAppLanguage(language)
            val title = localized.getString(R.string.channel_app_badge)
            val text = localized.resources.getQuantityString(R.plurals.app_badge_unread_sessions, count, count)
            // The OS slot may be gone after a permission change, even if the count hasn't changed.
            val previous = manager.activeNotifications.firstOrNull { it.tag == TAG && it.id == NOTIFICATION_ID }?.notification
            if (previous != null && previous.number == count &&
                previous.extras.getCharSequence(Notification.EXTRA_TITLE)?.toString() == title &&
                previous.extras.getCharSequence(Notification.EXTRA_TEXT)?.toString() == text
            ) {
                retryAfterBlock = false
                return
            }
            val launch = Intent(app, MainActivity::class.java)
                .setAction(Intent.ACTION_MAIN)
                .addCategory(Intent.CATEGORY_LAUNCHER)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            val notification = NotificationCompat.Builder(localized, NotificationChannels.APP_BADGE_CHANNEL)
                .setSmallIcon(R.drawable.ic_stat_hapi)
                .setContentTitle(title)
                .setContentText(text)
                .setNumber(count)
                .setBadgeIconType(NotificationCompat.BADGE_ICON_SMALL)
                .setContentIntent(PendingIntent.getActivity(app, NOTIFICATION_ID, launch, PendingIntent.FLAG_IMMUTABLE))
                .setOnlyAlertOnce(true)
                .setShowWhen(false)
                .setLocalOnly(true)
                .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                .build()
            manager.notify(TAG, NOTIFICATION_ID, notification)
            retryAfterBlock = false
        } catch (_: RuntimeException) {
            // Permission could be revoked mid-update; the next OS/list update retries.
        }
    }

    companion object {
        internal const val TAG = "hapi-local-unread-badge"
        internal const val NOTIFICATION_ID = 0x4842 // HB; distinct from the FCM slot and all its tags.
    }
}
