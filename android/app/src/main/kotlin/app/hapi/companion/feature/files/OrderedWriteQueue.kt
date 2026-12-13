package app.hapi.companion.feature.files

import android.util.Log
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

/**
 * Serializes suspend persistence writes strictly in submission order without
 * leaving an idle worker coroutine alive when no writes are pending.
 *
 * A failing action never fails the drain coroutine (see [drain]): it runs as a
 * plain `launch` in the caller's scope, and the ViewModel scopes that use this
 * queue have no `CoroutineExceptionHandler`, so an exception escaping it would
 * kill the process.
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
        while (true) {
            val next = synchronized(lock) {
                queue.removeFirstOrNull() ?: run {
                    draining = false
                    return
                }
            }
            try {
                next()
            } catch (e: CancellationException) {
                // The scope is gone: nothing queued behind this can still run.
                synchronized(lock) {
                    queue.clear()
                    draining = false
                }
                throw e
            } catch (e: Throwable) {
                // `runOrdered` has already handed this failure to its caller and
                // every `enqueue` caller catches for itself. What must not happen
                // is this coroutine failing too — it is a plain `launch` in the
                // ViewModel scope, which has no exception handler, so an escaping
                // exception kills the process — or the writes queued behind the
                // failed one being dropped with it.
                Log.w(TAG, "Queued write failed; continuing with the rest", e)
            }
        }
    }

    private companion object {
        const val TAG = "OrderedWriteQueue"
    }
}
