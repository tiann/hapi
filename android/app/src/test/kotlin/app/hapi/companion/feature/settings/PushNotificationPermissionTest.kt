package app.hapi.companion.feature.settings

import android.Manifest
import android.app.Application
import android.content.ActivityNotFoundException
import android.content.Intent
import android.provider.Settings
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.R
import app.hapi.companion.fcm.NotificationChannels
import app.hapi.data.push.PushPayload
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows
import org.robolectric.annotation.Config

/**
 * The Android halves of the Notifications section, against the OS as
 * Robolectric holds it: the permission standing (the runtime permission and
 * the app-level toggle), the Settings intents the entries open through the
 * badge entry's fallback chain, and the five channels as the system lists them.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h900dp", application = Application::class)
class PushNotificationPermissionTest {

    private val app: Application get() = ApplicationProvider.getApplicationContext()

    @Test
    fun `permission reads granted, not granted and denied as the OS has it`() {
        // API 33+: not granted until asked, and the app-level toggle is on.
        Shadows.shadowOf(app).denyPermissions(Manifest.permission.POST_NOTIFICATIONS)
        assertEquals(PushNotificationPermission.NOT_GRANTED, pushNotificationPermission(app))
        Shadows.shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        assertEquals(PushNotificationPermission.GRANTED, pushNotificationPermission(app))

        // With the permission granted, the app-level toggle off is the web's `denied`.
        Shadows.shadowOf(app.getSystemService(android.app.NotificationManager::class.java)).setNotificationsEnabled(false)
        assertEquals(PushNotificationPermission.DENIED, pushNotificationPermission(app))

        // The permission is asked first: ungranted reads as not granted until a request
        // from this screen is declined, whatever the toggle says alongside.
        Shadows.shadowOf(app).denyPermissions(Manifest.permission.POST_NOTIFICATIONS)
        assertEquals(PushNotificationPermission.NOT_GRANTED, pushNotificationPermission(app))
        assertEquals(
            PushNotificationNotice.DENIED,
            pushNotificationNotice(supported = true, permission = PushNotificationPermission.NOT_GRANTED, permissionRequested = true, failed = false),
        )
    }

    @Test
    fun `the app notification settings entry skips the badge channel and falls back to the app page`() {
        val intents = mutableListOf<Intent>()
        assertTrue(openAppNotificationSettings(app) { intents += it })
        assertEquals(Settings.ACTION_APP_NOTIFICATION_SETTINGS, intents.single().action)
        assertEquals(app.packageName, intents.single().getStringExtra(Settings.EXTRA_APP_PACKAGE))

        intents.clear()
        assertTrue(openAppNotificationSettings(app) {
            intents += it
            if (it.action == Settings.ACTION_APP_NOTIFICATION_SETTINGS) throw ActivityNotFoundException()
        })
        assertEquals(
            listOf(Settings.ACTION_APP_NOTIFICATION_SETTINGS, Settings.ACTION_APPLICATION_DETAILS_SETTINGS),
            intents.map { it.action },
        )
        assertEquals("package:${app.packageName}", intents.last().dataString)
        assertFalse(openAppNotificationSettings(app) { throw ActivityNotFoundException() })
    }

    @Test
    fun `a channel entry targets that channel first and reuses the same fallbacks`() {
        val intents = mutableListOf<Intent>()
        assertTrue(openChannelNotificationSettings(app, PushPayload.CHANNEL_READY) { intents += it })
        val channel = intents.single()
        assertEquals(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS, channel.action)
        assertEquals(app.packageName, channel.getStringExtra(Settings.EXTRA_APP_PACKAGE))
        assertEquals(PushPayload.CHANNEL_READY, channel.getStringExtra(Settings.EXTRA_CHANNEL_ID))

        // The badge entry keeps its own chain: its channel, then the app page, then the app itself.
        intents.clear()
        assertTrue(openBadgeNotificationSettings(app) { intents += it })
        assertEquals(NotificationChannels.APP_BADGE_CHANNEL, intents.single().getStringExtra(Settings.EXTRA_CHANNEL_ID))
    }

    @Test
    fun `the five push channels are listed with the system's standing for each`() {
        assertEquals(
            listOf(
                PushPayload.CHANNEL_PERMISSION_REQUESTS,
                PushPayload.CHANNEL_INPUT_REQUESTS,
                PushPayload.CHANNEL_MODEL_ERROR,
                PushPayload.CHANNEL_READY,
                PushPayload.CHANNEL_OTHER,
            ),
            pushChannelStates(app).map { it.id },
        )
        // Channels the app has not created yet are not evidence of a block.
        assertTrue(pushChannelStates(app).none { it.blocked })

        // A channel the user turned off in the system (importance none) is the blocked one.
        val manager = app.getSystemService(android.app.NotificationManager::class.java)
        manager.createNotificationChannel(
            android.app.NotificationChannel(PushPayload.CHANNEL_READY, "Agent ready", android.app.NotificationManager.IMPORTANCE_NONE),
        )
        val states = pushChannelStates(app)
        assertEquals(listOf(false, false, false, true, false), states.map { it.blocked })
        assertEquals(R.string.channel_ready, states[3].nameRes)
        assertEquals(R.string.channel_ready_desc, states[3].descriptionRes)
    }
}
