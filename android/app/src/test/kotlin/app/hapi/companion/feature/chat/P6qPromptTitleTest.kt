package app.hapi.companion.feature.chat

import app.hapi.companion.feature.sessions.SessionListViewModel
import app.hapi.data.sse.SseEngine
import app.hapi.data.store.LastSeenStore
import app.hapi.data.store.MessageWindowStores
import app.hapi.data.store.StoreSyncTargets
import app.hapi.protocol.wire.HapiJson
import app.hapi.protocol.wire.MessagesResponse
import app.hapi.protocol.wire.Session
import app.hapi.protocol.wire.SessionMetadata
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SessionSummaryMetadata
import app.hapi.protocol.wire.SummaryPatching
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest

/**
 * P6q, C — the session title waterfall gains `promptTitle`: the hub's own title
 * out of the session's first prompt, which stands after the agent's `name` and
 * `summary` and before what only the path says (web `getSessionTitle`,
 * `shared/src/sessionTitle.ts`).
 */
@OptIn(ExperimentalCoroutinesApi::class)
class P6qPromptTitleTest {

    private fun meta(
        name: String? = null,
        summary: String? = null,
        promptTitle: String? = null,
        path: String = "/work/scratch",
    ) = SessionSummaryMetadata(
        name = name,
        path = path,
        summary = summary?.let { app.hapi.protocol.wire.SummaryText(it) },
        promptTitle = promptTitle,
    )

    private fun summary(metadata: SessionSummaryMetadata?, id: String = SESSION_ID) = SessionSummary(
        id = id,
        metadata = metadata,
    )

    @Test
    fun `the wire carries the hub's prompt title, and the list projection keeps it`() {
        val decoded = HapiJson.decodeFromString(
            SessionMetadata.serializer(),
            """{"path":"/work/scratch","host":"beef","promptTitle":"Fix the login redirect"}""",
        )
        assertEquals("Fix the login redirect", decoded.promptTitle)
        // An older hub sends none: the field is simply absent.
        val older = HapiJson.decodeFromString(SessionMetadata.serializer(), """{"path":"/work/scratch","host":"beef"}""")
        assertEquals(null, older.promptTitle)
        // The list row's projection carries it (web `toSessionSummaryMetadata`).
        assertEquals("Fix the login redirect", SummaryPatching.toSessionSummaryMetadata(decoded)?.promptTitle)
    }

    @Test
    fun `the list row's title is name, then summary, then the prompt title, then the path`() {
        assertEquals("Named", SessionListViewModel.sessionTitle(summary(meta(name = "Named", promptTitle = "Prompt"))))
        assertEquals("Sum", SessionListViewModel.sessionTitle(summary(meta(summary = "Sum", promptTitle = "Prompt"))))
        assertEquals("Prompt", SessionListViewModel.sessionTitle(summary(meta(promptTitle = "Prompt"))))
        // Nothing named and no prompt title: the path's tail, then the id prefix.
        assertEquals("scratch", SessionListViewModel.sessionTitle(summary(meta())))
        assertEquals("abcdefgh", SessionListViewModel.sessionTitle(summary(null, id = "abcdefgh1234")))
        // An empty prompt title says nothing and is skipped.
        assertEquals("scratch", SessionListViewModel.sessionTitle(summary(meta(promptTitle = ""))))
    }

    @Test
    fun `the chat header and the share card take the same cascade from the detail`() = runTest {
        val harness = Harness(this, ScriptedTransport(listOf("ok")))
        harness.sessionStore.detailToLoad = detailSession().copy(
            metadata = SessionMetadata(path = "/work/scratch", host = "beef", promptTitle = "Fix the login redirect"),
        )
        harness.sessionStore.summaries.value = listOf(
            summary(meta(name = "List row name", promptTitle = "Fix the login redirect")),
        )
        harness.api.tailResponses += MessagesResponse(
            messages = emptyList(),
            page = page("latest", hasMore = false, nextBeforeAt = 0, nextBeforeSeq = 0),
        )

        harness.viewModel.start()
        // The detail arrives after the first state: wait for the cascade to reach it.
        val state = harness.viewModel.uiState.first { it.header.title != SESSION_ID.take(8) }

        // The detail is the fresher source: its prompt title is the title.
        assertEquals("Fix the login redirect", state.header.title)
        harness.viewModel.stop()
    }
}
