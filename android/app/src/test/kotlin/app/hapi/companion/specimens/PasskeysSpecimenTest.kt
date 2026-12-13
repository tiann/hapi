package app.hapi.companion.specimens

import android.view.View
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpRect
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.feature.settings.PasskeysBusy
import app.hapi.companion.feature.settings.PasskeysCard
import app.hapi.companion.feature.settings.PasskeysUiState
import app.hapi.companion.feature.settings.SettingsPage
import app.hapi.companion.ui.theme.HapiPalette
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.companion.ui.theme.HapiTokensLight
import app.hapi.protocol.wire.PasskeySummary
import com.github.takahirom.roborazzi.captureRoboImage
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import kotlin.math.abs
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * The passkeys PasskeysPage as Android draws it next to the web client's own passkey
 * rows (`_style-parity/web-ref-usage/en-light/settings-general-bottom.png`,
 * its Passkeys section, shot with the same passkeys). Also the web's
 * measurements, asserted. Fake data, no hub; see `Specimen.kt`.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class PasskeysSpecimenTest {
    @get:Rule val compose = createComposeRule()

    /** The view the composition lives in; read by [show]. */
    private lateinit var view: View

    @Test fun pageLight() = capture("passkeys", SpecimenTheme.Light)
    @Test fun pageDark() = capture("passkeys", SpecimenTheme.Dark)

    /**
     * The web's rows, measured (light, English, these passkeys) from the top
     * of the first name: the name is 14/20 medium and its line 12/16 in the
     * hint color 20px below; "Remove" is 32px tall, 2px into the row, ending
     * at 389; a hairline, then the next row 53px down — one a token rotation
     * has invalidated says so in red 16px under its line — and "Add passkey"
     * is 36px tall, 12px under the list.
     */
    @Test
    fun theRowsAreTheWebRows() {
        show { PasskeysPage() }
        val y = box("Pixel 9").top.value
        assertBox("Pixel 9", left = 25.dp, top = 523.dp, height = 20.dp, y = y)
        assertBox("last used 3d ago", left = 25.dp, top = 543.dp, height = 16.dp, y = y, substring = true)
        box("Remove", occurrence = 0).let {
            assertClose(Dp(y + 2f), it.top, "the first Remove: 2px into the row")
            assertClose(32.dp, it.height(), "Remove is 32px tall")
            assertClose(389.dp, it.right, "Remove ends 12px inside the card")
        }

        // A passkey with no name is "Passkey", as on the web.
        assertBox("Passkey", left = 25.dp, top = 576.dp, height = 20.dp, y = y)
        assertBox("auth.hapi.run", left = 25.dp, top = 596.dp, height = 16.dp, y = y, occurrence = 1, substring = true)
        assertBox(
            "Inactive: the access token was rotated after this passkey was added.",
            left = 25.dp, top = 612.dp, height = 32.dp, y = y,
        )
        box("Remove", occurrence = 1).let {
            assertClose(Dp(y + 71f), it.top, "the second Remove: the middle of a taller row")
        }
        assertBox("Add passkey", left = 25.dp, top = 664.dp, height = 36.dp, y = y)

        // The invalidated passkey's line is the web's red (`text-red-500`).
        assertPaintsColor("passkey-revoked", HapiPalette.red500)
    }

    /** While a removal is in flight its own button waits, as on the web — only that one; "Add passkey" waits only for an add. */
    @Test
    fun busyDisablesTheButtons() {
        show { PasskeysPage(busy = PasskeysBusy.Deleting("pk-1")) }
        compose.onAllNodesWithText("Remove")[0].assertIsNotEnabled()
        compose.onAllNodesWithText("Remove")[1].assertIsEnabled()
        compose.onNodeWithText("Add passkey").assertIsEnabled()
    }

    @Test
    fun anAddInFlightWaitsForItself() {
        show { PasskeysPage(busy = PasskeysBusy.Adding) }
        compose.onNodeWithText("Add passkey").assertIsNotEnabled()
        compose.onAllNodesWithText("Remove")[0].assertIsEnabled()
    }

    /** "Remove" hands the passkey to the PasskeysPage, which asks first; so does "Add passkey" with the system sheet. */
    @Test
    fun theButtonsHandOverToThePage() {
        var removed: String? = null
        var added = 0
        show { PasskeysPage(onRemove = { removed = it }, onAdd = { added++ }) }
        compose.onAllNodesWithText("Remove")[1].performClick()
        compose.onNodeWithText("Add passkey").performClick()
        assertEquals("pk-2", removed)
        assertEquals(1, added)
    }

    /** No passkey yet: the web lists nothing — the button is the card. */
    @Test
    fun noPasskeyIsJustTheButton() {
        show { PasskeysPage(state = PasskeysUiState.Data(emptyList())) }
        compose.onAllNodesWithText("Remove").assertCountEquals(0)
        val button = box("Add passkey")
        assertClose(25.dp, button.left, "button left")
        assertClose(36.dp, button.height(), "button height")
    }

    /** The list could not be read: the web's red line, the hub's words, and a way to try again. */
    @Test
    fun aListThatCouldNotBeReadSaysSo() {
        var retried = 0
        show { PasskeysPage(state = PasskeysUiState.Error("hub said no"), onRetry = { retried++ }) }
        compose.onNodeWithText("Could not load this dashboard.").assertExists()
        compose.onNodeWithText("hub said no").assertExists()
        compose.onNodeWithText("Retry").performClick()
        assertEquals(1, retried)
    }

    /** The PasskeysPage as `PasskeysScreen` lays it out. */
    @Composable
    private fun PasskeysPage(
        state: PasskeysUiState = PasskeysUiState.Data(PASSKEYS),
        busy: PasskeysBusy? = null,
        onAdd: () -> Unit = {},
        onRemove: (String) -> Unit = {},
        onRetry: () -> Unit = {},
    ) {
        SettingsPage(
            title = "Passkeys",
            onBack = {},
            description = stringResource(R.string.settings_passkeys_description),
        ) {
            PasskeysCard(state = state, busy = busy, onAdd = onAdd, onRemove = onRemove, onRetry = onRetry, nowMs = NOW)
        }
    }

    private fun capture(name: String, theme: SpecimenTheme) {
        show(theme) { PasskeysPage() }
        compose.onRoot().captureRoboImage("build/outputs/roborazzi/specimens/$name-${theme.name.lowercase()}.png")
    }

    private fun show(theme: SpecimenTheme = SpecimenTheme.Light, content: @Composable () -> Unit) {
        compose.setContent {
            view = LocalView.current
            HapiTheme(darkTheme = theme.dark, dynamicColor = false, oled = theme.oled) {
                Box(Modifier.size(412.dp, 915.dp)) { content() }
            }
        }
        compose.waitForIdle()
    }

    private fun assertBox(
        text: String,
        left: Dp? = null,
        top: Dp? = null,
        height: Dp? = null,
        occurrence: Int = 0,
        y: Float? = null,
        substring: Boolean = false,
    ) {
        // [top] is a coordinate of the web's shot, where the first name is at 523; here the card sits elsewhere.
        val origin = if (y == null) 0f else y - 523f
        box(text, occurrence, substring).let {
            if (left != null) assertClose(left, it.left, "$text left")
            if (top != null) assertClose(Dp(top.value + origin), it.top, "$text top")
            if (height != null) assertClose(height, it.height(), "$text height")
        }
    }

    /** Web measurements are half-pixel values and layout rounds, so: within a pixel. */
    private fun assertClose(expected: Dp, actual: Dp, message: String? = null) {
        assertTrue(abs(expected.value - actual.value) <= 0.8f, "$message: expected $expected, was $actual")
    }

    private fun DpRect.height(): Dp = bottom - top

    /** Where the [occurrence]-th node showing [text] sits, in dp. */
    private fun box(text: String, occurrence: Int = 0, substring: Boolean = false): DpRect {
        val nodes = if (substring) compose.onAllNodesWithText(text, substring = true) else compose.onAllNodesWithText(text)
        return nodes.fetchSemanticsNodes()[occurrence].rect()
    }

    private fun androidx.compose.ui.semantics.SemanticsNode.rect(): DpRect {
        val px = compose.density.density
        fun dp(v: Float) = Dp(v / px)
        val origin = positionInRoot
        return DpRect(dp(origin.x), dp(origin.y), dp(origin.x + size.width), dp(origin.y + size.height))
    }

    /**
     * That the text in the node with [tag] is painted in [color] (a text's
     * color is not in its semantics): nearly every pixel of it that is not
     * the card's is [color] over the card, at some strength.
     */
    private fun assertPaintsColor(tag: String, color: Color) {
        val bitmap = compose.pixelsOf(view, tag)
        val pixels = IntArray(bitmap.width * bitmap.height).also {
            bitmap.getPixels(it, 0, bitmap.width, 0, 0, bitmap.width, bitmap.height)
        }
        val background = HapiTokensLight.bg.toArgb()
        var painted = 0
        var inColor = 0
        for (pixel in pixels) {
            if (pixel == background) continue
            painted++
            if (isColorOverCard(pixel, color.toArgb())) inColor++
        }
        assertTrue(painted > 50 && inColor * 100 >= painted * 90, "expected $tag in $color: $inColor of $painted painted pixels")
    }

    /** Whether [pixel] is [color] at some alpha over a white card. */
    private fun isColorOverCard(pixel: Int, color: Int): Boolean {
        fun channel(value: Int, shift: Int) = (value shr shift) and 0xFF
        val shifts = listOf(16, 8, 0)
        // The strength is read off the channel where the color is farthest from the card.
        val strongest = shifts.maxByOrNull { 255 - channel(color, it) }!!
        val alpha = (255 - channel(pixel, strongest)) / (255 - channel(color, strongest)).toFloat()
        return shifts.all { shift ->
            val expected = channel(color, shift) * alpha + 255 * (1 - alpha)
            kotlin.math.abs(channel(pixel, shift) - expected) <= 28
        }
    }
}

/** The web reference's passkeys, read at a fixed clock so that "3d ago" stays "3d ago". */
internal val NOW: Long = 1_796_100_000_000L
internal val PASSKEYS: List<PasskeySummary> = listOf(
    PasskeySummary(id = "pk-1", name = "Pixel 9", rpId = "auth.hapi.run", createdAt = 1_794_000_000_000, lastUsedAt = NOW - 3 * 86_400_000, valid = true),
    PasskeySummary(id = "pk-2", name = null, rpId = "auth.hapi.run", createdAt = 1_789_000_000_000, lastUsedAt = null, valid = false),
)
