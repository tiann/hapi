package app.hapi.companion.feature.chat.blocks

import app.hapi.protocol.chat.ChatToolCall
import app.hapi.protocol.chat.ToolCallBlock
import app.hapi.protocol.chat.ToolState
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/** The tool card's elapsed time, as the web works it out (`ToolCard.tsx`, `toolDuration.ts`, `formatDuration`). */
class ToolTimingTest {
    private fun tool(
        state: String,
        createdAt: Long = 1_000,
        startedAt: Double? = null,
        completedAt: Double? = null,
        executionDurationMs: Double? = null,
        startUnavailable: Boolean = false,
        execStartedAt: Double? = null,
        execCompletedAt: Double? = null,
    ) = ChatToolCall(
        id = "t", name = "CodexBash", state = state, input = null, createdAt = createdAt,
        startedAt = startedAt, completedAt = completedAt,
        executionDurationMs = executionDurationMs, startUnavailable = startUnavailable,
        execStartedAt = execStartedAt, execCompletedAt = execCompletedAt,
        description = null,
    )

    @Test
    fun `a finished tool is its start to its end`() {
        assertEquals(18_400L, toolDurationMs(tool(ToolState.COMPLETED, startedAt = 1_000.0, completedAt = 19_400.0), nowMs = 99))
        // No start recorded: the creation time stands in, as on the web.
        assertEquals(9_000L, toolDurationMs(tool(ToolState.COMPLETED, completedAt = 10_000.0), nowMs = 99))
    }

    @Test
    fun `both ends of the exec pair win over the outer times`() {
        assertEquals(
            5_000L,
            toolDurationMs(
                tool(ToolState.COMPLETED, startedAt = 1_000.0, completedAt = 19_400.0, execStartedAt = 6_000.0, execCompletedAt = 11_000.0),
                nowMs = 99,
            ),
        )
        // Only one end of the pair known: the outer times are used.
        assertEquals(
            18_400L,
            toolDurationMs(tool(ToolState.COMPLETED, startedAt = 1_000.0, completedAt = 19_400.0, execStartedAt = 6_000.0), nowMs = 99),
        )
    }

    @Test
    fun `a running tool counts from its start to now`() {
        assertEquals(7_500L, toolDurationMs(tool(ToolState.RUNNING, createdAt = 1_000, startedAt = 2_500.0), nowMs = 10_000))
        assertEquals(9_000L, toolDurationMs(tool(ToolState.RUNNING, createdAt = 1_000), nowMs = 10_000))
        // Never negative.
        assertEquals(0L, toolDurationMs(tool(ToolState.RUNNING, startedAt = 20_000.0), nowMs = 10_000))
    }

    @Test
    fun `a pending tool has no duration, an end before its start none either`() {
        assertNull(toolDurationMs(tool(ToolState.PENDING, startedAt = 1_000.0), nowMs = 10_000))
        assertNull(toolDurationMs(tool(ToolState.ERROR, startedAt = 19_400.0, completedAt = 1_000.0), nowMs = 10_000))
    }

    @Test
    fun `under a minute a tenth of a second, then the parts there are`() {
        assertEquals("18.4s", formatToolDuration(18_400))
        assertEquals("0.0s", formatToolDuration(0))
        assertEquals("59.9s", formatToolDuration(59_940))
        // 59.95s is 59.9500…002 as a double: up, as JavaScript's `toFixed` rounds it too.
        assertEquals("60.0s", formatToolDuration(59_950))
        assertEquals("1m", formatToolDuration(60_000))
        // A whole second is rounded to first.
        assertEquals("1m 1s", formatToolDuration(60_500))
        assertEquals("1h 2m 3s", formatToolDuration(((1 * 3_600) + (2 * 60) + 3) * 1_000L))
        assertEquals("2h 5s", formatToolDuration(((2 * 3_600) + 5) * 1_000L))
    }

    @Test
    fun `a codex command's own duration wins over every clock it arrived on`() {
        // Web `toolDurationMs`: the validated native duration first, whatever the
        // hub's receive times or the exec pair would subtract.
        assertEquals(
            2_000L,
            toolDurationMs(
                tool(
                    ToolState.COMPLETED,
                    createdAt = 1_000,
                    completedAt = 90_000.0,
                    executionDurationMs = 2_000.0,
                    execStartedAt = 5_000.0,
                    execCompletedAt = 6_000.0,
                ),
                nowMs = 99,
            ),
        )
        // A fractional record rounds to whole milliseconds, as the card prints.
        assertEquals(
            1_235L,
            toolDurationMs(tool(ToolState.COMPLETED, completedAt = 9_000.0, executionDurationMs = 1_234.6), nowMs = 99),
        )
        // A failed command is still a command with a duration.
        assertEquals(
            700L,
            toolDurationMs(tool(ToolState.ERROR, completedAt = 9_000.0, executionDurationMs = 700.0), nowMs = 99),
        )
    }

    @Test
    fun `a result-only command whose start was never seen shows no duration`() {
        // Web `startUnavailable`: subtracting its creation time from its end would
        // be a made-up span — the card says nothing rather than that.
        assertNull(
            toolDurationMs(
                tool(ToolState.COMPLETED, createdAt = 1_000, completedAt = 90_000.0, startUnavailable = true),
                nowMs = 99,
            ),
        )
        // Its own duration is still its own: a record that carries one shows it.
        assertEquals(
            1_500L,
            toolDurationMs(
                tool(ToolState.COMPLETED, completedAt = 90_000.0, executionDurationMs = 1_500.0, startUnavailable = true),
                nowMs = 99,
            ),
        )
        // Running with no start to count from: nothing to count either.
        assertNull(toolDurationMs(tool(ToolState.RUNNING, startUnavailable = true), nowMs = 10_000))
    }

    @Test
    fun `the group's header keeps assuming every member started`() {
        // The group header is the span from the earliest start to the latest end
        // and keeps its assumption (the web skips a group carrying a
        // `startUnavailable` member; Android's card has one number for the group).
        val tools = listOf(
            ToolCallBlock(
                id = "a", localId = null, createdAt = 1_000, invokedAt = null,
                tool = tool(ToolState.COMPLETED, createdAt = 1_000, startedAt = 1_000.0, completedAt = 5_000.0),
                children = emptyList(), meta = null,
            ),
            ToolCallBlock(
                id = "b", localId = null, createdAt = 2_000, invokedAt = null,
                tool = tool(ToolState.COMPLETED, createdAt = 2_000, startedAt = 2_000.0, completedAt = 4_000.0, startUnavailable = true),
                children = emptyList(), meta = null,
            ),
        )
        assertEquals(4_000L, toolGroupTimingMs(tools, nowMs = 99_000))
    }
}
