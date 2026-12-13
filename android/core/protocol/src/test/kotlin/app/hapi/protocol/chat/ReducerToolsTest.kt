package app.hapi.protocol.chat

import app.hapi.protocol.wire.AgentState
import app.hapi.protocol.wire.AgentStateCompletedRequest
import app.hapi.protocol.wire.AgentStatePermissionOption
import app.hapi.protocol.wire.AgentStateRequest
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Port of `web/src/chat/reducerTools.test.ts` — focuses on permission option
 * forwarding (`AgentStateRequest.options` / `AgentStateCompletedRequest.options`
 * → `ToolPermission.options`) and spread-merge preservation.
 */
class ReducerToolsTest {
    private val oneShotOptions = listOf(
        AgentStatePermissionOption(optionId = "allow_once", name = "Allow edit", kind = "allow_once"),
        AgentStatePermissionOption(optionId = "deny", name = "Deny", kind = "reject_once"),
    )

    private val sessionGrantOptions = listOf(
        AgentStatePermissionOption(optionId = "allow_once", name = "Allow once", kind = "allow_once"),
        AgentStatePermissionOption(optionId = "allow_session", name = "Allow for session", kind = "allow_always"),
        AgentStatePermissionOption(optionId = "deny", name = "Deny", kind = "reject_once"),
    )

    @Test
    fun `carries the offered permission options onto pending and completed ToolPermission`() {
        val state = AgentState(
            requests = mapOf(
                "edit-approval-4" to AgentStateRequest(
                    tool = "Approve edit: /repo/a.ts",
                    arguments = buildJsonObject { put("path", "/repo/a.ts") },
                    options = oneShotOptions,
                ),
                "toolu_legacy" to AgentStateRequest(
                    tool = "Bash",
                    arguments = JsonNull,
                ),
            ),
            completedRequests = mapOf(
                "done-1" to AgentStateCompletedRequest(
                    tool = "Deploy script: ./release.sh",
                    arguments = JsonNull,
                    status = "approved",
                    options = sessionGrantOptions,
                ),
                "done-legacy" to AgentStateCompletedRequest(
                    tool = "Bash",
                    arguments = JsonNull,
                    status = "approved",
                ),
            ),
        )

        val permissions = getPermissions(state)
        val pending = permissions.getValue("edit-approval-4").permission
        assertEquals(oneShotOptions, pending.options)
        assertTrue("options" in pending.presence)

        val legacy = permissions.getValue("toolu_legacy").permission
        assertNull(legacy.options)
        assertFalse("options" in legacy.presence)

        val completed = permissions.getValue("done-1").permission
        assertEquals(sessionGrantOptions, completed.options)
        assertTrue("options" in completed.presence)

        val completedLegacy = permissions.getValue("done-legacy").permission
        assertNull(completedLegacy.options)
        assertFalse("options" in completedLegacy.presence)
    }

    @Test
    fun `mergedWith preserves options when the incoming seed omits them and overwrites when present`() {
        val withOptions = ToolPermission(
            id = "req-1",
            status = "pending",
            options = oneShotOptions,
            presence = ToolPermission.PENDING_KEYS + "options",
        )
        val fromResult = ToolPermission(
            id = "req-1",
            status = "approved",
            presence = ToolPermission.FROM_RESULT_KEYS,
        )
        val mergedFromResult = withOptions.mergedWith(fromResult)
        assertEquals("approved", mergedFromResult.status)
        assertEquals(oneShotOptions, mergedFromResult.options)

        val completedWithoutOptions = ToolPermission(
            id = "req-1",
            status = "approved",
            presence = ToolPermission.COMPLETED_KEYS,
        )
        assertEquals(oneShotOptions, withOptions.mergedWith(completedWithoutOptions).options)

        val withExplicitEmpty = ToolPermission(
            id = "req-1",
            status = "pending",
            options = emptyList(),
            presence = ToolPermission.PENDING_KEYS + "options",
        )
        assertEquals(emptyList(), withOptions.mergedWith(withExplicitEmpty).options)
    }

    @Test
    fun `reduceChatBlocks exposes offered permission options on synthesized pending tool blocks`() {
        val state = AgentState(
            requests = mapOf(
                "edit-approval-4" to AgentStateRequest(
                    tool = "Approve edit: /repo/src/config.ts",
                    arguments = buildJsonObject { put("path", "/repo/src/config.ts") },
                    createdAt = 1_755_000_000_000L,
                    options = oneShotOptions,
                ),
            ),
        )
        val blocks = reduceChatBlocks(emptyList(), state).blocks.filterIsInstance<ToolCallBlock>()
        assertEquals(1, blocks.size)
        assertEquals(oneShotOptions, blocks[0].tool.permission?.options)
    }
}
