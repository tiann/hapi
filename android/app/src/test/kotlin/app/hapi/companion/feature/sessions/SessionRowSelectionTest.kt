package app.hapi.companion.feature.sessions

import android.view.View
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import app.hapi.companion.specimens.pixelsOf
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.companion.ui.theme.HapiTokensLight
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.protocol.wire.SessionSummary
import kotlin.math.abs
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The list's current row (web `SessionList.tsx`'s `selected` →
 * `aria-current="page"`, painted by `index.css`'s
 * `.session-list-row:has(> .session-list-item[aria-current="page"])`): the
 * open session wears a 16% wash of the foreground over the canvas, its hint
 * text is lifted to 75% of it, and assistive technology is told which row is
 * the open one. Two widths — a phone, and the two-pane layout's list column —
 * because the wash is the row's own, not a decoration of any one layout.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "zh-rCN-w412dp-h915dp-xxhdpi")
class SessionRowSelectionTest {
    @get:Rule val compose = createComposeRule()

    private lateinit var view: View

    private fun row(id: String, title: String) = SessionRowUi(
        summary = SessionSummary(id = id, active = true),
        title = title,
        projectLabel = "repo/app",
        worktreeLabel = null,
        flavor = "claude",
        unread = false,
    )

    /** The list with [selectedSessionId]'s row current, above the directories. */
    private fun mount(selectedSessionId: String?) {
        compose.setContent {
            view = LocalView.current
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface(Modifier.fillMaxSize(), color = MaterialTheme.hapiTokens.bg) {
                    SessionRows(
                        sections = listOf(
                            SessionSectionUi(
                                SessionSectionKind.PINNED,
                                listOf(row("open", "The open one"), row("other", "Another one")),
                            ),
                        ),
                        previewLimit = 8,
                        selectedSessionId = selectedSessionId,
                        nowMs = 0L,
                        onOpen = { _, _ -> },
                        onLongPress = { _, _ -> },
                        onToggleGroup = {},
                    )
                }
            }
        }
        compose.waitForIdle()
    }

    /** A pixel of the row's own padding — inside its wash, clear of the glyph and the text. */
    private fun rowFill(tag: String): Color {
        val pixels = compose.pixelsOf(view, tag)
        return Color(pixels.getPixel(2, pixels.height / 2))
    }

    private fun assertCurrentRowPainted() {
        val plain = rowFill("session-row-other")
        val open = rowFill("session-row-open")
        assertTrue(
            open.luminance() < plain.luminance(),
            "the open row is washed 16% toward the foreground: ${open.luminance()} vs ${plain.luminance()}",
        )
    }

    private fun assertCurrentRowSelected() {
        compose.onNodeWithTag("session-row-open")
            .assert(SemanticsMatcher.keyIsDefined(SemanticsProperties.Selected))
            .assert(SemanticsMatcher.expectValue(SemanticsProperties.Selected, true))
        // Every other row carries no `selected` at all — the web's `aria-current` is
        // present or absent, never "false".
        compose.onNodeWithTag("session-row-other")
            .assert(SemanticsMatcher.keyNotDefined(SemanticsProperties.Selected))
    }

    @Test
    fun `the open row is washed and marked selected on a phone`() {
        mount("open")
        assertCurrentRowSelected()
        assertCurrentRowPainted()
    }

    @Test
    @Config(qualifiers = "zh-rCN-w840dp-h915dp-xxhdpi")
    fun `the open row is washed and marked selected in the two-pane list`() {
        mount("open")
        assertCurrentRowSelected()
        assertCurrentRowPainted()
    }

    /** With no session open, no row claims the wash or the mark. */
    @Test
    fun `no open session leaves every row plain`() {
        mount(null)
        compose.onNodeWithTag("session-row-open")
            .assert(SemanticsMatcher.keyNotDefined(SemanticsProperties.Selected))
        compose.onNodeWithTag("session-row-other")
            .assert(SemanticsMatcher.keyNotDefined(SemanticsProperties.Selected))
        val tokens = HapiTokensLight
        assertEquals(tokens.bg, rowFill("session-row-open"), "an unselected row is the canvas")
    }

    /**
     * The hint the current row hands its children: `color-mix(in srgb,
     * var(--app-fg) 75%, var(--app-bg))` — three quarters of the foreground,
     * so the quiet text reads as bright as its neighbours' titles.
     */
    @Test
    fun `the current row's hint is three quarters of the foreground`() {
        val tokens = HapiTokensLight
        val hint = sessionRowSelectedHint(tokens)
        val expected = Color(
            red = tokens.bg.red * 0.25f + tokens.fg.red * 0.75f,
            green = tokens.bg.green * 0.25f + tokens.fg.green * 0.75f,
            blue = tokens.bg.blue * 0.25f + tokens.fg.blue * 0.75f,
            alpha = 1f,
        )
        assertTrue(abs(hint.red - expected.red) < 0.01f, "red: ${hint.red} vs ${expected.red}")
        assertTrue(abs(hint.green - expected.green) < 0.01f, "green: ${hint.green} vs ${expected.green}")
        assertTrue(abs(hint.blue - expected.blue) < 0.01f, "blue: ${hint.blue} vs ${expected.blue}")
        assertTrue(
            hint.luminance() < tokens.hint.luminance(),
            "on the light canvas the raised hint is the darker one: ${hint.luminance()} vs ${tokens.hint.luminance()}",
        )
    }

    /** …and its fill is the 16% wash the stylesheet names. */
    @Test
    fun `the current row's fill is a sixteenth of the way from the canvas to the text`() {
        val tokens = HapiTokensLight
        val fill = sessionRowSelectedBackground(tokens).compositeOverLight(tokens.bg)
        val expected = Color(
            red = tokens.bg.red * 0.84f + tokens.fg.red * 0.16f,
            green = tokens.bg.green * 0.84f + tokens.fg.green * 0.16f,
            blue = tokens.bg.blue * 0.84f + tokens.fg.blue * 0.16f,
            alpha = 1f,
        )
        assertTrue(abs(fill.red - expected.red) < 0.01f, "red: ${fill.red} vs ${expected.red}")
        assertTrue(abs(fill.green - expected.green) < 0.01f, "green: ${fill.green} vs ${expected.green}")
        assertTrue(abs(fill.blue - expected.blue) < 0.01f, "blue: ${fill.blue} vs ${expected.blue}")
    }
}

/** `color-mix`'s own compositing, said out loud: the wash over the canvas it sits on. */
private fun Color.compositeOverLight(background: Color): Color = Color(
    red = red * alpha + background.red * (1f - alpha),
    green = green * alpha + background.green * (1f - alpha),
    blue = blue * alpha + background.blue * (1f - alpha),
    alpha = 1f,
)
