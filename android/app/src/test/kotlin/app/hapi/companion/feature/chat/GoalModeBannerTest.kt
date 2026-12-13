package app.hapi.companion.feature.chat

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import app.hapi.protocol.chat.AgentEvent
import app.hapi.protocol.chat.NormalizedMessage
import app.hapi.protocol.chat.ThreadGoal
import app.hapi.protocol.chat.ThreadGoalStatus
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * The goal-mode banner's rule (web `useGoalModeTransitionBanner`, ported as [goalModeBanner]) and
 * its timer ([GoalBannerState]).
 */
class GoalModeBannerTest {
    private fun goal(status: String = ThreadGoalStatus.ACTIVE, tokens: Double = 0.0) =
        ThreadGoal(threadId = "thread-42", objective = "Ship the pagination fix", status = status, tokensUsed = tokens)

    private val fix = GoalBanner(GoalBannerKind.ENTERED, "Ship the pagination fix")

    @Test
    fun `the first look only records where things stand`() {
        assertNull(goalModeBanner(before = null, seen = false, goal = goal()))
        assertNull(goalModeBanner(before = null, seen = false, goal = null))
        assertNull(goalModeBanner(before = goal(), seen = false, goal = null))
    }

    @Test
    fun `none to a goal is entered, naming it`() {
        assertEquals(fix, goalModeBanner(before = null, seen = true, goal = goal()))
    }

    @Test
    fun `a goal to none is exited, naming the one that was there`() {
        assertEquals(GoalBanner(GoalBannerKind.EXITED, "Ship the pagination fix"), goalModeBanner(before = goal(), seen = true, goal = null))
    }

    @Test
    fun `a goal that completes or gets blocked is cleared, from a status that was neither`() {
        for (status in listOf(ThreadGoalStatus.COMPLETE, ThreadGoalStatus.BLOCKED)) {
            assertEquals(GoalBanner(GoalBannerKind.CLEARED, "Ship the pagination fix"), goalModeBanner(goal(), true, goal(status)))
            assertEquals(GoalBanner(GoalBannerKind.CLEARED, "Ship the pagination fix"), goalModeBanner(goal(ThreadGoalStatus.PAUSED), true, goal(status)))
        }
        assertNull(goalModeBanner(goal(ThreadGoalStatus.COMPLETE), true, goal(ThreadGoalStatus.BLOCKED)))
        assertNull(goalModeBanner(goal(ThreadGoalStatus.COMPLETE), true, goal(ThreadGoalStatus.ACTIVE)))
    }

    @Test
    fun `changes of content alone say nothing`() {
        assertNull(goalModeBanner(goal(tokens = 1.0), true, goal(tokens = 2.0)))
        assertNull(goalModeBanner(goal(ThreadGoalStatus.ACTIVE), true, goal(ThreadGoalStatus.PAUSED)))
        assertNull(goalModeBanner(goal(ThreadGoalStatus.ACTIVE), true, goal(ThreadGoalStatus.ACTIVE)))
        assertNull(goalModeBanner(null, true, null))
    }

    private fun event(id: String, type: String) =
        NormalizedMessage.Event(id = id, localId = null, createdAt = 1, event = AgentEvent.of(buildJsonObject { put("type", type) }))

    @Test
    fun `the goal events are told by their type, in order, and other events are not theirs`() {
        val messages = listOf(
            event("m-1", "ready"),
            event("g-1", "thread-goal-updated"),
            event("m-2", "message"),
            event("g-2", "thread-goal-cleared"),
            event("m-3", "title-changed"),
        )
        assertEquals(listOf("g-1", "g-2"), goalEventIds(messages))
        assertEquals(emptyList<String>(), goalEventIds(emptyList()))
    }

    @Test
    fun `the banner stays five seconds unless it is closed, and a new one takes the old one's place and time`() = runTest {
        val state = GoalBannerState(backgroundScope)
        assertNull(state.banner.value)

        state.show(fix)
        assertEquals(fix, state.banner.value)
        advanceTimeBy(GOAL_BANNER_AUTO_DISMISS_MS - 1)
        runCurrent()
        assertEquals(fix, state.banner.value)
        advanceTimeBy(1)
        runCurrent()
        assertNull(state.banner.value)

        val exited = GoalBanner(GoalBannerKind.EXITED, "Ship the pagination fix")
        val cleared = GoalBanner(GoalBannerKind.CLEARED, "Ship the pagination fix")
        state.show(exited)
        state.show(cleared)
        assertEquals(cleared, state.banner.value)
        advanceTimeBy(GOAL_BANNER_AUTO_DISMISS_MS - 1)
        runCurrent()
        assertEquals(cleared, state.banner.value, "the first one's timer must not take the second one down")

        state.dismiss()
        assertNull(state.banner.value)
        advanceTimeBy(GOAL_BANNER_AUTO_DISMISS_MS * 10)
        runCurrent()
        assertNull(state.banner.value)
    }
}
