package app.hapi.companion.feature.settings

import android.app.Application
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.assertIsNotEnabled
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
import app.hapi.companion.Routes
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.wire.HubHealthResponse
import kotlin.test.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * General → Notifications (web `PushNotificationsControl`): the switch's
 * four-state line, what it allows in each, the system-settings entry and its
 * manual path, the five-channel dialog, and the Voice row that replaced the
 * page's own dictation editor.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h900dp", application = Application::class)
class GeneralNotificationsSectionTest {
    @get:Rule val compose = createComposeRule()

    private val app: Application get() = ApplicationProvider.getApplicationContext()

    private fun mount(
        notifications: MutableState<PushNotificationsUiState>,
        onSet: (Boolean) -> Unit = {},
        onOpenSettings: () -> Boolean = { true },
        onOpenChannel: (String) -> Boolean = { true },
        onOpenVoice: () -> Unit = {},
    ) {
        compose.setContent {
            HapiTheme(darkTheme = false) {
                SettingsGeneralContent(
                    theme = ThemeSettings(mode = ThemeMode.LIGHT, dynamicColor = false),
                    language = AppLanguage.ENGLISH,
                    hubUrl = "https://hub.example",
                    hubInfo = HubInfoState.Loaded(HubHealthResponse(status = "ok", protocolVersion = 1)),
                    isOwner = false,
                    hubSettings = null,
                    hubSettingsSaveError = null,
                    onUpdateHubSettings = {},
                    notifications = notifications.value,
                    onSetPushNotifications = onSet,
                    onOpenNotificationSettings = onOpenSettings,
                    onOpenChannelSettings = onOpenChannel,
                    onOpenVoice = onOpenVoice,
                    onSetThemeMode = {},
                    onSetDynamicColor = {},
                    onSetPreset = {},
                    onSetLanguage = {},
                    onRetryHubInfo = {},
                    onBack = {},
                )
            }
        }
    }

    private fun switch() = compose.onNode(hasAnyAncestor(hasTestTag("settings-push-notifications")) and isToggleable(), useUnmergedTree = true)

    @Test
    fun `the line under the switch is unsupported, denied, failed or the description`() {
        val state = mutableStateOf(PushNotificationsUiState(supported = false))
        mount(state)
        val toggle = switch().performScrollTo()
        compose.onNodeWithText(app.getString(R.string.settings_notifications_push)).assertIsDisplayed()
        compose.onNodeWithText(app.getString(R.string.settings_notifications_unsupported)).assertIsDisplayed()
        toggle.assertIsNotEnabled().assertIsOff()
        compose.onNodeWithTag("settings-notification-settings-entry").assertDoesNotExist()
        compose.onNodeWithTag("settings-notification-channels-entry").assertDoesNotExist()

        compose.runOnIdle { state.value = PushNotificationsUiState(supported = true, permission = PushNotificationPermission.DENIED, registered = true) }
        compose.onNodeWithText(app.getString(R.string.settings_notifications_denied)).assertIsDisplayed()
        toggle.assertIsNotEnabled().assertIsOff()
        compose.onNodeWithTag("settings-notification-settings-entry").performScrollTo().assertIsDisplayed()
        compose.onNodeWithTag("settings-notification-channels-entry").performScrollTo().assertIsDisplayed()

        compose.runOnIdle { state.value = PushNotificationsUiState(supported = true, failed = true) }
        compose.onNodeWithText(app.getString(R.string.settings_notifications_failed)).assertIsDisplayed()
        toggle.assertIsEnabled().assertIsOn()
        compose.onNodeWithTag("settings-notification-settings-entry").assertDoesNotExist()

        compose.runOnIdle { state.value = PushNotificationsUiState(supported = true) }
        compose.onNodeWithText(app.getString(R.string.settings_notifications_description)).assertIsDisplayed()
        compose.onNodeWithText(app.getString(R.string.settings_notifications_failed)).assertDoesNotExist()
        toggle.assertIsEnabled().assertIsOn()

        // Not granted yet: the switch stays usable so the OS can be asked; the settings entry is there too.
        compose.runOnIdle {
            state.value = PushNotificationsUiState(supported = true, permission = PushNotificationPermission.NOT_GRANTED, registered = true)
        }
        compose.onNodeWithText(app.getString(R.string.settings_notifications_description)).assertIsDisplayed()
        toggle.assertIsEnabled().assertIsOff()
        compose.onNodeWithTag("settings-notification-settings-entry").performScrollTo().assertIsDisplayed()
    }

    @Test
    fun `the switch hands the move to the page and the settings entry shows the manual path only when nothing opens`() {
        val moves = mutableListOf<Boolean>()
        var opens = 0
        // Not granted yet: the switch still works (it would ask the OS) and the settings entry is offered alongside.
        val state = mutableStateOf(PushNotificationsUiState(supported = true, permission = PushNotificationPermission.NOT_GRANTED, registered = false))
        mount(state, onSet = { moves += it }, onOpenSettings = { opens++; opens != 2 })
        switch().performScrollTo().performClick()
        compose.runOnIdle { assertEquals(listOf(true), moves) }

        val entry = compose.onNodeWithTag("settings-notification-settings-entry").performScrollTo()
        compose.onNodeWithTag("settings-notification-settings-manual-path").assertDoesNotExist()
        entry.performClick()
        compose.onNodeWithTag("settings-notification-settings-manual-path").assertDoesNotExist()
        entry.performClick()
        compose.onNodeWithText(app.getString(R.string.settings_notifications_manual_path)).performScrollTo().assertIsDisplayed()
    }

    @Test
    fun `the channels entry opens the five channels and a row targets its own system page`() {
        val opened = mutableListOf<String>()
        var appOpens = 0
        mount(
            notifications = mutableStateOf(
                PushNotificationsUiState(
                    supported = true,
                    channels = pushChannelStates(app),
                ),
            ),
            onOpenChannel = { opened += it; true },
            onOpenSettings = { appOpens++; true },
        )
        compose.onNodeWithTag("settings-notification-channels-entry").performScrollTo().performClick()
        compose.onNodeWithText(app.getString(R.string.channel_permission_requests)).assertIsDisplayed()
        compose.onNodeWithText(app.getString(R.string.channel_input_requests)).assertIsDisplayed()
        compose.onNodeWithText(app.getString(R.string.channel_model_errors)).performScrollTo().assertIsDisplayed()
        compose.onNodeWithText(app.getString(R.string.channel_ready)).performScrollTo().assertIsDisplayed()
        compose.onNodeWithText(app.getString(R.string.channel_other)).performScrollTo().assertIsDisplayed()

        compose.onNodeWithTag("settings-notification-channel-ready").performScrollTo().performClick()
        compose.onNodeWithText(app.getString(R.string.channel_other)).assertDoesNotExist()
        compose.runOnIdle { assertEquals(listOf("ready"), opened) }

        compose.onNodeWithTag("settings-notification-channels-entry").performScrollTo().performClick()
        compose.onNodeWithText(app.getString(R.string.settings_notifications_open_settings)).performClick()
        compose.runOnIdle { assertEquals(1, appOpens) }
    }

    @Test
    fun `a blocked channel counts on the channels entry and is marked in the dialog`() {
        val channels = pushChannelStates(app).map { if (it.id == "ready") it.copy(blocked = true) else it }
        mount(notifications = mutableStateOf(PushNotificationsUiState(supported = true, channels = channels)))
        compose.onNodeWithTag("settings-notification-channels-entry").performScrollTo()
        compose.onNodeWithText(app.getString(R.string.settings_notifications_channels_blocked, 1)).assertIsDisplayed()
        compose.onNodeWithTag("settings-notification-channels-entry").performClick()
        compose.onNodeWithTag("settings-notification-channel-ready").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText(app.getString(R.string.settings_notifications_channel_blocked)).assertIsDisplayed()
    }

    @Test
    fun `voice is one row to the Voice page and the dictation editor is gone`() {
        var opened = 0
        mount(notifications = mutableStateOf(PushNotificationsUiState()), onOpenVoice = { opened++ })
        compose.onNodeWithTag("settings-voice-link").performScrollTo().performClick()
        compose.runOnIdle { assertEquals(1, opened) }
        compose.onNodeWithText(app.getString(R.string.settings_voice_summary)).assertIsDisplayed()
        compose.onNodeWithText(app.getString(R.string.settings_section_dictation)).assertDoesNotExist()
        compose.onNodeWithText(app.getString(R.string.settings_dictation_provider)).assertDoesNotExist()
    }
}

/** The hub index's live summaries (web `SettingsNav` `summaries`): what each category says it is set to. */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h900dp", application = Application::class)
class SettingsHubSummariesTest {
    @get:Rule val compose = createComposeRule()

    private val app: Application get() = ApplicationProvider.getApplicationContext()

    @Test
    fun `the phone index shows the live summary where there is one and the description elsewhere`() {
        val entries = SettingsHubCatalog.visibleEntries(SettingsHubState(isOwner = true))
        compose.setContent {
            HapiTheme(darkTheme = false) {
                SettingsHubContent(
                    entries = entries,
                    onOpenCategory = {},
                    onBack = {},
                    summaries = SettingsHubSummaries(
                        language = "简体中文",
                        appearance = "Dark",
                        fontScalePercent = 130,
                        enterBehavior = "Send message",
                        versionName = "1.2.3",
                    ),
                )
            }
        }
        compose.onNodeWithTag("settings-category:${Routes.SETTINGS_GENERAL}").performScrollTo()
        compose.onNodeWithText("简体中文").assertIsDisplayed()
        compose.onNodeWithText("Dark · 130%").assertIsDisplayed()
        compose.onNodeWithText("Send message").assertIsDisplayed()
        compose.onNodeWithText("v1.2.3").performScrollTo().assertIsDisplayed()
        // The owner-only rows follow the web order: machines, models, storage, usage.
        compose.onNodeWithTag("settings-category:${Routes.SETTINGS_USAGE}").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText(app.getString(R.string.settings_machines_summary)).assertIsDisplayed()
        compose.onNodeWithText(app.getString(R.string.settings_category_general_summary)).assertDoesNotExist()
    }
}
