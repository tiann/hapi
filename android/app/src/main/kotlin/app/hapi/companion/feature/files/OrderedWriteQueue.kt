package app.hapi.companion.feature.files

import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

/**
 * Serializes suspend persistence writes strictly in submission order without
 * leaving an idle worker coroutine alive when no writes are pending.
 */
internal class OrderedWriteQueue(private val scope: CoroutineScope) {
    private val lock = Any()
    private val queue = ArrayDeque<suspend () -> Unit>()
    private var draining = false

    fun enqueue(action: suspend () -> Unit) {
        val startDrain = synchronized(lock) {
            queue.addLast(action)
            if (draining) {
                false
            } else {
                draining = true
                true
            }
        }
        if (startDrain) {
            scope.launch { drain() }
        }
    }

    /** Enqueues [action] and suspends until it finishes in its FIFO turn. */
    suspend fun runOrdered(action: suspend () -> Unit) {
        val done = CompletableDeferred<Unit>()
        enqueue {
            try {
                action()
                done.complete(Unit)
            } catch (e: Throwable) {
                done.completeExceptionally(e)
                throw e
            }
        }
        done.await()
    }

    private suspend fun drain() {
        try {
            while (true) {
                val next = synchronized(lock) {
                    queue.removeFirstOrNull() ?: run {
                        draining = false
                        return
                    }
                }
                next()
            }
        } catch (e: Throwable) {
            val resumeNext = synchronized(lock) {
                if (e is CancellationException) {
                    queue.clear()
                    draining = false
                    false
                } else if (queue.isEmpty()) {
                    draining = false
                    false
                } else {
                    true
                }
            }
            if (resumeNext) {
                scope.launch { drain() }
            }
            throw e
        }
    }
}
