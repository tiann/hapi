package app.hapi.companion.fcm

import android.app.Application
import android.app.NotificationManager
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.R
import app.hapi.companion.di.localizedForAppLanguage
import app.hapi.companion.feature.settings.AppLanguage
import app.hapi.data.push.PushPayload
import kotlin.test.Test
import kotlin.test.assertEquals
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * P6b: the five push channels are created once per process in whatever
 * language the process started in, so the system settings list would keep the
 * old language forever. `HapiApp` re-creates them on every [AppLanguage]
 * change; only the name and description move, because those are the only
 * fields the platform still lets an app rewrite (importance, sound and
 * vibration belong to the operator once the channel exists).
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "en-rUS", application = Application::class)
class NotificationChannelsLanguageTest {
    private val app = ApplicationProvider.getApplicationContext<Application>()
    private val manager = checkNotNull(app.getSystemService(NotificationManager::class.java))

    /** Every channel this app creates, with the two string resources that follow the app language. */
    private val channels = listOf(
        Triple(PushPayload.CHANNEL_PERMISSION_REQUESTS, R.string.channel_permission_requests, R.string.channel_permission_requests_desc),
        Triple(PushPayload.CHANNEL_INPUT_REQUESTS, R.string.channel_input_requests, R.string.channel_input_requests_desc),
        Triple(PushPayload.CHANNEL_MODEL_ERROR, R.string.channel_model_errors, R.string.channel_model_errors_desc),
        Triple(PushPayload.CHANNEL_READY, R.string.channel_ready, R.string.channel_ready_desc),
        Triple(PushPayload.CHANNEL_OTHER, R.string.channel_other, R.string.channel_other_desc),
    )

    private fun assertChannelsIn(language: AppLanguage) {
        val localized = app.localizedForAppLanguage(language)
        for ((id, name, description) in channels) {
            val channel = checkNotNull(manager.getNotificationChannel(id)) { "$id was never created" }
            assertEquals(localized.getString(name), channel.name.toString(), "$id name in $language")
            assertEquals(localized.getString(description), channel.description, "$id description in $language")
        }
    }

    @Test
    fun `a language change rewrites all five channel names and descriptions`() {
        NotificationChannels.ensureCreated(app, AppLanguage.ENGLISH)
        assertChannelsIn(AppLanguage.ENGLISH)

        NotificationChannels.ensureCreated(app, AppLanguage.JAPANESE)
        assertChannelsIn(AppLanguage.JAPANESE)

        NotificationChannels.ensureCreated(app, AppLanguage.SIMPLIFIED_CHINESE)
        assertChannelsIn(AppLanguage.SIMPLIFIED_CHINESE)

        NotificationChannels.ensureCreated(app, AppLanguage.RUSSIAN)
        assertChannelsIn(AppLanguage.RUSSIAN)

        // And back: the rewrite is idempotent, not a one-way migration.
        NotificationChannels.ensureCreated(app, AppLanguage.ENGLISH)
        assertChannelsIn(AppLanguage.ENGLISH)
    }

    @Test
    fun `the rewrite keeps the creation-time importance and creates nothing else`() {
        NotificationChannels.ensureCreated(app, AppLanguage.ENGLISH)
        val before = channels.map { id -> id.first to checkNotNull(manager.getNotificationChannel(id.first)).importance }

        NotificationChannels.ensureCreated(app, AppLanguage.JAPANESE)

        assertEquals(before, channels.map { id -> id.first to checkNotNull(manager.getNotificationChannel(id.first)).importance })
        // The three interrupts stay HIGH and the two quiet ones DEFAULT: re-creating a
        // channel never moves importance, and this rewrite must not try to.
        assertEquals(NotificationManager.IMPORTANCE_HIGH, manager.getNotificationChannel(PushPayload.CHANNEL_PERMISSION_REQUESTS)?.importance)
        assertEquals(NotificationManager.IMPORTANCE_HIGH, manager.getNotificationChannel(PushPayload.CHANNEL_INPUT_REQUESTS)?.importance)
        assertEquals(NotificationManager.IMPORTANCE_HIGH, manager.getNotificationChannel(PushPayload.CHANNEL_MODEL_ERROR)?.importance)
        assertEquals(NotificationManager.IMPORTANCE_DEFAULT, manager.getNotificationChannel(PushPayload.CHANNEL_READY)?.importance)
        assertEquals(NotificationManager.IMPORTANCE_DEFAULT, manager.getNotificationChannel(PushPayload.CHANNEL_OTHER)?.importance)
        // The launcher badge channel is not part of that set (its own silent contract).
        assertEquals(null, manager.getNotificationChannel(NotificationChannels.APP_BADGE_CHANNEL))
    }

    @Test
    fun `cold start without a stored choice creates the channels in the system language`() {
        NotificationChannels.ensureCreated(app)
        assertChannelsIn(AppLanguage.SYSTEM)
    }

    /** API < 33: appcompat retargets only Activity contexts, so the wrap is what makes this work. */
    @Test
    @Config(sdk = [32])
    fun `below API 33 the application context still follows the app language`() {
        NotificationChannels.ensureCreated(app, AppLanguage.ENGLISH)
        assertChannelsIn(AppLanguage.ENGLISH)

        NotificationChannels.ensureCreated(app, AppLanguage.JAPANESE)
        assertChannelsIn(AppLanguage.JAPANESE)
        assertEquals("エージェントの準備完了", manager.getNotificationChannel(PushPayload.CHANNEL_READY)?.name?.toString())
    }
}
