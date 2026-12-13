package app.hapi.protocol.catalog

import app.hapi.protocol.wire.SessionMetadata
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Catalog data pinned against `shared/src/modes.ts`, `shared/src/copilotModes.ts`
 * and `shared/src/flavors.ts`.
 *
 * TODO(K6): once track K lands `shared/fixtures/catalogs/modes.json`
 * (generated from `shared/src/modes.ts`), replace these hardcoded
 * expectations with assertions against that file so catalog drift turns this
 * suite red automatically.
 */
class CatalogTest {

    @Test
    fun `permission mode ids follow PERMISSION_MODES declaration order`() {
        assertEquals(
            listOf(
                "default", "acceptEdits", "auto", "bypassPermissions", "plan",
                "ask", "debug", "autoReview", "read-only", "safe-yolo", "yolo",
                "request-review", "always-proceed",
            ),
            PermissionMode.entries.map { it.wireId }
        )
    }

    @Test
    fun `labels and tones match modes-ts`() {
        assertEquals("Yolo", PermissionMode.BypassPermissions.label)
        assertEquals(PermissionModeTone.Danger, PermissionMode.BypassPermissions.tone)
        assertEquals("Plan Mode", PermissionMode.Plan.label)
        assertEquals(PermissionModeTone.Info, PermissionMode.Plan.tone)
        assertEquals("Accept Edits", PermissionMode.AcceptEdits.label)
        assertEquals(PermissionModeTone.Warning, PermissionMode.AcceptEdits.tone)
        assertEquals("Auto", PermissionMode.AutoReview.label)
        assertEquals("Read Only", PermissionMode.ReadOnly.label)
        assertEquals(PermissionModeTone.Neutral, PermissionMode.Default.tone)
        assertEquals(PermissionModeTone.Danger, PermissionMode.AlwaysProceed.tone)
    }

    @Test
    fun `per-flavor mode lists match getPermissionModesForFlavor`() {
        assertEquals(
            listOf("default", "acceptEdits", "auto", "bypassPermissions", "plan"),
            PermissionModes.forFlavor("claude").map { it.wireId }
        )
        assertEquals(
            listOf("default", "read-only", "autoReview", "yolo"),
            PermissionModes.forFlavor("codex").map { it.wireId }
        )
        assertEquals(
            listOf("default", "read-only", "safe-yolo", "yolo"),
            PermissionModes.forFlavor("gemini").map { it.wireId }
        )
        // kimi/copilot share the gemini list.
        assertEquals(PermissionModes.forFlavor("gemini"), PermissionModes.forFlavor("kimi"))
        assertEquals(PermissionModes.forFlavor("gemini"), PermissionModes.forFlavor("copilot"))
        assertEquals(
            listOf("default", "read-only", "safe-yolo", "yolo"),
            PermissionModes.forFlavor("dsh").map { it.wireId }
        )
        // Hermes's ACP mode axis is edit-approval only — no read-only mode.
        assertEquals(
            listOf("default", "safe-yolo", "yolo"),
            PermissionModes.forFlavor("hermes").map { it.wireId }
        )
        // Berry maps the modes onto its native sandbox axis (read-only offered).
        assertEquals(
            listOf("default", "read-only", "safe-yolo", "yolo"),
            PermissionModes.forFlavor("berry").map { it.wireId }
        )
        // ZCode maps onto the bridge's ZCODE_ACP_MODE axis (default→build,
        // read-only→plan, safe-yolo→guarded, yolo→yolo).
        assertEquals(
            listOf("default", "read-only", "safe-yolo", "yolo"),
            PermissionModes.forFlavor("zcode").map { it.wireId }
        )
        assertEquals(
            listOf("default", "auto", "plan", "bypassPermissions"),
            PermissionModes.forFlavor("grok").map { it.wireId }
        )
        assertEquals(
            listOf("default", "plan", "yolo"),
            PermissionModes.forFlavor("opencode").map { it.wireId }
        )
        assertEquals(
            listOf("request-review", "acceptEdits", "plan", "always-proceed"),
            PermissionModes.forFlavor("agy").map { it.wireId }
        )
        assertEquals(
            listOf("default", "plan", "ask", "debug", "autoReview", "yolo"),
            PermissionModes.forFlavor("cursor").map { it.wireId }
        )
        // Pi has no runtime permission switching.
        assertTrue(PermissionModes.forFlavor("pi").isEmpty())
        // Unknown / null flavors fall back to the Claude list.
        assertEquals(PermissionModes.CLAUDE, PermissionModes.forFlavor(null))
        assertEquals(PermissionModes.CLAUDE, PermissionModes.forFlavor("mystery-agent"))
    }

    @Test
    fun `mode allowance mirrors isPermissionModeAllowedForFlavor`() {
        assertTrue(PermissionModes.isAllowedForFlavor(PermissionMode.Plan, "claude"))
        assertFalse(PermissionModes.isAllowedForFlavor(PermissionMode.AcceptEdits, "codex"))
        assertFalse(PermissionModes.isAllowedForFlavor(PermissionMode.Yolo, "pi"))
    }

    @Test
    fun `agent flavors match AGENT_FLAVORS and CREATABLE excludes gemini`() {
        assertEquals(
            listOf(
                "agy", "berry", "claude", "codex", "dsh", "copilot", "cursor",
                "gemini", "grok", "hermes", "kimi", "opencode", "pi", "zcode",
            ),
            AgentFlavor.KNOWN.map { it.id }
        )
        assertFalse(AgentFlavor.CREATABLE.contains(AgentFlavor.Gemini))
        assertEquals(AgentFlavor.KNOWN.size - 1, AgentFlavor.CREATABLE.size)
        assertEquals(AgentFlavor.Claude, AgentFlavor.from("claude"))
        assertEquals(AgentFlavor.Zcode, AgentFlavor.from("zcode"))
        assertEquals(AgentFlavor.Other("newagent"), AgentFlavor.from("newagent"))
        assertNull(AgentFlavor.from(null))
        assertTrue(AgentFlavor.isKnown("pi"))
        assertFalse(AgentFlavor.isKnown("newagent"))
    }

    @Test
    fun `flavor capabilities and labels match flavors-ts`() {
        assertTrue(Flavors.supportsEffort("claude"))
        assertTrue(Flavors.supportsEffort("grok"))
        assertTrue(Flavors.supportsEffort("pi"))
        assertFalse(Flavors.supportsEffort("codex"))
        assertFalse(Flavors.supportsEffort(null))
        // Every known flavor supports model change except berry — its only
        // model lever is the spawn-time BERRY_AGENT_MODEL env, so it
        // advertises no runtime switching.
        assertTrue(AgentFlavor.KNOWN.all { it == AgentFlavor.Berry || Flavors.supportsModelChange(it.id) })
        assertTrue(Flavors.supportsModelChange("dsh"))
        assertFalse(Flavors.supportsModelChange("berry"))
        assertFalse(Flavors.supportsModelChange("unknown"))
        assertEquals("Antigravity", Flavors.label("agy"))
        assertEquals("Grok Build", Flavors.label("grok"))
        assertEquals("OpenCode", Flavors.label("opencode"))
        assertEquals("DeepSeek Harness", Flavors.label("dsh"))
        assertEquals("Hermes", Flavors.label("hermes"))
        assertEquals("Berry Agent", Flavors.label("berry"))
        assertEquals("ZCode", Flavors.label("zcode"))
        assertEquals("Unknown", Flavors.label("mystery"))
        assertTrue(Flavors.isCodexFamily("copilot"))
        assertFalse(Flavors.isCodexFamily("claude"))
        assertFalse(Flavors.isCodexFamily("cursor"))
        assertFalse(Flavors.isCodexFamily("pi"))
    }

    @Test
    fun `collaboration and copilot agent modes match the ts catalogs`() {
        assertEquals(listOf("default", "plan"), CodexCollaborationMode.entries.map { it.wireId })
        assertEquals("Plan", CodexCollaborationMode.Plan.label)

        assertEquals(listOf("interactive", "plan", "autopilot"), CopilotAgentMode.entries.map { it.wireId })
        assertEquals("Autopilot", CopilotAgentMode.Autopilot.label)
        // Legacy 'fleet' (and anything invalid) coerces to Interactive.
        assertEquals(CopilotAgentMode.Interactive, CopilotAgentMode.normalize("fleet"))
        assertEquals(CopilotAgentMode.Interactive, CopilotAgentMode.normalize("nonsense"))
        assertEquals(CopilotAgentMode.Interactive, CopilotAgentMode.normalize(null))
        assertEquals(CopilotAgentMode.Plan, CopilotAgentMode.normalize("plan"))
    }

    /** `isSteeringSupportedForSession` and `hasActiveSteeringTurn`. */
    @Test
    fun `steering follows flavors-ts`() {
        val agyAcp = SessionMetadata(path = "/repo", host = "devbox", agyProtocol = "acp")
        val cursorAcp = SessionMetadata(path = "/repo", host = "devbox", cursorSessionProtocol = "acp", cursorSessionId = "c-1")

        // Pi steers while it thinks, whatever its CLI says.
        assertTrue(Flavors.hasActiveSteeringTurn("pi", null, thinking = true, steeringActive = null))
        assertFalse(Flavors.hasActiveSteeringTurn("pi", null, thinking = false, steeringActive = true))
        // The others need their CLI's word that the turn takes it.
        for (flavor in listOf("claude", "codex", "opencode")) {
            assertTrue(Flavors.hasActiveSteeringTurn(flavor, null, thinking = true, steeringActive = true), flavor)
            assertFalse(Flavors.hasActiveSteeringTurn(flavor, null, thinking = true, steeringActive = null), flavor)
        }
        // Aggy and Cursor steer on ACP sessions only.
        assertTrue(Flavors.hasActiveSteeringTurn("agy", agyAcp, thinking = true, steeringActive = true))
        assertFalse(Flavors.hasActiveSteeringTurn("agy", null, thinking = true, steeringActive = true))
        assertTrue(Flavors.hasActiveSteeringTurn("cursor", cursorAcp, thinking = true, steeringActive = true))
        assertFalse(
            Flavors.hasActiveSteeringTurn("cursor", cursorAcp.copy(cursorSessionProtocol = "stream-json"), thinking = true, steeringActive = true),
        )
        // A Cursor session known by its id alone is a legacy one.
        assertFalse(Flavors.hasActiveSteeringTurn("cursor", cursorAcp.copy(cursorSessionProtocol = null), thinking = true, steeringActive = true))
        // Flavours without steering, and one this build does not know.
        for (flavor in listOf("dsh", "copilot", "gemini", "grok", "kimi", "hermes", "berry", "zcode", "some-new-agent", null)) {
            assertFalse(Flavors.hasActiveSteeringTurn(flavor, agyAcp, thinking = true, steeringActive = true), "$flavor")
        }
    }
}
