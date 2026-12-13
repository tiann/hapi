package app.hapi.companion.specimens

import android.content.Context
import android.view.View
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.ComposeTimeoutException
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpRect
import androidx.compose.ui.unit.dp
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.R
import app.hapi.companion.feature.chat.blocks.CliOutputBlockView
import app.hapi.companion.ui.markdown.CodeBlock
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.chat.CliOutputBlock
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
 * Code blocks and the CLI output card against the web's measurements
 * (`fx-cli-output-command-stdout-merge`, `CodeBlock.tsx`,
 * `shiki-highlighter.tsx`). Fake data, no hub; the page's own box is the
 * thread's (12px), as the transcript gives its rows.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h1600dp-xxhdpi")
class CodeSpecimenTest {
    @get:Rule val compose = createComposeRule()
    private val strings: Context = ApplicationProvider.getApplicationContext()

    @Test fun blocksLight() = blocks(SpecimenTheme.Light)
    @Test fun blocksDark() = blocks(SpecimenTheme.Dark)
    @Test fun cliLight() = cli(SpecimenTheme.Light)
    @Test fun cliDark() = cli(SpecimenTheme.Dark)
    @Test fun cliOled() = cli(SpecimenTheme.Oled)

    /**
     * Waits until each of [codes] is drawn with its syntax colour (its text carries spans). The colour is computed
     * off the main thread and cached (`CodeBlock.highlightedCode`), and in a whole-suite run it at times does not
     * reach the composition: in 2 of 5 such runs on 2026-12-04 a block stayed plain for the whole first wait while
     * its spans were in the cache and the workers were idle (alone, the test always colours; the cause was not
     * found). On a first timeout [recompose] composes the page afresh, which takes the spans from the cache at
     * once; a second timeout fails with what was seen.
     */
    private fun awaitHighlight(recompose: () -> Unit, vararg codes: String) {
        fun spansOf(node: SemanticsNode): Int =
            node.config.getOrNull(SemanticsProperties.Text)?.sumOf { it.spanStyles.size } ?: 0
        fun nodesOf(code: String): List<SemanticsNode> =
            compose.onAllNodes(hasText(code, substring = true), useUnmergedTree = true).fetchSemanticsNodes()
        fun coloured(code: String): Boolean = nodesOf(code).any { node -> spansOf(node) > 0 }
        try {
            compose.waitUntil(timeoutMillis = 5_000) { codes.all(::coloured) }
        } catch (_: ComposeTimeoutException) {
            recompose()
            compose.waitForIdle()
        }
        try {
            compose.waitUntil(timeoutMillis = 5_000) { codes.all(::coloured) }
        } catch (timedOut: ComposeTimeoutException) {
            val seen = codes.joinToString("; ") { code ->
                val nodes = nodesOf(code)
                "$code -> ${nodes.size} node(s), spans ${nodes.map(::spansOf)}, texts ${nodes.map { node ->
                    node.config.getOrNull(SemanticsProperties.Text)?.map { t -> t.text.take(24) }
                }}"
            }
            throw AssertionError("the code's colour did not come: $seen\nCACHE ${highlightCacheDump()}\nWORKERS ${dispatcherWorkers()}", timedOut)
        }
    }

    /**
     * What the highlight cache holds, read by reflection (it is private): `codeHash/language/dark = number of
     * spans`. An entry with no spans means the highlighter came back empty for that code; no entry, that its colour
     * was never computed.
     */
    private fun highlightCacheDump(): String = runCatching {
        val cache = Class.forName("app.hapi.companion.ui.markdown.HighlightCache")
        @Suppress("UNCHECKED_CAST")
        val map = cache.getDeclaredField("map").apply { isAccessible = true }.get(cache) as Map<Any?, Any?>
        map.entries.joinToString("  ") { (key, spans) ->
            val text = key.toString()
            fun field(name: String) = text.substringAfter("$name=").substringBeforeCommaOrParen()
            "${field("codeHash")}/${field("language")}/d${field("dark")}" + (if (field("text") != "0") "/t${field("text")}" else "") + "=${(spans as List<*>).size}"
        }.ifEmpty { "(empty)" }
    }.getOrElse { "not read: ${it::class.java.simpleName}" }

    /**
     * The default dispatcher's workers and what each is doing (state and the first frames of its stack): the
     * colour is computed there, and a worker held by something else holds the colour back.
     */
    private fun dispatcherWorkers(): String {
        val workers = Thread.getAllStackTraces().entries.filter { it.key.name.startsWith("DefaultDispatcher-worker") }
        val byState = workers.groupingBy { it.key.state }.eachCount()
        val busy = workers.filter { it.key.state != Thread.State.WAITING && it.key.state != Thread.State.TIMED_WAITING }
        return "${workers.size} workers, by state $byState; not waiting: " + busy.joinToString("  ") { (thread, stack) ->
            "${thread.name}:${thread.state}(" + stack.take(6).joinToString(" < ") { it.className.substringAfterLast('.') + "." + it.methodName } + ")"
        }.ifEmpty { "none" }
    }

    // ------------------------------------------------------------- measuring --

    private fun DpRect.w() = right - left
    private fun DpRect.h() = bottom - top
    private fun DpRect.midX() = (left + right) / 2
    private fun DpRect.midY() = (top + bottom) / 2

    private fun SemanticsNode.rect(): DpRect = with(compose.density) {
        DpRect(boundsInRoot.left.toDp(), boundsInRoot.top.toDp(), boundsInRoot.right.toDp(), boundsInRoot.bottom.toDp())
    }

    /** The one node with this tag (or with this text). */
    private fun one(matcher: SemanticsMatcher): SemanticsNode =
        compose.onAllNodes(matcher, useUnmergedTree = true).fetchSemanticsNodes().single()

    private fun tag(value: String): DpRect = compose.onAllNodesWithTag(value, useUnmergedTree = true).fetchSemanticsNodes().single().rect()
    private fun text(value: String, substring: Boolean = false): DpRect = one(hasText(value, substring = substring)).rect()

    /** The part of the block tagged [block] whose own tag is [part] (several blocks each have a header and a body). */
    private fun partOf(block: String, part: String): DpRect {
        val owner = one(hasTestTag(block)).boundsInRoot
        return compose.onAllNodesWithTag(part, useUnmergedTree = true).fetchSemanticsNodes()
            .single { it.boundsInRoot.inside(owner) }
            .rect()
    }

    /** Within a pixel of lying within [outer]: a block's parts are laid out inside the block. */
    private fun Rect.inside(outer: Rect): Boolean =
        left >= outer.left - 1f && top >= outer.top - 1f && right <= outer.right + 1f && bottom <= outer.bottom + 1f

    /** Within a pixel: both sides place things on whole pixels, and halve odd remainders their own way. */
    private fun near(expected: Dp, actual: Dp, what: String) {
        val tolerance = with(compose.density) { (1f / density).dp }
        assertTrue(abs(expected.value - actual.value) <= tolerance.value, "$what: expected $expected, was $actual")
    }

    // --------------------------------------------------------------- the data --

    private val shell = "set -euo pipefail\nexport PATH=\"\$HOME/bin:\$PATH\"\ncd /tmp && ls -la | grep -v '^d' > out.txt"
    private val kotlin = "fun name(x: Int): String = \"s\"\nval list = listOf(1, 2)\n// a comment"
    private val json = "{ \"model\": \"gpt\", \"n\": 1.5e3, \"ok\": true }"
    private val numbered: String get() = (1..24).joinToString("\n") { "line $it" }

    /** `/context` as the reference hub stored it: the command and its output as one block. */
    private val CONTEXT = "<command-name>/context</command-name>\n<command-message>context</command-message>\n<command-args></command-args>\n" +
        "<local-command-stdout>Context usage: 84k/200k tokens (42%)</local-command-stdout>"

    private fun output(id: String, text: String = CONTEXT, source: String = "user") = CliOutputBlock(
        id = id, localId = null, createdAt = 0, invokedAt = null, text = text, source = source, meta = null,
    )

    private fun long(id: String, lines: Int) = output(
        id,
        "<command-name>long</command-name>\n<local-command-stdout>" + (1..lines).joinToString("\n") { "line $it" } + "</local-command-stdout>",
    )

    // -------------------------------------------------------------- specimens --

    private fun blocks(theme: SpecimenTheme) {
        var attempt by mutableIntStateOf(0)
        compose.setContent {
            key(attempt) {
                Specimen(theme, margins = 12.dp) {
                    Column {
                        // The web `CodeBlock`'s own look: 12/16, a title, both buttons.
                        CodeBlock(code = shell, language = "bash", title = "Command", modifier = Modifier.padding(bottom = 12.dp))
                        // Markdown's: 14/20, the language as the label, the code 16px from the right edge.
                        CodeBlock(code = kotlin, language = "kotlin", compact = false, codeEndPadding = 16.dp, modifier = Modifier.padding(bottom = 12.dp))
                        // A tool result: no wrap button, a title of its own.
                        CodeBlock(code = json, language = "json", title = "Input", showActions = false, modifier = Modifier.padding(bottom = 12.dp))
                        // Past 18 lines: cut at 160 with the note.
                        CodeBlock(code = numbered, language = "text", title = "stdout", showActions = false, collapseLongContent = true, collapsedHeight = 160.dp)
                    }
                }
            }
        }
        // ★ The colour is computed off the main thread and arrives a moment after the first frame
        // (`CodeBlock.highlightedCode`: `produceState` + `Dispatchers.Default`), which `waitForIdle` does not
        // wait for: under load the shot caught the JSON block plain (2026-12-04, twice in five runs).
        awaitHighlight({ compose.runOnUiThread { attempt++ } }, shell, kotlin, json)
        compose.captureSpecimen("code-blocks", theme)
    }

    private fun cli(theme: SpecimenTheme) {
        compose.setContent {
            Specimen(theme, margins = 12.dp) {
                Column {
                    CliOutputBlockView(output("k1"), modifier = Modifier.padding(bottom = 12.dp))
                    // An assistant's takes the row.
                    CliOutputBlockView(
                        output("k2", "<command-name>bun test</command-name>\n<local-command-stdout>1 file, 0 failures</local-command-stdout>", source = "assistant"),
                    )
                }
            }
        }
        compose.captureSpecimen("chat-cli", theme)
    }

    // -------------------------------------------------------------- the numbers --

    /**
     * `CliOutputBlock` on the web's reference (`fx-cli-output-command-stdout-merge`,
     * 412 wide): the user's command output is a card at the end of the row, 92%
     * of the width the message's 4px leaves; 12px inside it a 17.5px row —
     * the command's icon and name 8px apart, a chevron at the other edge —
     * over a code block 8px below: a 32.5px header with its label 22px in,
     * then the ten lines of the output at 12/16 with 12px above and below.
     */
    @Test
    fun `the CLI output card sits at the end of the row at 92 percent`() {
        show(SpecimenTheme.Light) {
            Box(Modifier.fillMaxSize().padding(12.dp)) { CliOutputBlockView(output("k1")) }
        }
        compose.waitForIdle()
        val card = tag("cli-output-card")
        val row = tag("cli-output-header")
        val icon = tag("cli-output-icon")
        val chevron = tag("cli-output-chevron")
        val header = tag("code-header")
        val body = tag("code-body")
        val gutter = tag("code-gutter")
        val rowWidth = 412.dp - 12.dp * 2 - 4.dp * 2
        near(12.dp + 4.dp + rowWidth * 0.08f, card.left, "4px in, then the 8% that a card of 92% leaves")
        assertTrue(abs((rowWidth * 0.92f).value - card.w().value) < 0.5f, "92% of what the 4px leaves: ${card.w()}")
        near(412.dp - 12.dp - 4.dp, card.right, "at the end of the row")

        near(card.left + 12.dp, row.left, "the header 12px in")
        near(card.right - 12.dp, row.right, "the header 12px from the other edge")
        near(card.top + 12.dp, row.top, "the header 12px under the card's top")
        near(17.5.dp, row.h(), "a 14/17.5 row")
        near(card.left + 12.dp, icon.left, "the icon at the row's start")
        near(16.dp, icon.w(), "a 16px icon")
        near(16.dp, icon.h(), "a 16px icon")
        near(row.midY(), icon.midY(), "the icon on the row's middle")
        near(icon.right + 8.dp, text("/context").left, "the command's name 8px after the icon")
        near(row.midY(), text("/context").midY(), "the name on the row's middle")
        near(16.dp, chevron.w(), "a 16px chevron")
        near(16.dp, chevron.h(), "a 16px chevron")
        near(card.right - 12.dp, chevron.right, "the chevron at the row's end")
        near(row.midY(), chevron.midY(), "the chevron on the row's middle")

        near(row.bottom + 8.dp, header.top, "the code block 8px under the row")
        near(row.left, header.left, "as wide as the row")
        near(row.right, header.right, "as wide as the row")
        // P7c: the header keeps 10px above and below its label instead of the
        // browser's 8 — a 32.5dp strip is a squeeze on a phone, and its own line
        // box no longer reads as separated from the code under it.
        near(10.dp * 2 + 16.5.dp, header.h(), "a 16.5px label with 10px above and below: no buttons to make it taller")
        val label = text("TERMINAL OUTPUT")
        near(header.left + 22.dp, label.left, "the label 22px in")
        near(header.midY(), label.midY(), "the label on the header's middle")
        near(header.bottom, body.top, "the body straight under the header")
        near(14.dp + 16.dp * 10 + 14.dp, body.h(), "ten lines of the output, 14px above and below")
        near(body.bottom + 12.dp, card.bottom, "12px under the body")
        near(header.left, gutter.left, "the gutter starts at the block's edge")
        // 0.6em a digit at 12px is 7.2px; the platform rounds each glyph's advance (22px at 3x), so a pixel either way.
        assertTrue(abs((7.2.dp * 3 + 24.dp).value - gutter.w().value) < 0.5f, "three digits of 12px monospace, and 12px at either side: ${gutter.w()}")
        near(gutter.right + 16.dp, text("Command:", substring = true).left, "the code 16px after the gutter")
    }

    /** The transcript insets an assistant's row 4px itself; the view adds nothing to it. */
    @Test
    fun `an assistant's command output takes the row`() {
        show(SpecimenTheme.Light) {
            Box(Modifier.fillMaxSize().padding(12.dp)) { CliOutputBlockView(output("k2", source = "assistant")) }
        }
        compose.waitForIdle()
        val card = tag("cli-output-card")
        near(12.dp, card.left, "from the row's start")
        near(412.dp - 12.dp, card.right, "to the row's end")
        assertEquals(0f, abs(card.w().value - (412.dp - 24.dp).value).coerceAtMost(0.34f))
    }

    /** The card is a button: it opens the whole output in a dialog, with the buttons the card has not. */
    @Test
    fun `the CLI output card cuts long output and opens all of it`() {
        show(SpecimenTheme.Light) {
            Box(Modifier.fillMaxSize().padding(12.dp)) { CliOutputBlockView(long("k1", 30)) }
        }
        compose.waitForIdle()
        // 34 lines: the card is cut at 220, the note 8px above the cut.
        near(220.dp, tag("code-body").h(), "the preview's height")
        val note = tag("code-truncated")
        near(tag("code-body").bottom - 8.dp, note.bottom, "the note 8px above the cut")
        near(19.dp, note.h(), "10px text in a 15px line, 2px above and below")
        compose.onNodeWithTag("cli-output-card").performClick()

        val dialog = one(hasTestTag("hapi-dialog"))
        fun inDialog(matcher: SemanticsMatcher): DpRect =
            compose.onAllNodes(matcher, useUnmergedTree = true).fetchSemanticsNodes().single { it.root == dialog.root }.rect()
        val box = dialog.rect()
        near(14.dp, box.left, "as wide as the screen less 14px at either side")
        val title = inDialog(hasText("long"))
        near(16.dp, title.top - box.top, "the title 16px under the top")
        val header = inDialog(hasTestTag("code-header"))
        near(title.bottom + 12.dp, header.top, "the code 12px under the title")
        near(16.dp, box.right - header.right, "16px inside the box")
        near(10.dp * 2 + 22.dp, header.h(), "a 16.5px label between two 22px buttons, 10px above and below")
        val copy = inDialog(hasContentDescription(strings.getString(R.string.chat_copy_full_content)))
        near(header.right - 10.dp, copy.right, "the copy button at the header's end")
        val body = inDialog(hasTestTag("code-body"))
        near(14.dp + 16.dp * 34 + 14.dp, body.h(), "the whole output: 34 lines, not cut")
        near(16.dp, box.bottom - body.bottom, "16px under the body, and no row of buttons")
        compose.onNodeWithTag("hapi-dialog-close").performClick()
        assertTrue(compose.onAllNodesWithTag("hapi-dialog").fetchSemanticsNodes().isEmpty(), "closed")
    }

    @Test
    fun `a long block is cut with a note above the cut and a short one is left whole`() {
        show(SpecimenTheme.Light) {
            Column {
                CodeBlock(code = numbered, language = "text", collapseLongContent = true, collapsedHeight = 160.dp, modifier = Modifier.testTag("cut"))
                CodeBlock(code = "a", language = "text", collapseLongContent = true, modifier = Modifier.testTag("whole"))
            }
        }
        compose.waitForIdle()
        val body = partOf("cut", "code-body")
        near(160.dp, body.h(), "cut at the given height")
        val note = tag("code-truncated")
        near(body.bottom - 8.dp, note.bottom, "the note 8px above the cut")
        near(body.midX(), note.midX(), "centred")
        near(14.dp + 16.dp + 14.dp, partOf("whole", "code-body").h(), "a short block is not cut")
    }

    @Test
    fun `the gutter is as wide as its numbers and a trailing newline ends the last line`() {
        show(SpecimenTheme.Light) {
            Column {
                CodeBlock(code = "a\nb", language = "text", startLine = 1, modifier = Modifier.testTag("three"))
                CodeBlock(code = "a\nb", language = "text", startLine = 9998, modifier = Modifier.testTag("four"))
                CodeBlock(code = "a\nb\n", language = "text", modifier = Modifier.testTag("closed"))
                CodeBlock(code = "\n", language = "text", modifier = Modifier.testTag("nothing"))
            }
        }
        compose.waitForIdle()
        val three = partOf("three", "code-gutter")
        val four = partOf("four", "code-gutter")
        // 0.6em a digit at 12px is 7.2px; the platform rounds each glyph's advance, so a pixel either way.
        assertTrue(abs((7.2.dp * 3 + 24.dp).value - three.w().value) < 0.5f, "three digits at the least, and 12px at either side: ${three.w()}")
        assertTrue(abs((three.w() + 7.2.dp).value - four.w().value) < 0.5f, "a fourth digit makes it one digit wider: ${three.w()} → ${four.w()}")
        near(14.dp + 16.dp * 2 + 14.dp, partOf("closed", "code-body").h(), "two lines: the newline after `b` ends the second, it does not start a third")
        near(14.dp + 16.dp + 14.dp, partOf("nothing", "code-body").h(), "a block of one empty line is one line tall")
    }

    /** The web's colours, not the highlighter's own theme: red keywords, blue constants, purple names — no orange. */
    @Test
    fun `code is coloured as the web colours it`() {
        var view: View? = null
        show(SpecimenTheme.Light) {
            Box(Modifier.fillMaxSize().padding(12.dp)) {
                CodeBlock(code = kotlin, language = "kotlin", modifier = Modifier.testTag("coloured"))
            }
            view = LocalView.current
        }
        fun pixelsOf(color: Int, tolerance: Int = 6): Int {
            val bitmap = compose.pixelsOf(view!!, "coloured")
            val pixels = IntArray(bitmap.width * bitmap.height).also { bitmap.getPixels(it, 0, bitmap.width, 0, 0, bitmap.width, bitmap.height) }
            return pixels.count { pixel ->
                listOf(16, 8, 0).all { shift -> abs(((pixel shr shift) and 0xFF) - ((color shr shift) and 0xFF)) <= tolerance }
            }
        }
        compose.waitUntil(5_000) { pixelsOf(0xFF6F42C1.toInt()) >= 20 }
        assertTrue(pixelsOf(0xFFD73A49.toInt()) >= 20, "keywords in the web's red")
        assertTrue(pixelsOf(0xFF032F62.toInt()) >= 20, "strings in the web's dark blue")
        assertTrue(pixelsOf(0xFF005CC5.toInt()) >= 20, "constants in the web's blue")
        assertEquals(0, pixelsOf(0xFFCC7832.toInt(), 12), "none of the old theme's orange")
    }

    private fun show(theme: SpecimenTheme, content: @Composable () -> Unit) {
        compose.setContent {
            HapiTheme(darkTheme = theme.dark, dynamicColor = false, oled = theme.oled) {
                Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
                    Box(Modifier.fillMaxSize()) { content() }
                }
            }
        }
    }
}

private fun String.substringBeforeCommaOrParen(): String {
    val i = indexOfFirst { it == ',' || it == ')' }
    return if (i < 0) this else substring(0, i)
}
