package app.hapi.companion.feature.chat

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertHasNoClickAction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsNotSelected
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.printToString
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import app.hapi.companion.feature.chat.blocks.PendingPermissionFooter
import app.hapi.companion.feature.chat.blocks.ToolCallBody
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.chat.ChatToolCall
import app.hapi.protocol.chat.ToolPermission
import app.hapi.protocol.wire.HapiJson
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class QuestionDetailsTest {
    @get:Rule val compose = createComposeRule()
    private val input = HapiJson.parseToJsonElement("""{"questions":[{"id":"target","question":"部署到哪里？ **Choose a target**","prefill":"production","options":[{"label":"staging","description":"Safe for testing"},{"label":"production","description":"Live traffic"}]}]}""")
    private fun pending() = ChatToolCall(id = "question", name = "request_user_input", state = "running", input = input,
        createdAt = 0, description = null, permission = ToolPermission(id = "reply", status = "pending", presence = emptySet()))

    private fun otherTool(multiple: Boolean = false) = pending().copy(input = HapiJson.parseToJsonElement(
        """{"questions":[{"id":"target","question":"Choose","isOther":true,"multiple":$multiple,"options":[{"label":"Alpha"},{"label":"Beta"}]}]}""",
    ))

    @Test fun cursorQuestionOffersSkipAndOnlyAdvertisedOptions() {
        val question = pending().copy(name = "CursorAskQuestion", input = HapiJson.parseToJsonElement(
            """{"questions":[{"id":"target","prompt":"Which branch?","options":[{"id":"dev","label":"Development"}]}]}"""
        ))
        var action: PermissionAction? = null
        compose.setContent {
            HapiTheme { PendingPermissionFooter(tool = question, requestId = "reply", flavor = "cursor", override = null,
                onAction = { _, resolved -> action = resolved }) }
        }
        compose.onNodeWithTag("question-0-expand-text").assertDoesNotExist()
        compose.onNodeWithTag("question-skip").performClick()
        compose.runOnIdle { assertEquals(PermissionAction.Deny, action) }
    }

    @Test fun otherChoiceFocusesOptionalNotesAndSubmitsWithoutAnyNote() {
        val submitted = mutableListOf<Pair<String, PermissionAction>>()
        compose.setContent {
            HapiTheme { PendingPermissionFooter(tool = otherTool(), requestId = "reply", flavor = "codex", override = null,
                onAction = { id, action -> submitted += id to action }) }
        }
        compose.onNodeWithTag("question-0-choice-0").performClick()
        compose.onNodeWithTag("question-0-choice-2").performClick().assertIsSelected()
        compose.onNodeWithTag("question-0-choice-0").assertIsNotSelected()
        compose.onNodeWithTag("question-0-text").assertIsFocused()
        compose.runOnIdle { assertEquals(emptyList<Pair<String, PermissionAction>>(), submitted) }
        compose.onNodeWithTag("question-submit").performClick()
        compose.runOnIdle {
            assertEquals(listOf("reply" to PermissionAction.NestedAnswers(mapOf("target" to listOf("None of the above")))), submitted)
        }
    }

    @Test fun otherChoiceIsExclusiveAndRestoresNotesWithoutChangingWireValues() {
        val restoration = StateRestorationTester(compose)
        var submitted: PermissionAction? = null
        restoration.setContent {
            HapiTheme { PendingPermissionFooter(tool = otherTool(multiple = true), requestId = "reply", flavor = "codex", override = null,
                onAction = { _, action -> submitted = action }) }
        }
        compose.onNodeWithTag("question-0-choice-0").performClick()
        compose.onNodeWithTag("question-0-choice-1").performClick()
        compose.onNodeWithTag("question-0-choice-2").performClick()
        compose.onNodeWithTag("question-0-text").performTextInput("  自定义\n说明  ")
        compose.onNodeWithTag("question-0-choice-1").performClick().assertIsSelected()
        compose.onNodeWithTag("question-0-choice-2").assertIsNotSelected().performClick()
        compose.onNodeWithTag("question-0-choice-0").assertIsNotSelected()
        compose.onNodeWithTag("question-0-choice-1").assertIsNotSelected()
        restoration.emulateSavedInstanceStateRestore()
        compose.onNodeWithTag("question-0-choice-2").assertIsSelected()
        compose.onNodeWithTag("question-submit").performClick()
        compose.runOnIdle {
            assertEquals(PermissionAction.NestedAnswers(mapOf("target" to listOf("None of the above", "user_note: 自定义\n说明"))), submitted)
        }
    }

    @Test fun recordedOtherAnswerIsSelectedReadOnlyAndKeepsItsNote() {
        val tool = otherTool().copy(state = "completed", result = HapiJson.parseToJsonElement(
            """{"answers":{"target":{"answers":["None of the above","user_note: recorded note"]}}}""",
        ))
        compose.setContent {
            HapiTheme { Column(Modifier.verticalScroll(rememberScrollState())) { ToolCallBody(tool, basePath = null) } }
        }
        compose.waitUntil(10_000) { compose.onAllNodesWithText("None of the above").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithTag("question-0-option-2").assertIsSelected().assertHasNoClickAction()
        compose.onNodeWithText("recorded note").performScrollTo().assertIsDisplayed()
    }

    @Test fun detailsFollowLiveAnswersWithoutActionsAndKeepSourceAndErrorsAccessible() {
        val tool = mutableStateOf(pending())
        compose.setContent {
            HapiTheme { Column(Modifier.verticalScroll(rememberScrollState())) { ToolCallBody(tool.value, basePath = null) } }
        }
        compose.waitUntil(10_000) { compose.onAllNodesWithText("staging").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithTag("question-0-option-1").assert(SemanticsMatcher.keyNotDefined(SemanticsProperties.Selected))
        compose.onNodeWithTag("question-submit").assertDoesNotExist()
        compose.runOnIdle {
            tool.value = tool.value.copy(state = "completed", result = JsonPrimitive("duplicate result"),
                permission = ToolPermission(id = "reply", status = "approved", presence = emptySet(),
                    answers = HapiJson.parseToJsonElement("""{"target":{"answers":["staging","user_note: after tests"]}}""")))
        }
        compose.waitUntil(10_000) { compose.onAllNodesWithText("Questions & Answers").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithTag("question-0-option-0").assertIsSelected().assertHasNoClickAction()
        compose.onNodeWithTag("question-0-option-1").assertIsNotSelected().assertHasNoClickAction()
        compose.onNodeWithText("after tests").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("duplicate result").assertDoesNotExist()
        Thread.getAllStackTraces().filterKeys { it.name.startsWith("DefaultDispatcher") }.forEach { (t, st) ->
            android.util.Log.d("QDTDIAG", "default ${t.name} ${t.state}: " + st.take(12).joinToString(" | "))
        }
        android.util.Log.d("QDTDIAG", "test: clicking source")
        compose.onNodeWithText("Source").performScrollTo().performClick()
        // Source JSON prepares off-main; wait for the content above Answers
        // to acquire its final height before checking scroll-to visibility.
        android.util.Log.d("QDTDIAG", "test: clicked source")
        try {
            compose.waitUntil(10_000) { compose.onAllNodesWithText("duplicate result").fetchSemanticsNodes().isNotEmpty() }
        } catch (e: androidx.compose.ui.test.ComposeTimeoutException) {
            val tree = compose.onRoot(useUnmergedTree = true).printToString(Int.MAX_VALUE)
            throw AssertionError("QDTDIAG SOURCE-NOT-EXPANDED tree:\n$tree", e)
        }
        try {
            compose.waitUntil(10_000) { compose.onAllNodesWithText("\"questions\"", substring = true).fetchSemanticsNodes().isNotEmpty() }
        } catch (e: androidx.compose.ui.test.ComposeTimeoutException) {
            val tree = compose.onRoot(useUnmergedTree = true).printToString(Int.MAX_VALUE)
            val threads = Thread.getAllStackTraces().entries
                .filter { (t, _) -> t.name == "main" || t.name.startsWith("DefaultDispatcher") || t.name.contains("Instr") }
                .joinToString("\n\n") { (t, st) -> "${t.name} ${t.state}\n" + st.take(30).joinToString("\n") }
            throw AssertionError("QDTDIAG JSON-NOT-PUBLISHED tree:\n$tree\n\nthreads:\n$threads", e)
        }
        compose.onNodeWithText("Answers").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("Source").performScrollTo().performClick()
        compose.runOnIdle { tool.value = tool.value.copy(state = "error", result = JsonPrimitive("answer delivery failed")) }
        compose.waitUntil(10_000) { compose.onAllNodesWithText("answer delivery failed", substring = true).fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText("answer delivery failed", substring = true).performScrollTo().assertIsDisplayed()
        compose.onNodeWithTag("question-submit").assertDoesNotExist()
    }

    @Test fun existingPendingAnswerFormStillSubmitsNestedAnswers() {
        var resolved: Pair<String, PermissionAction>? = null
        compose.setContent {
            HapiTheme {
                PendingPermissionFooter(tool = pending(), requestId = "reply", flavor = "codex", override = null,
                    onAction = { id, action -> resolved = id to action })
            }
        }
        compose.onNodeWithText("staging").performClick()
        compose.onNodeWithTag("question-0-choice-2").assertDoesNotExist()
        compose.onNodeWithTag("question-submit").performClick()
        compose.runOnIdle {
            assertEquals("reply" to PermissionAction.NestedAnswers(mapOf("target" to listOf("staging", "user_note: production"))), resolved)
        }
    }
}
