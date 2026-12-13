package app.hapi.companion.ui.markdown

import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext

/** A pair of cards rendering the same source shares work without giving workers their own lifetime. */
internal class CodeHighlightPreparation<Key : Any, Value : Any>(
    private val dispatcher: CoroutineDispatcher,
    parallelism: Int,
    private val cached: (Key) -> Value?,
    private val publish: (Key, Value) -> Unit,
    private val compute: suspend (Key) -> Value,
) {
    private class Slot {
        val mutex = Mutex()
        var users = 0
    }

    private val slots = HashMap<Key, Slot>()
    private val workers = Semaphore(parallelism)

    suspend fun get(key: Key): Value {
        cached(key)?.let { return it }
        val slot = synchronized(slots) { slots.getOrPut(key, ::Slot).also { it.users++ } }
        return try {
            // Other readers of the same prefix wait outside the global worker budget.
            slot.mutex.withLock {
                cached(key) ?: workers.withPermit {
                    withContext(dispatcher) {
                        // Publish here so a reader leaving composition just after a CPU-bound
                        // task starts does not discard a result that another reader can use.
                        cached(key) ?: compute(key).also { publish(key, it) }
                    }
                }
            }
        } finally {
            synchronized(slots) {
                if (--slot.users == 0) slots.remove(key)
            }
        }
    }
}
