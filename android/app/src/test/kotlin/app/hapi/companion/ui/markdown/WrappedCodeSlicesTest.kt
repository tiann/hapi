package app.hapi.companion.ui.markdown

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class WrappedCodeSlicesTest {
    @Test fun `plain suffix is exactly the same as full annotated slicing`() {
        val code = "/* first\r\nsecond\nthird */\nval fourth = 4\n" + "plain again\n".repeat(1_000)
        val highlighted = buildAnnotatedString {
            append(code)
            addStyle(SpanStyle(color = Color.Red), 0, code.indexOf("*/") + 2)
            addStyle(SpanStyle(color = Color.Blue), code.indexOf("val"), code.indexOf(" = 4"))
        }
        val lines = wrappedCodeLines(code, startLine = 231, lineCount = 1_005)
        assertEquals(wrappedCodeLines(code, 231), lines)
        assertEquals(231, lines.first().number)
        assertTrue(highlighted.subSequence(lines[0].start, lines[0].end).spanStyles.isNotEmpty())
        assertTrue(highlighted.subSequence(lines[1].start, lines[1].end).spanStyles.isNotEmpty())
        val suffix = lines.filter { it.start >= codeStyleEnd(highlighted) }
        assertEquals(1_001, suffix.size)
        for (line in suffix) assertEquals(highlighted.subSequence(line.start, line.end), plainCodeLine(code, line))
    }

    @Test fun `a completely plain block has no styled head including empty lines`() {
        val code = "\nA\r\n😃\n"
        val annotated = AnnotatedString(code)
        assertEquals(0, codeStyleEnd(annotated))
        assertEquals(listOf("", "A\r", "😃", ""), wrappedCodeLines(code, 1).map { plainCodeLine(code, it).text })
    }
}
