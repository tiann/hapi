package app.hapi.companion.feature.settings

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import androidx.compose.runtime.compositionLocalOf
import app.hapi.companion.fcm.BadgeNotificationStatus
import app.hapi.companion.fcm.NotificationChannels

/** Shared with the activity's push-permission prompt; the Display screen owns no launcher. */
internal data class BadgeNotificationAccess(
    val status: BadgeNotificationStatus = BadgeNotificationStatus.UNAVAILABLE,
    val requestPermission: () -> Unit = {},
)

internal val LocalBadgeNotificationAccess = compositionLocalOf { BadgeNotificationAccess() }

/** The unread-badge channel's settings, then the app's notification page, then the app's own page. */
internal fun openBadgeNotificationSettings(context: Context, launch: (Intent) -> Unit = context::startActivity): Boolean =
    openNotificationSettings(context, launch, channelId = NotificationChannels.APP_BADGE_CHANNEL)

/** One push channel's settings (General → Notifications → channels), through the same fallback chain. */
internal fun openChannelNotificationSettings(
    context: Context,
    channelId: String,
    launch: (Intent) -> Unit = context::startActivity,
): Boolean = openNotificationSettings(context, launch, channelId = channelId)

/** The app's notification page — every channel at once — then the app's own page (General → Notifications). */
internal fun openAppNotificationSettings(context: Context, launch: (Intent) -> Unit = context::startActivity): Boolean =
    openNotificationSettings(context, launch, channelId = null)

/**
 * Some Settings implementations omit an activity or decline to start it. Try from narrow to broad:
 * the channel's page where there is one, the app's notification page, the app's details page.
 */
private fun openNotificationSettings(context: Context, launch: (Intent) -> Unit, channelId: String?): Boolean {
    val packageName = context.packageName
    val candidates = buildList {
        channelId?.let {
            add(
                Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
                    .putExtra(Settings.EXTRA_APP_PACKAGE, packageName)
                    .putExtra(Settings.EXTRA_CHANNEL_ID, it),
            )
        }
        add(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, packageName))
        add(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", packageName, null)))
    }
    for (intent in candidates) {
        // Don't preflight with resolveActivity: package-visibility filtering can hide capable handlers.
        try {
            launch(intent)
            return true
        } catch (_: ActivityNotFoundException) {
            // Try the next Settings destination.
        } catch (_: SecurityException) {
            // A vendor-provided Settings activity can exist but reject callers.
        }
    }
    return false
}
