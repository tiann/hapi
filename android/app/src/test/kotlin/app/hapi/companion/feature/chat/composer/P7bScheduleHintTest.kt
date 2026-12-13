package app.hapi.companion.feature.chat.composer

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.R
import kotlin.test.Test
import kotlin.test.assertTrue
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P7b E — the specific-time hint says what the hub does now.
 *
 * It used to promise the CLI would "catch up the next time it connects", which
 * is not what a scheduled send does: the hub starts the session at that hour,
 * and if the machine is offline the message waits until it is back. All four
 * shipped locales say that, and the sentence is the one the panel shows.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class P7bScheduleHintTest {

    private fun hint(): String =
        ApplicationProvider.getApplicationContext<Context>().getString(R.string.chat_schedule_specific_hint)

    private fun assertSays(vararg words: String) {
        val hint = hint()
        for (word in words) {
            assertTrue(hint.contains(word), "the hint says '$word': $hint")
        }
    }

    @Test
    @Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
    fun `english speaks of the hub starting the session and of an offline machine`() {
        assertSays("hub starts it", "machine is offline", "back online")
        // The promise the old wording made — the CLI catching up — is gone.
        assertTrue(!hint().contains("catch"), "the CLI catch-up wording is gone: ${hint()}")
    }

    @Test
    @Config(sdk = [35], qualifiers = "zh-rCN-w412dp-h915dp-xxhdpi")
    fun `chinese speaks of the hub pulling the session up and of waiting for the machine`() {
        assertSays("Hub 会自动把它拉起来", "机器离线", "上线后")
    }

    @Test
    @Config(sdk = [35], qualifiers = "ja-rJP-w412dp-h915dp-xxhdpi")
    fun `japanese speaks of the hub resuming and of an offline machine`() {
        assertSays("Hub が再開", "オフライン", "復帰後")
    }

    @Test
    @Config(sdk = [35], qualifiers = "ru-rRU-w412dp-h915dp-xxhdpi")
    fun `russian speaks of the hub resuming and of an offline machine`() {
        assertSays("Hub возобновит", "офлайн", "возвращения")
    }

}
