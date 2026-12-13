package app.hapi.companion.feature.sessions

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

/**
 * Runs [work] in [scope] (the view-model's scope) and awaits its result on the
 * caller's coroutine (the dialog's). If the dialog leaves composition while the
 * request is in flight, the caller stops awaiting, while [work] keeps running
 * on [scope] so the store settles its optimistic write cleanly and never leaks
 * an uncaught exception into [scope].
 */
internal suspend fun <T> runOnScope(scope: CoroutineScope, work: suspend () -> T): T {
    val done = CompletableDeferred<Result<T>>()
    val job = scope.launch {
        done.complete(
            try {
                Result.success(work())
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                Result.failure(error)
            },
        )
    }
    job.invokeOnCompletion { cause ->
        if (!done.isCompleted) {
            done.cancel(CancellationException("request scope ended", cause))
        }
    }
    return done.await().getOrThrow()
}
