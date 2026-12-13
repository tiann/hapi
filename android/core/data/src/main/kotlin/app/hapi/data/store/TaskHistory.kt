package app.hapi.data.store

import app.hapi.protocol.wire.SessionTaskRun

/** What the hub said when asked for a session's runs (web `useSessionTaskHistory`). */
sealed interface TaskHistory {
    /** The newest runs first. */
    data class Runs(val runs: List<SessionTaskRun>) : TaskHistory

    /** The hub has the route but could not give them. */
    data class Failed(val cause: Throwable) : TaskHistory

    /** The hub has no history route: nothing behind it could work. */
    data object Unsupported : TaskHistory
}
