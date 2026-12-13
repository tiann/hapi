package app.hapi.companion.feature.chat

import app.hapi.protocol.chat.AgentTextBlock
import app.hapi.protocol.chat.ToolCallBlock
import app.hapi.protocol.wire.AgentState
import app.hapi.protocol.wire.AgentStateRequest
import app.hapi.protocol.wire.MessagesResponse
import app.hapi.protocol.wire.SessionMetadata
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.runTest

@OptIn(ExperimentalCoroutinesApi::class)
class ChatViewModelTimelineMemoTest {
    @Test
    fun `header and sync updates keep transcript identity while permission contents stay live`() = runTest {
        val h = Harness(this, ScriptedTransport(listOf("ok")))
        val initial = detailSession().copy(
            metadata = SessionMetadata(name = "Before", path = "/repo", host = "box", flavor = "codex"),
            agentState = AgentState(requests = emptyMap()),
        )
        h.sessionStore.detailToLoad = initial
        h.api.tailResponses += MessagesResponse(
            listOf(agentMessage("message", seq = 1, at = 1_000, text = "Answer")),
            page("latest", false),
        )
        h.viewModel.start()
        try {
            val before = h.viewModel.uiState.first {
                it.header.title == "Before" && it.blocks.isNotEmpty() && !it.isSyncingTail
            }
            val renamed = initial.copy(
                metadata = initial.metadata?.copy(name = "After"),
                agentState = initial.agentState?.copy(),
                agentStateVersion = initial.agentStateVersion + 1,
            )
            h.sessionStore.setDetail(renamed)
            val after = h.viewModel.uiState.first { it.header.title == "After" }
            assertSame(before.blocks, after.blocks)
            assertSame(before.blocks.single(), after.blocks.single())
            assertEquals("Answer", assertIs<AgentTextBlock>(after.blocks.single()).text)

            val store = h.messageWindows.open(SESSION_ID)
            val release = CompletableDeferred<Unit>()
            h.api.tailGate = release
            h.api.tailResponses += emptyLatest("after")
            val sync = async { store.syncTail() }
            val syncing = h.viewModel.uiState.first { it.isSyncingTail }
            assertSame(after.blocks, syncing.blocks)
            release.complete(Unit)
            sync.await()
            val settled = h.viewModel.uiState.first { !it.isSyncingTail }
            assertSame(after.blocks, settled.blocks)

            // Same version, different permission contents: the active prompt must appear.
            h.sessionStore.setDetail(renamed.copy(agentState = AgentState(requests = mapOf(
                "request" to AgentStateRequest("Read", createdAt = 1_001),
            ))))
            val pending = h.viewModel.uiState.first { it.blocks.size == 2 }
            val tool = pending.blocks.filterIsInstance<ToolCallBlock>().single()
            assertEquals("pending", tool.tool.permission?.status)
            assertEquals("request", h.viewModel.inspection.tool(tool.id)?.value?.tool?.permission?.id)
            h.sessionStore.setDetail(renamed)
            h.viewModel.uiState.first { it.blocks.size == 1 }
            assertNull(h.viewModel.inspection.tool(tool.id))
        } finally {
            h.close()
        }
    }

    @Test
    fun `memoized empty timeline still leaves initial loading when its empty page settles`() = runTest {
        val h = Harness(this, ScriptedTransport(listOf("ok")))
        val release = CompletableDeferred<Unit>()
        h.api.tailGate = release
        h.api.tailResponses += emptyLatest("latest")
        h.viewModel.start()
        try {
            val loading = h.viewModel.uiState.first { it.isSyncingTail }
            assertTrue(loading.blocks.isEmpty())
            assertTrue(loading.isInitialLoading)
            release.complete(Unit)
            val settled = h.viewModel.uiState.first { !it.isSyncingTail && !it.isInitialLoading }
            assertTrue(settled.blocks.isEmpty())
            assertFalse(settled.loadFailed)
        } finally {
            h.close()
        }
    }
}
