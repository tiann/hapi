package app.hapi.companion.feature.chat

import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class ChatManualSyncTest {

    @Test
    fun `manual sync header flags follow active and flavor id gating`() {
        val inactiveCodex = ChatHeaderUi(
            title = "Codex session",
            agentLabel = "codex",
            secondary = null,
            showLabels = true,
            flavor = "codex",
            name = null,
            active = false,
            thinking = false,
            canSyncCodex = true,
            canSyncPi = false,
        )
        assertTrue(inactiveCodex.canSyncCodex)
        assertFalse(inactiveCodex.canSyncPi)

        val inactivePi = inactiveCodex.copy(
            title = "Pi session",
            agentLabel = "pi",
            flavor = "pi",
            canSyncCodex = false,
            canSyncPi = true,
        )
        assertFalse(inactivePi.canSyncCodex)
        assertTrue(inactivePi.canSyncPi)
    }
}
