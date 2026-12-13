package app.hapi.companion.ui.markdown

import kotlin.random.Random
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertSame

class CodeBlockBodyTest {
    @Test fun `bounded code body matches legacy crop newline and gutter rules`() {
        val random = Random(27)
        val fixtures = mutableListOf("", "\n", "\r\n", "\n\n", "a\n", "a\r\n", "x".repeat(1_799) + "\n", "x".repeat(1_800) + "\n", "x".repeat(1_801), "hello\n".repeat(120_000), "x".repeat(1_000_000) + "\n")
        repeat(450) {
            fixtures += buildString { repeat(random.nextInt(1, 600)) { append(listOf("word", "\n", "\r\n", "✨", "\t").random(random)) } }
        }
        for (code in fixtures) for (canCollapse in listOf(false, true)) {
            val shown = code.removeSuffix("\n")
            val lines = shown.count { it == '\n' } + 1
            val collapsed = canCollapse && (code.length > 1_800 || lines > 18)
            val shownPrefix = if (collapsed) truncateCollapsedPreview(shown, 24, 2_400) else shown
            val expected = CodeBlockBody(shownPrefix, shownPrefix.count { it == '\n' } + 1, collapsed)
            assertEquals(expected, codeBlockBody(code, canCollapse, 24), "source=${code.length}, collapsible=$canCollapse")
        }
    }

    @Test fun `an untrimmed short code block does not copy its text`() {
        val code = "public fun fixture() = Unit\n// one more line"
        assertSame(code, codeBlockBody(code, canCollapse = true, previewLines = 24).rendered)
    }
}
