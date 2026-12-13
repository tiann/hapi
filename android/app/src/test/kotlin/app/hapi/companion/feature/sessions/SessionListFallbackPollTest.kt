package app.hapi.companion.feature.sessions

import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SessionSummaryMetadata
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * P6s B: the list's REST fallback while the SSE pipe is down (web
 * `eagerRefetchInterval` in `web/src/hooks/queries/useSessions.ts`).
 *
 * SSE is the list's live source, so the poll is a fallback and nothing more: it
 * waits out a 30 s grace (a blink is a reconnect, not an outage), it is fast only
 * while a session is up to something (a stale spinner reads as a wrong answer),
 * and it never runs for a page nobody is looking at. A stream that comes back
 * stops it there and then — the gate says so on the next read, and the page
 * cancels the loop it was running.
 */
class SessionListFallbackPollTest {

    private fun session(active: Boolean = false, thinking: Boolean = false): SessionSummary = SessionSummary(
        id = "s-${active}-${thinking}",
        active = active,
        thinking = thinking,
        activeAt = 0,
        updatedAt = 0,
        hasConversationContent = true,
        pinned = false,
        globalPinned = false,
        backgroundTaskCount = 0,
        pendingRequestsCount = 0,
        metadata = SessionSummaryMetadata(path = "/work/project"),
        metadataVersion = 0,
        agentStateVersion = 0,
        todosUpdatedAt = 0,
        todoProgress = null,
        pendingRequestKinds = emptyList(),
        pendingRequests = emptyList(),
        futureScheduledMessageCount = 0,
        nextScheduledAt = null,
        model = null,
        modelReasoningEffort = null,
        effort = null,
    )

    @Test
    fun `the grace comes before the first ask`() {
        val outageAt = 1_000_000L
        val grace = SessionListFallbackPoll.LIST_FALLBACK_AFTER_MS

        assertFalse(poll(now = outageAt + grace - 1, outageAt = outageAt))
        assertTrue(poll(now = outageAt + grace, outageAt = outageAt))
    }

    @Test
    fun `a stream that is connected never polls`() {
        assertFalse(poll(now = 10_000_000, outageAt = 0, connected = true))
    }

    @Test
    fun `a page nobody is looking at does not poll`() {
        assertFalse(poll(now = 10_000_000, outageAt = 0, screenActive = false))
        assertFalse(poll(now = 10_000_000, outageAt = 0, foreground = false))
    }

    @Test
    fun `no outage, no polling`() {
        assertFalse(poll(now = 10_000_000, outageAt = null))
    }

    @Test
    fun `fast while anything is up to something, slow otherwise`() {
        assertEquals(SessionListFallbackPoll.LIST_FALLBACK_ACTIVE_POLL_MS, SessionListFallbackPoll.intervalFor(listOf(session(active = true))))
        assertEquals(SessionListFallbackPoll.LIST_FALLBACK_ACTIVE_POLL_MS, SessionListFallbackPoll.intervalFor(listOf(session(thinking = true))))
        assertEquals(
            SessionListFallbackPoll.LIST_FALLBACK_ACTIVE_POLL_MS,
            SessionListFallbackPoll.intervalFor(listOf(session(), session(active = true))),
        )
        assertEquals(SessionListFallbackPoll.LIST_FALLBACK_IDLE_POLL_MS, SessionListFallbackPoll.intervalFor(listOf(session(), session())))
        assertEquals(SessionListFallbackPoll.LIST_FALLBACK_IDLE_POLL_MS, SessionListFallbackPoll.intervalFor(emptyList()))
    }

    private fun poll(
        now: Long,
        outageAt: Long?,
        connected: Boolean = false,
        screenActive: Boolean = true,
        foreground: Boolean = true,
    ): Boolean = SessionListFallbackPoll.shouldPoll(
        screenActive = screenActive,
        foreground = foreground,
        connected = connected,
        outageStartedAtMs = outageAt,
        nowMs = now,
    )
}
