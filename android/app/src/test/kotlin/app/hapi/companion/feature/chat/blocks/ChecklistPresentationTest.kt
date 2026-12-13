package app.hapi.companion.feature.chat.blocks

import android.content.res.Resources
import app.hapi.protocol.chat.ChatToolCall
import app.hapi.companion.feature.chat.toolCardPresentation
import app.hapi.protocol.chat.ToolState
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.RuntimeEnvironment
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** To-do and plan cards read "Todo list · 3 items" and "Plan · 3 steps" on the web; a `request_user_input` question keeps its header. */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35])
class ChecklistPresentationTest {
    private val res: Resources = RuntimeEnvironment.getApplication().resources

    private fun item(text: String, status: String? = null, key: String = "content") = JsonObject(
        buildMap {
            put(key, JsonPrimitive(text))
            status?.let { put("status", JsonPrimitive(it)) }
        },
    )

    private fun items(vararg entries: JsonObject) = JsonArray(entries.toList())

    private fun presentation(name: String, input: JsonObject) = toolCardPresentation(
        ChatToolCall(id = "c", name = name, state = ToolState.COMPLETED, input = input, createdAt = 0, description = null),
        basePath = null, res = res,
    )

    @Test fun `a to-do list is counted in items and a plan in steps`() {
        val todos = presentation("TodoWrite", JsonObject(mapOf("todos" to items(item("a"), item("b"), item("c")))))
        assertEquals("Todo list", todos.title)
        assertEquals("3 items", todos.subtitle)
        val plan = presentation("update_plan", JsonObject(mapOf("plan" to items(item("a", key = "step"), item("b", key = "step")))))
        assertEquals("Plan", plan.title)
        assertEquals("2 steps", plan.subtitle)
        assertEquals("1 item", presentation("TodoWrite", JsonObject(mapOf("todos" to items(item("only"))))).subtitle)
        assertNull(presentation("TodoWrite", JsonObject(mapOf("todos" to items()))).subtitle)
        assertNull(presentation("TodoWrite", JsonObject(emptyMap())).subtitle)
    }

    @Test fun `only entries with their text are items`() {
        val noText = items(JsonObject(mapOf("status" to JsonPrimitive("completed"))), JsonObject(mapOf("content" to JsonPrimitive(7))))
        assertNull(presentation("TodoWrite", JsonObject(mapOf("todos" to noText))).subtitle)
        assertTrue(hasChecklist(JsonObject(mapOf("plan" to items(item("a", "completed", "step"))))))
        assertTrue(!hasChecklist(JsonObject(emptyMap())))
    }

    @Test fun `the checklist is the one the tool's input carries, with the states the web knows`() {
        val items = checklistItems(
            JsonObject(mapOf("plan" to items(item("Write it", "completed", "step"), item("Ship it", "in_progress", "step")))),
        )
        assertEquals(listOf(ChecklistState.DONE, ChecklistState.IN_PROGRESS), items.map { it.state })
        assertEquals("Write it", items.first().text)
        assertEquals(ChecklistState.PENDING, checklistItems(JsonObject(mapOf("todos" to items(item("x", "done"))))).single().state)
    }

    @Test fun `a request_user_input question keeps the header its request carries`() {
        fun question(fields: JsonObject) = JsonObject(JsonObject(mapOf("id" to JsonPrimitive("q"))) + fields)
        fun details(fields: JsonObject): QuestionToolDetails {
            val questions = JsonArray(listOf(question(fields)))
            val input = JsonObject(mapOf("questions" to questions))
            val tool = ChatToolCall(id = "q", name = "request_user_input", state = ToolState.COMPLETED, input = input, createdAt = 0, description = null)
            return questionToolDetails(tool)
        }
        assertEquals("Choice", details(JsonObject(mapOf("header" to JsonPrimitive(" Choice "), "question" to JsonPrimitive("Which option?")))).questions.single().header)
        assertNull(details(JsonObject(mapOf("question" to JsonPrimitive("Which?")))).questions.single().header)
    }
}
