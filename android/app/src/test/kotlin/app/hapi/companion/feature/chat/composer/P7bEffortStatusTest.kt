package app.hapi.companion.feature.chat.composer

import androidx.compose.material3.Surface
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.Test
import kotlin.test.assertEquals
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P7b C — the reasoning-effort label is a word in the reader's language.
 *
 * The wire's token is lowercase English (`default`, `high`, `xhigh`), and the
 * status line used to print it as it came: a Chinese screen said `high`. The
 * four locales the app ships have a word for every level the catalogs hand
 * out; an unknown level — a provider's own token — keeps its own name, because
 * that is the only one it has.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class P7bEffortStatusTest {

    @get:Rule
    val compose = createComposeRule()

    /** Every level the app can be handed, read through the composer's own helper. */
    private val levels = listOf("default", "low", "medium", "high", "xhigh", "max", "minimal", "off")

    private fun wordsFor(vararg levels: String): List<String> {
        var words: List<String> = emptyList()
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                words = levels.map { effortStatusText(it) }
            }
        }
        compose.waitForIdle()
        return words
    }

    @Test
    @Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
    fun `english says the level as a word, not as the wire token`() {
        assertEquals(
            listOf("Default", "Low", "Medium", "High", "XHigh", "Max", "Minimal", "Off"),
            wordsFor(*levels.toTypedArray()),
        )
    }

    @Test
    @Config(sdk = [35], qualifiers = "zh-rCN-w412dp-h915dp-xxhdpi")
    fun `chinese says the level in chinese`() {
        assertEquals(
            listOf("默认", "低", "中", "高", "极高", "最大", "极低", "关闭"),
            wordsFor(*levels.toTypedArray()),
        )
    }

    @Test
    @Config(sdk = [35], qualifiers = "ja-rJP-w412dp-h915dp-xxhdpi")
    fun `japanese says the level in japanese`() {
        assertEquals(
            listOf("デフォルト", "低", "中", "高", "超高", "最大", "最小", "オフ"),
            wordsFor(*levels.toTypedArray()),
        )
    }

    @Test
    @Config(sdk = [35], qualifiers = "ru-rRU-w412dp-h915dp-xxhdpi")
    fun `russian says the level in russian`() {
        assertEquals(
            listOf("По умолчанию", "Низкий", "Средний", "Высокий", "Очень высокий", "Максимум", "Минимальный", "Выкл."),
            wordsFor(*levels.toTypedArray()),
        )
    }

    @Test
    @Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
    fun `a level nobody named keeps its own token`() {
        assertEquals(listOf("Quirky_level", "Turbo"), wordsFor("QUIRKY_LEVEL", " turbo "))
    }

    @Test
    @Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
    fun `the wire's default and auto are the same word`() {
        assertEquals(listOf("Default", "Default"), wordsFor("", "auto"))
    }

    @Test
    @Config(sdk = [35], qualifiers = "zh-rCN-w412dp-h915dp-xxhdpi")
    fun `the line prints the localized word, not the label it was handed`() {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface {
                    ComposerStatusBar(
                        connected = true,
                        status = ComposerStatus(effortLabel = "high"),
                    )
                }
            }
        }
        compose.waitForIdle()

        compose.onNodeWithText("高", useUnmergedTree = true).assertIsDisplayed()
    }

}
