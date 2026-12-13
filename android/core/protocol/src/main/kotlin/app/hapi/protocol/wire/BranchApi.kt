package app.hapi.protocol.wire

import kotlinx.serialization.Serializable

/**
 * `POST /api/sessions/:id/branch` request body (`BranchConversationRequestSchema`,
 * `shared/src/apiTypes.ts`). Portable visible-history branch into Claude or Codex.
 */
@Serializable
data class BranchConversationRequest(
    val requestId: String,
    val messageLocalId: String? = null,
    val messageId: String? = null,
    val boundary: String = "before",
    val agent: String,
    val model: String? = null,
    val workspace: String = "current",
    val worktreeName: String? = null,
    val instruction: String,
)

@Serializable
data class BranchConversationResponse(
    val sessionId: String,
    val warning: String? = null,
)

/**
 * The `model` a branch request carries (`BranchConversationDialog.tsx` `branchRequestModel`):
 * null for Default / auto / default so the hub picks the harness default.
 */
fun branchRequestModel(chosen: String): String? {
    val trimmed = chosen.trim()
    return if (trimmed.isEmpty() || trimmed == "auto" || trimmed == "default") null else trimmed
}
