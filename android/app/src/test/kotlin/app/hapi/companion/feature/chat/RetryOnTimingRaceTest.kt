package app.hapi.companion.feature.chat

import org.junit.ComparisonFailure
import org.junit.runner.Description
import org.junit.runners.model.Statement
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

/**
 * What the retry rule retries, and what it lets stand: a scheduler's word on a race is worth
 * a fresh attempt, a verdict about the behaviour is not — and an attempt after the first
 * starts from the fixture the test had before the first, or it is no evidence at all.
 */
class RetryOnTimingRaceTest {

    /** A test body that fails as scripted, one entry per attempt (the last entry repeats). */
    private class Scripted(vararg failures: AssertionError?) : Statement() {
        private val script = failures.toList()
        var runs = 0
            private set

        override fun evaluate() {
            val failure = script[runs.coerceAtMost(script.lastIndex)]
            runs += 1
            failure?.let { throw it }
        }
    }

    private fun run(rule: RetryOnTimingRace, body: Statement) {
        rule.apply(body, Description.createTestDescription(ChatViewModelOutboxTest::class.java, "attempted"))
            .evaluate()
    }

    /** `runTest`'s own timeout, which the library keeps `internal`: made the way it makes it. */
    private fun runTestTimeout(): AssertionError =
        Class.forName("kotlinx.coroutines.test.UncompletedCoroutinesError")
            .getConstructor(String::class.java)
            .newInstance("After waiting for 1m, the test body did not run to completion")
            as AssertionError

    @Test
    fun `a runTest timeout is retried, with a fresh scope`() {
        val body = Scripted(runTestTimeout(), runTestTimeout(), null)
        run(RetryOnTimingRace(), body)
        assertEquals(3, body.runs)
    }

    @Test
    fun `a verdict worded differently on a race is retried`() {
        val body = Scripted(ComparisonFailure("local id", "local-1", "local-3"), null)
        run(RetryOnTimingRace(), body)
        assertEquals(2, body.runs)
    }

    @Test
    fun `an assertion about the behaviour stands on its first attempt`() {
        val body = Scripted(AssertionError("nothing is posted while the hub is being asked"), null)
        val error = assertFailsWith<AssertionError> { run(RetryOnTimingRace(maxAttempts = 5), body) }
        assertEquals("nothing is posted while the hub is being asked", error.message)
        assertEquals(1, body.runs, "the behaviour differs: no attempt can make that evidence")
    }

    @Test
    fun `five attempts, then the timing failure stands`() {
        val body = Scripted(runTestTimeout())
        assertFailsWith<AssertionError> { run(RetryOnTimingRace(maxAttempts = 5), body) }
        assertEquals(5, body.runs)
    }

    @Test
    fun `the fixture is put back before every attempt but the first`() {
        var restarts = 0
        var runsAtRestart = ArrayList<Int>()
        lateinit var body: Scripted
        body = Scripted(runTestTimeout(), runTestTimeout(), null)
        val rule = RetryOnTimingRace(maxAttempts = 5) {
            restarts += 1
            runsAtRestart += body.runs
        }
        run(rule, body)
        assertEquals(2, restarts, "two attempts after the first, two restarts")
        assertEquals(listOf(1, 2), runsAtRestart, "never before the first attempt, always before an attempt")
    }
}
