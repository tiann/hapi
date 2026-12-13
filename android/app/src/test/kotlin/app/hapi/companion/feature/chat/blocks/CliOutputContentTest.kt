package app.hapi.companion.feature.chat.blocks

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** The CLI output card's text, as the web's `CliOutputBlock` builds it. */
class CliOutputContentTest {
    private val labels = CliOutputContent.Labels(
        commandName = "Command", commandMessage = "Command message", commandArgs = "Command args",
        stdout = "Stdout", stderr = "Stderr",
    )

    // What the CLI sent for `/context`, as the reference hub stored it.
    private val context = "<command-name>/context</command-name>\n<command-message>context</command-message>\n<command-args></command-args>\n" +
        "<local-command-stdout>Context usage: 84k/200k tokens (42%)</local-command-stdout>"

    @Test fun sectionsAreLabelledAndSeparatedByABlankLine() {
        assertEquals(
            "Command:\n/context\n\nCommand message:\ncontext\n\nCommand args:\n\nStdout:\nContext usage: 84k/200k tokens (42%)",
            CliOutputContent.build(context, labels),
        )
    }

    @Test fun theTitlesAreTheLabelsOfTheLanguage() {
        val zh = CliOutputContent.Labels("命令", "命令消息", "命令参数", "标准输出", "标准错误")
        assertEquals(
            "命令:\n/context\n\n命令消息:\ncontext\n\n命令参数:\n\n标准输出:\nContext usage: 84k/200k tokens (42%)",
            CliOutputContent.build(context, zh),
        )
    }

    @Test fun textWithoutTagsIsShownAsItIs() {
        assertEquals("bun test\n1 file, 0 failures", CliOutputContent.build("bun test\n1 file, 0 failures", labels))
    }

    @Test fun textAroundTheTagsIsKept() {
        // What is kept is cut at its end only, as the web cuts it.
        assertEquals(
            "Before\n\nCommand:\n/compact\n\n  \nAfter",
            CliOutputContent.build("Before\n<command-name>/compact</command-name>  \nAfter  ", labels),
        )
        assertEquals(
            "  Before\n\nCommand:\n/compact",
            CliOutputContent.build("  Before\n<command-name>/compact</command-name>", labels),
        )
        assertEquals("Command:\n/compact", CliOutputContent.build("   <command-name>/compact</command-name>", labels))
    }

    @Test fun aTagTheWebDoesNotKnowIsNamedByItsWords() {
        assertEquals("local command other:\nx", CliOutputContent.build("<local-command-other>x</local-command-other>", labels))
    }

    @Test fun escapesAreStruckAndBrBreaksTheLine() {
        assertEquals("a\nb", CliOutputContent.normalize("a\r\n\u001b[31mb\u001b[0m"))
        assertEquals("a\nb", CliOutputContent.normalize("a<br>b"))
        assertEquals("a\nb", CliOutputContent.normalize("a<BR/>b"))
        assertEquals("ab", CliOutputContent.normalize("a\u0000\u001b]0;title\u0007b"))
    }

    @Test fun theTitleIsTheCommandName() {
        assertEquals("/context", CliOutputContent.commandName(context))
        assertEquals("bun test", CliOutputContent.commandName("<command-name>\n  bun test  \n</command-name>"))
        assertNull(CliOutputContent.commandName("<command-message>context</command-message>"))
        assertNull(CliOutputContent.commandName("<command-name>   </command-name>"))
    }

    @Test fun longOutputIsCutToAPreview() {
        assertFalse(CliOutputContent.collapses((1..14).joinToString("\n")))
        assertTrue(CliOutputContent.collapses((1..15).joinToString("\n")))
        assertFalse(CliOutputContent.collapses("x".repeat(1600)))
        assertTrue(CliOutputContent.collapses("x".repeat(1601)))
        assertFalse(CliOutputContent.collapses(CliOutputContent.build(context, labels)))
    }
}
