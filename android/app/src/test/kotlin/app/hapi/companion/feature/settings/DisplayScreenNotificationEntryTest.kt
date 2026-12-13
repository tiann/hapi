package app.hapi.companion.feature.settings

import android.app.Application
import android.content.ActivityNotFoundException
import android.content.Intent
import android.provider.Settings
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.isToggleable
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.R
import app.hapi.companion.fcm.BadgeNotificationStatus
import app.hapi.companion.fcm.NotificationChannels
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h900dp", application = Application::class)
class DisplayScreenNotificationEntryTest {
    @get:Rule val compose = createComposeRule()

    @Test
    fun `entry stays visible when enabled and OS block never changes the local switch`() {
        val app = ApplicationProvider.getApplicationContext<Application>()
        val enabled = mutableStateOf(false)
        val status = mutableStateOf(BadgeNotificationStatus.AVAILABLE)
        var toggles = 0
        var opens = 0
        compose.setContent {
            HapiTheme(darkTheme = false) {
                SettingsDisplayContent(
                    settings = DisplaySettings(appBadgeEnabled = enabled.value),
                    onSetSessionPreviewLimit = {},
                    onSetPinInProgressSessions = {},
                    onSetSessionListStatusMode = {},
                    onSetFontScale = {},
                    onSetHeaderMetadata = {},
                    onBack = {},
                    onSetAppBadgeEnabled = { toggles++; enabled.value = it },
                    badgeNotificationStatus = status.value,
                    onOpenBadgeNotificationSettings = { opens++; false },
                )
            }
        }
        val entry = compose.onNodeWithTag("settings-app-badge-notification-entry")
        val toggle = compose.onNode(hasAnyAncestor(hasTestTag("settings-app-badge")) and isToggleable(), useUnmergedTree = true)
        entry.assertDoesNotExist()
        toggle.performScrollTo().performClick()
        entry.performScrollTo().assertIsDisplayed()
        val blockedLabel = app.getString(R.string.settings_notification_entry_channel_blocked)
        compose.onNodeWithText(blockedLabel).assertDoesNotExist()
        compose.runOnIdle { status.value = BadgeNotificationStatus.CHANNEL_BLOCKED }
        entry.performScrollTo().assertIsDisplayed()
        compose.onNodeWithText(blockedLabel).assertIsDisplayed()
        toggle.assertIsOn()
        entry.performClick()
        compose.onNodeWithTag("settings-app-badge-notification-manual-path").performScrollTo().assertIsDisplayed()
        compose.runOnIdle {
            assertEquals(1, opens)
            assertEquals(1, toggles)
            status.value = BadgeNotificationStatus.AVAILABLE
        }
        compose.onNodeWithText(blockedLabel).assertDoesNotExist()
        entry.assertExists()
        toggle.performScrollTo().performClick()
        entry.assertDoesNotExist()
    }

    @Test
    fun `Settings intents target the badge channel before app and package fallbacks`() {
        val app = ApplicationProvider.getApplicationContext<Application>()
        val intents = mutableListOf<Intent>()
        assertTrue(openBadgeNotificationSettings(app) { intents += it })
        val channel = intents.single()
        assertEquals(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS, channel.action)
        assertEquals(app.packageName, channel.getStringExtra(Settings.EXTRA_APP_PACKAGE))
        assertEquals(NotificationChannels.APP_BADGE_CHANNEL, channel.getStringExtra(Settings.EXTRA_CHANNEL_ID))

        intents.clear()
        assertTrue(openBadgeNotificationSettings(app) {
            intents += it
            when (it.action) {
                Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS -> throw ActivityNotFoundException()
                Settings.ACTION_APP_NOTIFICATION_SETTINGS -> throw SecurityException()
                else -> Unit
            }
        })
        assertEquals(listOf(
            Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS,
            Settings.ACTION_APP_NOTIFICATION_SETTINGS,
            Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
        ), intents.map { it.action })
        assertEquals(app.packageName, intents[1].getStringExtra(Settings.EXTRA_APP_PACKAGE))
        assertEquals("package:${app.packageName}", intents.last().dataString)
        assertFalse(openBadgeNotificationSettings(app) { throw ActivityNotFoundException() })
    }
}
