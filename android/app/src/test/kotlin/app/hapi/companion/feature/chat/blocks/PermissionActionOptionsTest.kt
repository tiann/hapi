package app.hapi.companion.feature.chat.blocks

import app.hapi.protocol.chat.getPermissions
import app.hapi.protocol.wire.AgentState
import app.hapi.protocol.wire.HapiJson
import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class PermissionActionOptionsTest {
    @Test fun preservesOfferedApprovals() {
        fun options(approvals: String): PermissionActionOptions {
            val state = HapiJson.decodeFromString<AgentState>(
                """{"requests":{"req":{"tool":"Bash","toolCallId":"call","approvalOptions":$approvals}}}""",
            )
            val entry = getPermissions(state).getValue("call")
            return PermissionActionOptions("hermes", entry.toolName, entry.permission.approvalOptions)
        }
        val once = options("""["approved"]""")
        assertTrue(once.canAllow && once.abort)
        assertFalse(once.abortInMenu)
        assertFalse(once.canAllowForSession)
        val session = options("""["approved_for_session","denied"]""")
        assertTrue(session.canAllowForSession)
        assertFalse(session.canAllow)
        assertFalse(session.abort)
        assertTrue(session.abortInMenu)
        assertFalse(options("[]").canAllow)
        assertFalse(PermissionActionOptions("claude", "Edit", null).abort)
        assertTrue(PermissionActionOptions("codex", "Edit", null).canAllowForSession)
    }
}
