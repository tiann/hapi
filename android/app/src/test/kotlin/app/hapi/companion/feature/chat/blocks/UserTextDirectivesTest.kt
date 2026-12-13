package app.hapi.companion.feature.chat.blocks

import kotlin.test.assertEquals
import org.junit.Test

/** A prompt's leading `/command`s (the web's `extractLeadingDirectives` and `formatDirectiveLabel`). */
class UserTextDirectivesTest {
    @Test fun `the commands a prompt opens with are its directives, the rest its words`() {
        assertEquals(listOf("/compact") to "", extractLeadingDirectives("/compact"))
        assertEquals(listOf("/goal") to "Ship the pagination fix", extractLeadingDirectives("/goal Ship the pagination fix"))
        // Only what comes before the words is trimmed (the web trims the start alone).
        assertEquals(listOf("/model", "\$project") to "why is this slow? ", extractLeadingDirectives("  /model \$project  why is this slow? "))
        assertEquals(listOf("/model") to "opus \$project", extractLeadingDirectives("/model opus \$project"))
        assertEquals(listOf("/Plan_v2") to "", extractLeadingDirectives("/Plan_v2"))
        assertEquals(emptyList<String>() to "plain words", extractLeadingDirectives("plain words"))
    }

    @Test fun `only a slash or a dollar before a word makes a directive`() {
        // A lone slash, or one before a space, is text.
        assertEquals(emptyList<String>() to "/ compact", extractLeadingDirectives("/ compact"))
        assertEquals(emptyList<String>() to "5 / 2 is 2.5", extractLeadingDirectives("5 / 2 is 2.5"))
        assertEquals(emptyList<String>() to "a/b", extractLeadingDirectives("a/b"))
        // The commands stop at the first word that is not one.
        assertEquals(listOf("/clear") to "then /effort high", extractLeadingDirectives("/clear then /effort high"))
        assertEquals(listOf("/effort") to "high\n/clear", extractLeadingDirectives("/effort high\n/clear"))
    }

    @Test fun `a chip reads the command's name with dashes and underscores as spaces`() {
        assertEquals("compact", formatDirectiveLabel("/compact"))
        assertEquals("project", formatDirectiveLabel("\$project"))
        assertEquals("deep research v2", formatDirectiveLabel("/deep__research-v2"))
        assertEquals("", formatDirectiveLabel("/"))
    }
}
