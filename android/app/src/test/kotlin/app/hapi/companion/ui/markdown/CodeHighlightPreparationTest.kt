package app.hapi.companion.ui.markdown

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

@OptIn(ExperimentalCoroutinesApi::class)
class CodeHighlightPreparationTest {
    @Test fun `duplicate rows share work and cancelled queued rows never consume a worker`() = runTest {
        val cache = mutableMapOf<String, String>()
        val started = mutableListOf<String>()
        val gates = mapOf("same" to CompletableDeferred<Unit>(), "other" to CompletableDeferred<Unit>())
        val preparation = CodeHighlightPreparation(StandardTestDispatcher(testScheduler), 2, cache::get, { k, v -> cache[k] = v }) { key ->
            started += key
            gates.getValue(key).await()
            "colours for $key"
        }
        val head = async { preparation.get("same") }
        val followers = List(20) { async { preparation.get("same") } }
        val other = async { preparation.get("other") }
        val scrolledAway = async { preparation.get("abandoned") }
        runCurrent()
        assertEquals(listOf("same", "other"), started)
        scrolledAway.cancelAndJoin()
        gates.values.forEach { it.complete(Unit) }
        assertEquals("colours for same", head.await())
        assertEquals(List(20) { "colours for same" }, followers.map { it.await() })
        assertEquals("colours for other", other.await())
        assertEquals(listOf("same", "other"), started)
    }

    @Test fun `cancellation while running cannot strand another card waiting for the same source`() = runTest {
        val cache = mutableMapOf<String, String>()
        var attempts = 0
        val hold = CompletableDeferred<Unit>()
        val preparation = CodeHighlightPreparation(StandardTestDispatcher(testScheduler), 1, cache::get, { k, v -> cache[k] = v }) { key ->
            if (++attempts == 1) hold.await()
            "colours for $key"
        }
        val leaving = async { preparation.get("source") }
        val staying = async { preparation.get("source") }
        runCurrent()
        assertEquals(1, attempts)
        leaving.cancelAndJoin()
        assertEquals("colours for source", staying.await())
        assertEquals(2, attempts)
        assertEquals("colours for source", preparation.get("source"))
        assertEquals(2, attempts)
    }
}
