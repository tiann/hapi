package app.hapi.protocol.wire

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * What the chat shows of the hub's record of a model error and of a bridge
 * (web `components/ModelErrorBanner.tsx` helpers), and the bridge endpoint's
 * envelope.
 */
class ModelErrorBridgeTest {

    private fun error(
        eventId: String = "ev-1",
        transient: Boolean = true,
        bridgedForEventId: String? = null,
        retriedAndFailed: Boolean? = null,
        supersededByUserTurn: Boolean? = null,
        bridgeable: Boolean? = null,
        acknowledgedAt: Long? = null,
    ) = SessionMetadata(path = "/repo", host = "devbox", lastModelError = LastModelError(eventId = eventId, kind = "overloaded", transient = transient, rawSnippet = "x", atTs = 1, priorAssistantClaimsDone = false, bridgedForEventId = bridgedForEventId, retriedAndFailed = retriedAndFailed, supersededByUserTurn = supersededByUserTurn, bridgeable = bridgeable, acknowledgedAt = acknowledgedAt))

    @Test
    fun `the record is shown until acknowledged, and named by how it stands`() {
        assertNull(null.modelErrorShown())
        assertNull(error(acknowledgedAt = 5).modelErrorShown())
        assertEquals(LastModelError.State.UNRECOVERED, error().modelErrorUiState)
        assertEquals(LastModelError.State.BRIDGE_FAILED, error(retriedAndFailed = true).modelErrorUiState)
        assertEquals(LastModelError.State.RECOVERED, error(bridgedForEventId = "ev-1").modelErrorUiState)
        // Acknowledged outranks the rest.
        assertEquals(null, error(acknowledgedAt = 5, retriedAndFailed = true).modelErrorUiState)
    }

    @Test
    fun `the bridge word shows for an unrecovered transient error that may be bridged and was not superseded`() {
        assertTrue(error().canShowModelErrorBridge())
        assertFalse(error(transient = false).canShowModelErrorBridge())
        assertFalse(error(bridgeable = false).canShowModelErrorBridge())
        assertFalse(error(supersededByUserTurn = true).canShowModelErrorBridge())
        assertFalse(error(retriedAndFailed = true).canShowModelErrorBridge())
        assertFalse(error(bridgedForEventId = "ev-1").canShowModelErrorBridge())
        assertFalse(error(acknowledgedAt = 5).canShowModelErrorBridge())
        assertFalse((null as SessionMetadata?).canShowModelErrorBridge())
    }

    @Test
    fun `a bridge settles until the metadata records how it went or moves on`() {
        assertTrue(error().isModelErrorBridgeSettling("ev-1"))
        assertFalse(error().isModelErrorBridgeSettling("ev-other"))
        assertFalse(error().isModelErrorBridgeSettling(null))
        assertFalse(error(bridgedForEventId = "ev-1").isModelErrorBridgeSettling("ev-1"))
        assertFalse(error(retriedAndFailed = true).isModelErrorBridgeSettling("ev-1"))
        assertFalse(error(supersededByUserTurn = true).isModelErrorBridgeSettling("ev-1"))
        assertFalse(error(acknowledgedAt = 5).isModelErrorBridgeSettling("ev-1"))
        assertFalse((null as SessionMetadata?).isModelErrorBridgeSettling("ev-1"))
    }

    @Test
    fun `the pending latch holds only while the session is active and the bridge is still settling`() {
        assertTrue(shouldKeepPendingBridge(sessionActive = true, settling = true))
        assertFalse(shouldKeepPendingBridge(sessionActive = false, settling = true))
        assertFalse(shouldKeepPendingBridge(sessionActive = true, settling = false))
        assertFalse(shouldKeepPendingBridge(sessionActive = true, settling = true, aborted = true))
    }

    @Test
    fun `a bridge failure is said while the error it was asked for is the one on record`() {
        assertEquals("cli_refused", visibleBridgeFailureReason(ModelErrorBridgeFailure("ev-1", "cli_refused"), "ev-1"))
        assertNull(visibleBridgeFailureReason(ModelErrorBridgeFailure("ev-1", "cli_refused"), "ev-2"))
        assertNull(visibleBridgeFailureReason(ModelErrorBridgeFailure("ev-1", "cli_refused"), null))
        assertNull(visibleBridgeFailureReason(null, "ev-1"))
    }

    @Test
    fun `the envelope is read only where ok is a JSON boolean`() {
        assertEquals(ModelErrorBridgeResponse(ok = true), ModelErrorBridgeResponse.parse("""{"ok":true}"""))
        assertEquals(ModelErrorBridgeResponse(ok = false, reason = "not_bridgeable"), ModelErrorBridgeResponse.parse("""{"ok":false,"reason":"not_bridgeable"}"""))
        assertNull(ModelErrorBridgeResponse.parse("""{"error":"session_inactive"}"""))
        assertNull(ModelErrorBridgeResponse.parse("""{"ok":"true"}"""))
        assertNull(ModelErrorBridgeResponse.parse("<html>gateway</html>"))
        assertNull(ModelErrorBridgeResponse.parse(""))
    }
}
