package app.hapi.companion.feature.telemetry

import app.hapi.protocol.wire.TelemetryDomain

/**
 * Session-visit instrumentation — the Android port of the web's
 * `chat/sessionVisitTelemetry.ts` semantics (see `shared/src/telemetry.ts`'s
 * ★visit comment):
 *
 * - `hidden ≤ 15min`: the SAME visit; a `session_pause_resume` event splits
 *   it into a pause and a resume leg;
 * - `hidden > 15min`: the visit closes (`session_close` with
 *   `exit = "hidden-timeout"`), and the next foreground with the screen still
 *   alive opens a synthetic `session_open` with
 *   `entry = "resume-after-timeout"` — dwell counts restart, so "how long
 *   did they stay" never systematically misses the background tail on mobile.
 *
 * Pure state machine with an injected clock; the ChatViewModel wires open /
 * close / foreground edges, and the events land in the [TelemetryService]
 * queue through the owner's callback. Fail-silent by contract.
 */
class SessionVisitTracker(
    private val sessionId: String,
    private val now: () -> Long = System::currentTimeMillis,
    private val emit: (VisitEvent) -> Unit = {},
    private val getSeenTail: () -> Boolean? = { null },
) {

    /** One telemetry event to enqueue (the owner maps it onto `capture`). */
    sealed interface VisitEvent {
        val sessionId: String

        data class Open(
            override val sessionId: String,
            val entry: String,
            val fromSessionId: String? = null,
            val navTargetMessageId: String? = null,
        ) : VisitEvent

        data class Close(
            override val sessionId: String,
            val wallDwellMs: Long,
            val visibleDwellMs: Long,
            val exit: String,
            val seenTail: Boolean? = null,
        ) : VisitEvent

        data class PauseResume(
            override val sessionId: String,
            val kind: String,
            val dwellSoFarMs: Long,
        ) : VisitEvent
    }

    private var openedAt: Long? = null
    private var visibleSince: Long? = null
    private var visibleDwellMs = 0L
    private var hiddenAt: Long? = null
    private var emittedPause = false

    val isOpen: Boolean get() = openedAt != null

    /** Web visit constants (`sessionVisitTelemetry.ts`). */
    private companion object {
        const val HIDDEN_TIMEOUT_MS = 15L * 60 * 1000
        val ENTRY = "list-click"
    }

    /**
     * Opens the visit (web `tracker.open`): `session_open` with the entry
     * classification and the previously-open session id.
     */
    fun open(entry: String = ENTRY, fromSessionId: String? = null, navTargetMessageId: String? = null) {
        try {
            if (openedAt != null) return
            val at = now()
            openedAt = at
            visibleSince = at
            visibleDwellMs = 0
            hiddenAt = null
            emittedPause = false
            emit(VisitEvent.Open(sessionId, entry, fromSessionId, navTargetMessageId))
        } catch (_: Exception) {
            // fail-silent
        }
    }

    /**
     * Closes the visit (web `tracker.close`): `session_close` with both dwell
     * clocks and the exit reason; a no-op when not open.
     */
    fun close(exit: String = "navigate-away") {
        try {
            val at = now()
            val opened = openedAt ?: return
            settleVisible(at)
            val closeEvent = VisitEvent.Close(
                sessionId = sessionId,
                wallDwellMs = (at - opened).coerceAtLeast(0),
                visibleDwellMs = visibleDwellMs.coerceAtLeast(0),
                exit = exit,
                seenTail = getSeenTail(),
            )
            openedAt = null
            visibleSince = null
            hiddenAt = null
            visibleDwellMs = 0
            emittedPause = false
            emit(closeEvent)
        } catch (_: Exception) {
            // fail-silent
        }
    }

    /**
     * Foreground/background edge (web `tracker.onVisibleChange`): short hides
     * split the visit with pause/resume legs; a hide past the 15min timeout
     * closes the visit (`hidden-timeout`), and the return opens a synthetic
     * one (`resume-after-timeout`).
     */
    fun onVisibleChange(visible: Boolean) {
        try {
            if (openedAt == null) return
            val at = now()
            if (visible) {
                val hidden = hiddenAt
                hiddenAt = null
                visibleSince = at
                if (hidden == null) return
                if (at - hidden > HIDDEN_TIMEOUT_MS) {
                    // Same-position close + synthetic reopen: the background
                    // tail becomes its own visit.
                    settleVisible(at)
                    emit(
                        VisitEvent.Close(
                            sessionId = sessionId,
                            wallDwellMs = (at - (openedAt ?: at)).coerceAtLeast(0),
                            visibleDwellMs = visibleDwellMs.coerceAtLeast(0),
                            exit = "hidden-timeout",
                            seenTail = getSeenTail(),
                        ),
                    )
                    openedAt = at
                    visibleSince = at
                    visibleDwellMs = 0
                    emittedPause = false
                    emit(VisitEvent.Open(sessionId, entry = "resume-after-timeout"))
                } else if (emittedPause) {
                    emittedPause = false
                    emit(VisitEvent.PauseResume(sessionId, kind = "resume", dwellSoFarMs = visibleDwellMs.coerceAtLeast(0)))
                }
            } else {
                if (hiddenAt != null) return
                settleVisible(at)
                hiddenAt = at
                visibleSince = null
                if (!emittedPause) {
                    emittedPause = true
                    emit(VisitEvent.PauseResume(sessionId, kind = "pause", dwellSoFarMs = visibleDwellMs.coerceAtLeast(0)))
                }
            }
        } catch (_: Exception) {
            // fail-silent
        }
    }

    /** Adds the currently-visible span's dwell to the accumulator. */
    private fun settleVisible(at: Long) {
        val since = visibleSince ?: return
        visibleDwellMs += (at - since).coerceAtLeast(0)
        visibleSince = null
    }
}

/** The domain of every visit event (ux → telemetry_events). */
val VisitEventDomain: TelemetryDomain get() = TelemetryDomain.UX
