package app.hapi.companion.feature.chat

import app.hapi.companion.feature.chat.blocks.isPlainPromptText
import kotlin.random.Random
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class PlainPromptClassificationTest {
    @Test fun `direct scan matches old line and character predicates`() {
        val random = Random(189)
        val tokens = listOf("a", "5", "中文", "😃", "مرحبا", " ", "\u00a0", "\u2003", "\r", "\n", "\r\n", "\t", "\u000b", ".", "/", "[", "!", "'")
        repeat(12_000) {
            val text = buildString { repeat(random.nextInt(20)) { append(tokens.random(random)) } }
            val legacy = text.isNotBlank() && text.lineSequence().all { it.isNotBlank() } && text.all { ch ->
                ch in 'a'..'z' || ch in 'A'..'Z' || ch in '0'..'9' || ch in " \n\r\t,!?\"'" || ch >= '\u0080'
            }
            assertEquals(legacy, isPlainPromptText(text), "input=${text.toList().map(Char::code)}")
        }
    }

    @Test fun `three nonempty lines remain plain for mixed line endings`() {
        assertTrue(isPlainPromptText("第一行 Hello\r\n第二行 😃\rالثالث"))
        assertFalse(isPlainPromptText("第一行 Hello\r\n\u2003\rالثالث"))
        assertFalse(isPlainPromptText("第一行 Hello\r\n第二行 😃\r"))
        assertFalse(isPlainPromptText("第一行 Hello\r\n第二行 😃\r[x](url)"))
    }
}
