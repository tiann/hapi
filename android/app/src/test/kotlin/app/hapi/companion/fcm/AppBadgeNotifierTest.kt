package app.hapi.companion.fcm

import android.Manifest
import android.app.Application
import android.app.Notification
import android.app.NotificationManager
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.R
import app.hapi.companion.di.localizedForAppLanguage
import app.hapi.companion.feature.sessions.SessionBadgeUpdate
import app.hapi.companion.feature.settings.AppLanguage
import app.hapi.data.push.PushPayload
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "en-rUS", application = Application::class)
class AppBadgeNotifierTest {
    private val app = ApplicationProvider.getApplicationContext<Application>()
    private val manager = checkNotNull(app.getSystemService(NotificationManager::class.java))
    private val notifier = AppBadgeNotifier(app)

    @Test
    fun `count uses one silent channel and Hold or Clear never cancels FCM notifications`() {
        shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        NotificationChannels.ensureCreated(app)
        val fcm = Notification.Builder(app, PushPayload.CHANNEL_READY).setSmallIcon(R.drawable.ic_stat_hapi).build()
        manager.notify("ready-session", 0x4150, fcm)
        notifier.apply(SessionBadgeUpdate.Count(2), AppLanguage.ENGLISH)
        notifier.apply(SessionBadgeUpdate.Hold, AppLanguage.ENGLISH)
        assertEquals(2, badge()?.number)
        assertEquals(NotificationChannels.APP_BADGE_CHANNEL, badge()?.channelId)
        assertEquals(Notification.VISIBILITY_PRIVATE, badge()?.visibility)
        val badgeChannel = checkNotNull(manager.getNotificationChannel(NotificationChannels.APP_BADGE_CHANNEL))
        assertEquals(NotificationManager.IMPORTANCE_MIN, badgeChannel.importance)
        assertNull(badgeChannel.sound)
        assertTrue(badgeChannel.canShowBadge())
        assertEquals(NotificationManager.IMPORTANCE_DEFAULT, checkNotNull(manager.getNotificationChannel(PushPayload.CHANNEL_READY)).importance)

        notifier.apply(SessionBadgeUpdate.Count(1), AppLanguage.ENGLISH)
        assertEquals(1, badge()?.number)
        assertEquals(2, manager.activeNotifications.size)
        notifier.apply(SessionBadgeUpdate.Clear, AppLanguage.ENGLISH)
        assertNull(badge())
        assertEquals("ready-session", manager.activeNotifications.single().tag)
    }

    @Test
    fun `denied permission degrades to no notification and later grant can retry`() {
        shadowOf(app).denyPermissions(Manifest.permission.POST_NOTIFICATIONS)
        notifier.apply(SessionBadgeUpdate.Count(3), AppLanguage.ENGLISH)
        assertNull(badge())
        shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        notifier.apply(SessionBadgeUpdate.Count(3), AppLanguage.ENGLISH)
        assertEquals(3, badge()?.number)
    }

    @Test
    fun `zero unread still creates a localized channel without posting anything`() {
        shadowOf(app).denyPermissions(Manifest.permission.POST_NOTIFICATIONS)
        notifier.apply(SessionBadgeUpdate.Clear, AppLanguage.JAPANESE)
        val channel = checkNotNull(manager.getNotificationChannel(NotificationChannels.APP_BADGE_CHANNEL))
        assertEquals(app.localizedForAppLanguage(AppLanguage.JAPANESE).getString(R.string.channel_app_badge), channel.name.toString())
        assertEquals(BadgeNotificationStatus.PERMISSION_REQUIRED, NotificationChannels.appBadgeStatus(app, AppLanguage.JAPANESE))
        assertNull(badge())
    }

    @Test
    fun `Hold removes only the local badge when permission is revoked and retries on grant`() {
        shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        NotificationChannels.ensureCreated(app)
        manager.notify("ready-session", 0x4150, Notification.Builder(app, PushPayload.CHANNEL_READY).setSmallIcon(R.drawable.ic_stat_hapi).build())
        notifier.apply(SessionBadgeUpdate.Count(5), AppLanguage.ENGLISH)
        assertEquals(5, badge()?.number)

        shadowOf(app).denyPermissions(Manifest.permission.POST_NOTIFICATIONS)
        notifier.apply(SessionBadgeUpdate.Hold, AppLanguage.ENGLISH)
        assertNull(badge())
        assertEquals("ready-session", manager.activeNotifications.single().tag)
        shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        notifier.apply(SessionBadgeUpdate.Hold, AppLanguage.ENGLISH)
        assertEquals(5, badge()?.number)
    }

    @Test
    fun `Hold observes app and channel blocks and channel label updates preserve user choices`() {
        shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        notifier.apply(SessionBadgeUpdate.Count(4), AppLanguage.ENGLISH)
        val system = shadowOf(manager)
        system.setNotificationsEnabled(false)
        assertEquals(BadgeNotificationStatus.APP_BLOCKED, NotificationChannels.appBadgeStatus(app, AppLanguage.ENGLISH))
        notifier.apply(SessionBadgeUpdate.Hold, AppLanguage.ENGLISH)
        assertNull(badge())
        system.setNotificationsEnabled(true)

        // The shadow returns the live channel; modify it as Android's Settings UI would.
        val channel = checkNotNull(manager.getNotificationChannel(NotificationChannels.APP_BADGE_CHANNEL))
        channel.importance = NotificationManager.IMPORTANCE_NONE
        notifier.apply(SessionBadgeUpdate.Hold, AppLanguage.JAPANESE)
        assertEquals(BadgeNotificationStatus.CHANNEL_BLOCKED, NotificationChannels.appBadgeStatus(app, AppLanguage.JAPANESE))
        assertEquals(NotificationManager.IMPORTANCE_NONE, channel.importance)
        assertNull(badge())

        channel.importance = NotificationManager.IMPORTANCE_MIN
        channel.setShowBadge(false)
        assertEquals(BadgeNotificationStatus.CHANNEL_BADGES_DISABLED, NotificationChannels.appBadgeStatus(app, AppLanguage.JAPANESE))
        notifier.apply(SessionBadgeUpdate.Hold, AppLanguage.JAPANESE)
        assertNull(badge())
        channel.setShowBadge(true)
        notifier.apply(SessionBadgeUpdate.Hold, AppLanguage.JAPANESE)
        assertEquals(4, badge()?.number)

        channel.setShowBadge(false)
        notifier.apply(SessionBadgeUpdate.Hold, AppLanguage.JAPANESE)
        notifier.apply(SessionBadgeUpdate.Clear, AppLanguage.JAPANESE)
        channel.setShowBadge(true)
        notifier.apply(SessionBadgeUpdate.Hold, AppLanguage.JAPANESE)
        assertNull(badge())
    }

    private fun badge(): Notification? = manager.activeNotifications.firstOrNull {
        it.id == AppBadgeNotifier.NOTIFICATION_ID && it.tag == AppBadgeNotifier.TAG
    }?.notification
}
