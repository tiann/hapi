package app.hapi.companion.fcm

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class PushNotificationsIntentTest {

    private val context: Context = ApplicationProvider.getApplicationContext()

    @Test
    fun `R3-11 buildOpenSessionIntent carries EXTRA_SESSION_ID and EXTRA_HUB_URL`() {
        val intent = PushNotifications.buildOpenSessionIntent(
            context = context,
            sessionId = "session-42",
            hubUrl = "https://hub-b.example",
        )
        assertEquals(PushNotifications.ACTION_OPEN_SESSION, intent.action)
        assertEquals("session-42", intent.getStringExtra(PushNotifications.EXTRA_SESSION_ID))
        assertEquals("https://hub-b.example", intent.getStringExtra(PushNotifications.EXTRA_HUB_URL))
    }

    @Test
    fun `R3-11 buildOpenSessionIntent omits EXTRA_HUB_URL when null or blank`() {
        val withoutHub = PushNotifications.buildOpenSessionIntent(
            context = context,
            sessionId = "session-42",
            hubUrl = "   ",
        )
        assertEquals("session-42", withoutHub.getStringExtra(PushNotifications.EXTRA_SESSION_ID))
        assertNull(withoutHub.getStringExtra(PushNotifications.EXTRA_HUB_URL))
    }
}
