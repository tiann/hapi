package app.hapi.companion.feature.chat.blocks

import app.hapi.companion.feature.chat.PermissionAction
import app.hapi.protocol.wire.AgentStatePermissionOption
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * [PermissionActionOptions] flavor and option-list matrix — the UI projection
 * of the permission gates, pinned against web `PermissionFooter.tsx`
 * (`getPermissionReplyStyle`/`isDshSession`/`offersSessionGrant` + tool-name
 * gates) and `PermissionFooter.fork.test.tsx`.
 */
class PermissionActionOptionsTest {
    private fun options(
        flavor: String?,
        tool: String,
        offered: List<AgentStatePermissionOption>? = null,
    ) = PermissionActionOptions.from(flavor, tool, offered)

    private val hermesOneShot = listOf(
        AgentStatePermissionOption(optionId = "allow_once", name = "Allow edit", kind = "allow_once"),
        AgentStatePermissionOption(optionId = "deny", name = "Deny", kind = "reject_once"),
    )

    private val hermesWithSessionGrant = listOf(
        AgentStatePermissionOption(optionId = "allow_once", name = "Allow once", kind = "allow_once"),
        AgentStatePermissionOption(optionId = "allow_session", name = "Allow for session", kind = "allow_always"),
        AgentStatePermissionOption(optionId = "deny", name = "Deny", kind = "reject_once"),
    )

    @Test fun `flavor and tool gates keep their existing semantics`() {
        val rows = listOf(
            Row("claude", "Bash", PermissionAction.Deny, true, false),
            Row("claude", "Edit", PermissionAction.Deny, false, true),
            Row("claude", "ExitPlanMode", PermissionAction.Deny, false, false),
            Row("codex", "exec_command", PermissionAction.Abort, true, false),
            Row("codex", "Edit", PermissionAction.Abort, true, false),
            Row("cursor", "CursorBash", PermissionAction.Abort, true, false),
            Row("gemini", "GeminiBash", PermissionAction.Abort, true, false),
            Row("hermes", "Bash", PermissionAction.Deny, true, false),
            Row(null, "CodexPermission", PermissionAction.Abort, true, false),
        )
        for (row in rows) {
            val options = options(row.flavor, row.tool)
            assertEquals(row.deny, options.denyAction, "${row.flavor}, ${row.tool}")
            assertEquals(row.session, options.canAllowForSession, "${row.flavor}, ${row.tool}")
            assertEquals(row.edits, options.canAllowAllEdits, "${row.flavor}, ${row.tool}")
        }
    }

    @Test fun `dsh offers only one-shot allow and reject`() {
        // Web `isDshSession`: DSH request_permission carries exactly
        // allow-once/reject-once, so neither durable approval is offered —
        // not even for a tool whose name would otherwise unlock them.
        for (tool in listOf("Bash", "Edit", "Write", "TodoWrite", "exit_plan_mode")) {
            val options = options("dsh", tool)
            assertEquals(PermissionAction.Deny, options.denyAction, tool)
            assertFalse(options.canAllowForSession, tool)
            assertFalse(options.canAllowAllEdits, tool)
        }
    }

    @Test fun `edit tools offer all-edits only for claude`() {
        for (tool in listOf("Edit", "MultiEdit", "Write", "NotebookEdit")) {
            assertTrue(options("claude", tool).canAllowAllEdits, tool)
            assertFalse(options("codex", tool).canAllowAllEdits, tool)
            assertFalse(options("hermes", tool).canAllowAllEdits, tool)
            assertFalse(options(null, tool).canAllowAllEdits, tool)
        }
    }

    @Test fun `one-shot offered options hide allow-for-session on non-decision cards`() {
        // Mirrors web `PermissionFooter.fork.test.tsx`: hermes edit-approval and
        // model-confirm cards carry allow_once + reject_once only.
        val gated = options("hermes", "Approve edit: /repo/src/config.ts", hermesOneShot)
        assertEquals(PermissionAction.Deny, gated.denyAction)
        assertFalse(gated.canAllowForSession)
        assertFalse(gated.canAllowAllEdits)

        // Same gating applies to claude/generic cards when options omit allow_always.
        assertFalse(options("claude", "Bash", hermesOneShot).canAllowForSession)
        assertFalse(options(null, "Bash", hermesOneShot).canAllowForSession)
    }

    @Test fun `offered options with allow_always keep allow-for-session`() {
        val offered = options("hermes", "Deploy script: ./scripts/release.sh", hermesWithSessionGrant)
        assertEquals(PermissionAction.Deny, offered.denyAction)
        assertTrue(offered.canAllowForSession)
        assertFalse(offered.canAllowAllEdits)

        // Tool-name hide gate still wins over allow_always.
        assertFalse(options("hermes", "Edit", hermesWithSessionGrant).canAllowForSession)
        assertFalse(options("claude", "ExitPlanMode", hermesWithSessionGrant).canAllowForSession)
    }

    @Test fun `absent or empty option list keeps the flavor fallback`() {
        assertTrue(options("hermes", "Bash", null).canAllowForSession)
        assertTrue(options("hermes", "Bash", emptyList()).canAllowForSession)
        assertFalse(options("dsh", "bash", null).canAllowForSession)
        assertFalse(options("dsh", "bash", emptyList()).canAllowForSession)
    }

    @Test fun `explicit allow_always option overrides the dsh fallback as on the web`() {
        assertTrue(options("dsh", "bash", hermesWithSessionGrant).canAllowForSession)
    }

    @Test fun `codex decision cards ignore one-shot option gating as on the web`() {
        val codex = options("codex", "CodexBash", hermesOneShot)
        assertEquals(PermissionAction.Abort, codex.denyAction)
        assertTrue(codex.canAllowForSession)
    }

    private data class Row(
        val flavor: String?,
        val tool: String,
        val deny: PermissionAction,
        val session: Boolean,
        val edits: Boolean,
    )
}
