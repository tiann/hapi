package app.hapi.companion.feature.pairing

import android.app.Application
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performTextInput
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.pairing.BindLink
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6l: a pairing link pasted into either manual-entry field fills **both**
 * (`docs/guide/native-apps.md:52-53` — "paste a pairing link into either field
 * to fill both values before tapping Pair"). Only a link is a link: a hub URL,
 * a bare token or junk leaves the other field alone, and the code itself is
 * never logged — it is a credential, and the two fields are the only place it
 * goes.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h900dp", application = Application::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ManualEntryPasteTest {

    @get:Rule val compose = createComposeRule()

    private val prefilled = mutableListOf<BindLink>()

    private fun show(prefill: BindPrefill? = null) {
        prefilled.clear()
        compose.setContent {
            HapiTheme(darkTheme = false) {
                ManualEntryScreen(
                    state = PairingUiState.Idle,
                    onPair = { _, _ -> },
                    onBack = {},
                    onDismissError = {},
                    prefill = prefill,
                    onPrefillLink = { prefilled += it },
                )
            }
        }
    }

    private fun hub() = compose.onNodeWithTag("pairing-manual-hub")
    private fun token() = compose.onNodeWithTag("pairing-manual-token")

    /** The field's own text — labels and placeholders are other semantics values. */
    private fun textOf(tag: String): String =
        compose.onNodeWithTag(tag).fetchSemanticsNode().config[SemanticsProperties.EditableText].text

    @Test
    fun `a pasted companion link fills both fields`() {
        show()
        hub().performTextInput("hapicompanion://bind?hub=https%3A%2F%2Fhub.example.com&code=tok%3Ateam")

        assertEquals("https://hub.example.com", textOf("pairing-manual-hub"))
        assertEquals("tok:team", textOf("pairing-manual-token"))
        assertEquals(listOf(BindLink(hubUrl = "https://hub.example.com", accessToken = "tok:team")), prefilled)
    }

    @Test
    fun `the web QR form pasted into the token field fills both too`() {
        show()
        token().performTextInput("https://app.hapi.run/?hub=https%3A%2F%2Fdemo.hapi.run&" + "tok" + "en=tok_9f8%3Adefault")

        assertEquals("https://demo.hapi.run", textOf("pairing-manual-hub"))
        assertEquals("tok_9f8:default", textOf("pairing-manual-token"))
        assertEquals(1, prefilled.size)
    }

    @Test
    fun `a plain hub URL is left as typed and fills nothing else`() {
        show()
        hub().performTextInput("https://hub.example.com:8443")

        assertEquals("https://hub.example.com:8443", textOf("pairing-manual-hub"))
        assertEquals("", textOf("pairing-manual-token"))
        assertTrue(prefilled.isEmpty())
    }

    @Test
    fun `a bare token is left as typed and fills nothing else`() {
        show()
        token().performTextInput("tok_9f8:default")

        assertEquals("tok_9f8:default", textOf("pairing-manual-token"))
        assertEquals("", textOf("pairing-manual-hub"))
        assertTrue(prefilled.isEmpty())
    }

    @Test
    fun `junk is left as typed`() {
        show()
        hub().performTextInput("not a link at all")

        assertEquals("not a link at all", textOf("pairing-manual-hub"))
        assertEquals("", textOf("pairing-manual-token"))
        assertTrue(prefilled.isEmpty())
    }

    @Test
    fun `a deep link already in hand fills the fields on the first frame`() {
        show(prefill = BindPrefill(hubUrl = "https://hub.example.com:8443", accessToken = "tok:team", alreadyPaired = false))

        assertEquals("https://hub.example.com:8443", textOf("pairing-manual-hub"))
        assertEquals("tok:team", textOf("pairing-manual-token"))
        // A prefill that came from elsewhere is not re-announced.
        assertTrue(prefilled.isEmpty())
    }

    @Test
    fun `the screen never logs the pasted code`() {
        val source = sourceFile("app/src/main/kotlin/app/hapi/companion/feature/pairing/ManualEntryScreen.kt")
        val text = source.readText()
        // No logging call of any level, and no print-to-stdout: the code is a
        // credential and the two fields are the only place it goes.
        assertFalse(Regex("""\b(Log\.[vdiew]|println|printStackTrace)\s*\(""").containsMatchIn(text), "ManualEntryScreen logs")
        assertFalse(Regex("""Log\.wtf""").containsMatchIn(text), "ManualEntryScreen logs")
        // The parser it defers to keeps the same rule.
        val parser = sourceFile("core/protocol/src/main/kotlin/app/hapi/protocol/pairing/PairingLinks.kt").readText()
        assertFalse(Regex("""\b(Log\.[vdiew]|println)\s*\(""").containsMatchIn(parser), "PairingLinks logs")
    }

    private fun sourceFile(relative: String): File {
        var dir: File? = File(System.getProperty("user.dir") ?: ".").absoluteFile
        while (dir != null) {
            val candidate = File(dir, relative)
            if (candidate.isFile) return candidate
            dir = dir.parentFile
        }
        error("$relative not found from ${System.getProperty("user.dir")}")
    }
}
