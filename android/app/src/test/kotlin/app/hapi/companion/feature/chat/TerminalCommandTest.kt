package app.hapi.companion.feature.chat

import app.hapi.protocol.chat.ChatToolCall
import app.hapi.protocol.wire.HapiJson
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.serialization.json.*

class TerminalCommandTest {
    @Test fun webTerminalCards() {
        val file = File(System.getProperty("hapi.fixtures.dir"), "terminal.json")
        for (row in HapiJson.parseToJsonElement(file.readText()).jsonArray) {
            val case = row.jsonObject
            val tool = ChatToolCall(
                id = "test", name = case.getValue("toolName").jsonPrimitive.content, state = "completed",
                input = case["input"], createdAt = 0, description = case.getValue("description").jsonPrimitive.contentOrNull,
            )
            for (width in TerminalWidth.entries) {
                val expected = case.getValue(width.name.lowercase()).jsonObject
                val card = terminalPresentation(tool, case.getValue("basePath").jsonPrimitive.content, width, "Terminal")
                val context = "$width: ${tool.input}"
                assertEquals(expected.getValue("title").jsonPrimitive.content, card.title, context)
                assertEquals(expected.getValue("subtitle").jsonPrimitive.contentOrNull, card.subtitle, context)
                assertEquals(expected.getValue("directory").jsonPrimitive.contentOrNull, card.directory, context)
            }
        }
    }

    @Test fun manyStepsKeepTheLastCandidateAndExactOmissionCount() {
        val command = "ls; ".repeat(2000) + "git push; echo done"
        assertEquals("ls · git push +1999", terminalLine(command, TerminalWidth.Row.title).text)
    }

    @Test fun longPrefixDoesNotHideTheLastStepOrChangeApprovalInput() {
        val command = "echo " + "a".repeat(50_000) + "; make test; git push"
        val input = buildJsonObject { put("command", command) }
        assertTrue(hasLargeCommand(input))
        assertTrue(terminalLine(command, TerminalWidth.Row.title).tail.endsWith("git push"))
        assertEquals(command, terminalCommand(input))
    }
}
