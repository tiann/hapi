package app.hapi.companion.ui.theme

import android.content.Context
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.unit.Density
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.R
import app.hapi.companion.feature.chat.blocks.TerminalText
import app.hapi.companion.feature.sessions.SessionRowUi
import app.hapi.companion.feature.sessions.SessionRows
import app.hapi.companion.feature.sessions.SessionSectionKind
import app.hapi.companion.feature.sessions.SessionSectionUi
import app.hapi.companion.feature.settings.AppFontScale
import app.hapi.companion.feature.settings.DisplaySettings
import app.hapi.companion.feature.settings.SettingsDisplayContent
import app.hapi.protocol.wire.SessionSummary
import kotlin.math.abs
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6c — one Display font scale for the whole app, applied once.
 *
 * The setting used to reach only the chat and markdown tiers
 * (`LocalHapiTypeStyles`), so a 130% reader got larger conversations over
 * unreadably small settings pages and lists; and the chat's own tokens
 * carried the factor while the density did not, which is the shape that would
 * have double-scaled it the moment the scale went app-wide.
 *
 * The factor now rides the composition's font scale ([HapiFontScale]), so
 * these pin what follows from it: a surface renders at an in-app 130%
 * *exactly* as it would at the platform's own 130% (same curve, same numbers —
 * on Android 14+ that curve is nonlinear, so "equal to the platform" is the
 * meaningful statement, not "1.3×"), the chat is no exception, and the
 * reading tokens stay at their base sizes.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class HapiFontScaleTest {

    @get:Rule val compose = createComposeRule()

    private val context: Context get() = ApplicationProvider.getApplicationContext()

    /** The in-app Display tier and the platform's own accessibility scale, side by side. */
    private data class Scale(val app: Float = 1f, val platform: Float = 1f)

    /**
     * The composition's [content] under [scale]: the platform font scale is
     * the ambient density's, the Display tier is [HapiFontScale]'s — and on a
     * real device both are always present (a reader at 200% who picks 130% in
     * the app reads at 260%).
     */
    private fun mount(scale: () -> Scale, content: @Composable () -> Unit) {
        compose.setContent {
            val current = scale()
            val density = LocalDensity.current
            CompositionLocalProvider(LocalDensity provides Density(density.density, current.platform)) {
                HapiFontScale(current.app) {
                    HapiTheme(darkTheme = false) {
                        Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
                            content()
                        }
                    }
                }
            }
        }
    }

    /**
     * The laid-out height of the text node reading [text], in px. Unmerged: a
     * clickable row merges its children and reports the row's own height,
     * which dp keeps constant at any font scale.
     */
    private fun heightOf(text: String): Int =
        compose.onNodeWithText(text, useUnmergedTree = true).fetchSemanticsNode().size.height

    /** The height of [text] under [scale], after the composition settled on it. */
    private fun heightAt(scale: Scale, set: (Scale) -> Unit, text: String): Int {
        compose.runOnIdle { set(scale) }
        compose.waitForIdle()
        return heightOf(text)
    }

    // ------------------------------------------------- the surfaces follow it --

    @Test
    fun `the settings page renders at the in-app scale, like the platform's own`() {
        val label = context.getString(R.string.settings_display_font_scale)
        var scale by mutableStateOf(Scale())
        mount({ scale }) {
            SettingsDisplayContent(
                settings = DisplaySettings(),
                onSetSessionPreviewLimit = {},
                onSetPinInProgressSessions = {},
                onSetSessionListStatusMode = {},
                onSetFontScale = {},
                onSetHeaderMetadata = {},
                onBack = {},
            )
        }

        val stock = heightAt(Scale(), { scale = it }, label)
        val self = heightAt(Scale(app = AppFontScale.XXL.factor), { scale = it }, label)
        val platform = heightAt(Scale(platform = AppFontScale.XXL.factor), { scale = it }, label)

        assertTrue(self > stock, "the settings page's type must grow with the setting: $stock px → $self px")
        assertEquals(platform, self, "in-app 130% must render exactly as the platform's 130%")
    }

    @Test
    fun `the session list renders at the in-app scale, like the platform's own`() {
        val title = "Fixture sweep"
        var scale by mutableStateOf(Scale())
        mount({ scale }) {
            Box(Modifier.fillMaxSize()) {
                SessionRows(
                    sections = listOf(SessionSectionUi(SessionSectionKind.RECENT, listOf(row(title)))),
                    onOpen = { _, _ -> },
                    onLongPress = { _, _ -> },
                    onToggleGroup = {},
                    nowMs = 1_700_000_000_000L,
                )
            }
        }

        val stock = heightAt(Scale(), { scale = it }, title)
        val self = heightAt(Scale(app = AppFontScale.XXL.factor), { scale = it }, title)
        val platform = heightAt(Scale(platform = AppFontScale.XXL.factor), { scale = it }, title)

        assertTrue(self > stock, "a session row's title must grow with the setting: $stock px → $self px")
        assertEquals(platform, self, "in-app 130% must render exactly as the platform's 130%")
    }

    @Test
    fun `the chat grows by the factor once, never twice`() {
        val line = "total 3 files"
        var scale by mutableStateOf(Scale())
        mount({ scale }) { TerminalText(line) }

        val stock = heightAt(Scale(), { scale = it }, line)
        val self = heightAt(Scale(app = AppFontScale.XXL.factor), { scale = it }, line)
        val platform = heightAt(Scale(platform = AppFontScale.XXL.factor), { scale = it }, line)
        val twice = heightAt(Scale(platform = AppFontScale.XXL.factor * AppFontScale.XXL.factor), { scale = it }, line)

        assertEquals(platform, self, "in-app 130% must render exactly as the platform's 130%")
        assertTrue(self < twice, "the reading tokens must not carry the factor as well: $self px vs $twice px")
        assertTrue(self > stock, "the chat still follows the setting: $stock px → $self px")
    }

    @Test
    fun `the 80 percent tier shrinks by its single factor too`() {
        val line = "total 3 files"
        var scale by mutableStateOf(Scale())
        mount({ scale }) { TerminalText(line) }

        val stock = heightAt(Scale(), { scale = it }, line)
        val self = heightAt(Scale(app = AppFontScale.XS.factor), { scale = it }, line)
        val platform = heightAt(Scale(platform = AppFontScale.XS.factor), { scale = it }, line)

        assertEquals(platform, self, "in-app 80% must render exactly as the platform's 80%")
        assertTrue(self < stock, "the chat must shrink at 80%: $stock px → $self px")
    }

    // ------------------------------------------------ the tokens stay at base --

    @Test
    fun `the reading tokens keep their base sizes so nothing is scaled twice`() {
        var reading: TextStyle? = null
        compose.setContent {
            HapiFontScale(AppFontScale.XXL.factor) {
                HapiTheme(darkTheme = false) {
                    reading = LocalHapiTypeStyles.current.body
                    Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
                        TerminalText("total 3 files")
                    }
                }
            }
        }
        compose.waitForIdle()
        assertTrue(
            abs(15f - (reading?.fontSize?.value ?: 0f)) < 1e-4f,
            "the body token stays 15sp (was ${reading?.fontSize}); the density carries the factor",
        )
        assertTrue(
            abs(28f - (reading?.lineHeight?.value ?: 0f)) < 1e-4f,
            "the body leading stays 28sp (was ${reading?.lineHeight})",
        )
    }

    @Test
    fun `the accessibility scale compounds with the in-app one`() {
        var inner: Density? = null
        compose.setContent {
            CompositionLocalProvider(LocalDensity provides Density(density = 2f, fontScale = 1.15f)) {
                HapiFontScale(AppFontScale.XL.factor) {
                    inner = LocalDensity.current
                    HapiTheme(darkTheme = false) {
                        Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
                            TerminalText("total 3 files")
                        }
                    }
                }
            }
        }
        compose.waitForIdle()
        val density = requireNotNull(inner)
        assertTrue(abs(2f - density.density) < 1e-6f, "dp density is the platform's (was ${density.density})")
        assertTrue(
            abs(1.15f * AppFontScale.XL.factor - density.fontScale) < 1e-5f,
            "the accessibility scale compounds: expected ${1.15f * AppFontScale.XL.factor}, was ${density.fontScale}",
        )
    }

    private fun row(title: String) = SessionRowUi(
        summary = SessionSummary(id = title, active = true),
        title = title,
        projectLabel = "github/hapi",
        worktreeLabel = null,
        flavor = "claude",
        unread = false,
    )
}
