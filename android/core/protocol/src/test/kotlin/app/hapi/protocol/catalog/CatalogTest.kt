package app.hapi.protocol.catalog

import app.hapi.protocol.wire.CodexModelsResponse
import app.hapi.protocol.wire.HapiJson

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Catalog data pinned against `shared/src/modes.ts`, `shared/src/copilotModes.ts`
 * and `shared/src/flavors.ts`.
 *
 * [GeneratedModesCatalogTest] additionally pins this port to the generated
 * catalog `shared/fixtures/catalogs/modes.json`, so catalog drift turns CI red.
 */
class CatalogTest {

    @Test
    fun `DCL distinguishes omitted legacy catalog from empty or unrecognized native modes`() {
        val response = HapiJson.decodeFromString<CodexModelsResponse>(
            """{"success":true,"permissionModes":[
                {"id":"ask","displayName":"Confirm","description":"Confirm first","isDefault":false},
                {"id":"auto","displayName":"Auto","description":"","isDefault":true},
                {"id":"yolo","displayName":"Legacy","description":"","isDefault":false}
            ]}""",
        )
        val modes = DclPermissions.resolve(response.permissionModes)
        assertEquals(listOf("ask", "auto"), modes.map { it.id })
        assertEquals("auto", DclPermissions.defaultId(modes))
        assertEquals("Confirm first", modes.first().description)
        assertTrue(DclPermissions.resolve(emptyList()).isEmpty())
        assertTrue(DclPermissions.resolve(response.permissionModes?.takeLast(1)).isEmpty())
        assertEquals(listOf("default", "read-only", "yolo"), DclPermissions.resolve(null).map { it.id })
        assertEquals("default", DclPermissions.defaultId(DclPermissions.legacy))
    }

    @Test
    fun `permission mode ids follow PERMISSION_MODES declaration order`() {
        assertEquals(
            listOf(
                "default", "acceptEdits", "auto", "bypassPermissions", "plan",
                "ask", "debug", "autoReview", "read-only", "safe-yolo", "yolo",
                "request-review", "always-proceed", "accept-edits", "dont-ask", "bypass",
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
            listOf("agy", "claude", "codex", "dcl", "dsh", "copilot", "cursor", "gemini", "grok", "kimi", "opencode", "pi"),
            AgentFlavor.KNOWN.map { it.id }
        )
        assertFalse(AgentFlavor.CREATABLE.contains(AgentFlavor.Gemini))
        assertEquals(AgentFlavor.KNOWN.size - 1, AgentFlavor.CREATABLE.size)
        assertEquals(AgentFlavor.Claude, AgentFlavor.from("claude"))
        assertEquals(AgentFlavor.Other("newagent"), AgentFlavor.from("newagent"))
        assertNull(AgentFlavor.from(null))
        assertTrue(AgentFlavor.isKnown("pi"))
        assertEquals("DeepSeek Code", Flavors.label("dcl"))
        assertEquals(
            listOf("default", "read-only", "yolo", "ask", "accept-edits", "plan", "auto", "dont-ask", "bypass"),
            PermissionModes.forFlavor("dcl").map { it.wireId },
        )
        assertTrue(Flavors.usesModelReasoningEffort("dcl"))
        assertFalse(Flavors.supportsEffort("dcl"))
        assertFalse(AgentFlavor.isKnown("newagent"))
    }

    @Test
    fun `flavor capabilities and labels match flavors-ts`() {
        assertTrue(Flavors.supportsEffort("claude"))
        assertTrue(Flavors.supportsEffort("grok"))
        assertTrue(Flavors.supportsEffort("pi"))
        assertFalse(Flavors.supportsEffort("codex"))
        assertFalse(Flavors.supportsEffort(null))
        assertTrue(AgentFlavor.KNOWN.filter { it != AgentFlavor.Dsh }.all { Flavors.supportsModelChange(it.id) })
        assertFalse(Flavors.supportsModelChange("dsh"))
        assertFalse(Flavors.supportsModelChange("unknown"))
        assertEquals("Antigravity", Flavors.label("agy"))
        assertEquals("Grok Build", Flavors.label("grok"))
        assertEquals("OpenCode", Flavors.label("opencode"))
        assertEquals("DeepSeek Harness", Flavors.label("dsh"))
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
}
