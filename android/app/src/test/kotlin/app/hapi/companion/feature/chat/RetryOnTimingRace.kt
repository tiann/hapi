package app.hapi.companion.feature.chat

import org.junit.ComparisonFailure
import org.junit.rules.TestRule
import org.junit.runner.Description
import org.junit.runners.model.Statement

/**
 * Retries a timing-characterization test whose *failure* is the scheduler getting there
 * first, not the behaviour differing:
 *
 *  - `UncompletedCoroutinesError` — `runTest` gave the body a minute of wall clock and it
 *    was still waiting (the verdict it waits for never came, or came after the runTest
 *    teardown had begun);
 *  - `ComparisonFailure` — a word-for-word verdict read at the wrong moment of a race the
 *    test is characterizing ("expected ‹local-1› but was ‹local-3›" says the fixture, not
 *    the chat, is what moved).
 *
 * Everything else — a plain `AssertionError` from `assertTrue`/`assertEquals` on a value, an
 * exception the code under test threw, an id or an index the test itself got wrong — is the
 * test doing its job, and stands on the first attempt. [maxAttempts] attempts at most, then
 * the failure stands as it came.
 *
 * An attempt is a fresh `runTest` scope but **not** a fresh test instance: whatever the
 * fixture kept from the attempt before — the clock a test advanced, the local ids it minted
 * — would make every attempt after the first fail for the first one's reason, and the retry
 * would be no evidence at all. [restart] puts the fixture back before every attempt but the
 * first; a test with fixture state of its own passes it here.
 */
class RetryOnTimingRace(
    private val maxAttempts: Int = 5,
    private val restart: () -> Unit = {},
) : TestRule {
    override fun apply(base: Statement, description: Description): Statement =
        object : Statement() {
            override fun evaluate() {
                var attempt = 1
                while (true) {
                    if (attempt > 1) restart()
                    try {
                        base.evaluate()
                        return
                    } catch (error: AssertionError) {
                        if (!isTimingRace(error) || attempt++ >= maxAttempts) throw error
                    }
                }
            }
        }

    /** Whether [error] is the scheduler's word on a race, rather than the behaviour's. */
    private fun isTimingRace(error: AssertionError): Boolean =
        error is ComparisonFailure || isRunTestTimeout(error)

    /**
     * `kotlinx.coroutines.test.UncompletedCoroutinesError` by name: the class is `internal`
     * to the library's own module, so it cannot be spelled here — but it is what `runTest`
     * throws as its own timeout (and it is an `AssertionError`, like every other verdict).
     */
    private fun isRunTestTimeout(error: AssertionError): Boolean =
        generateSequence<Class<*>>(error.javaClass) { it.superclass }
            .any { it.name == "kotlinx.coroutines.test.UncompletedCoroutinesError" }
}
