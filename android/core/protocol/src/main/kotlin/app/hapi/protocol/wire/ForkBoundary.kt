package app.hapi.protocol.wire

import kotlinx.serialization.Serializable

/**
 * Fork boundary contract (`shared/src/forkBoundary.ts`): whoever decides
 * where a fork or rewind cuts the conversation answers the preview and hands
 * back this token; confirm echoes it and the hub re-checks it against the
 * live transcript before mutating anything.
 */
@Serializable
data class ForkBoundary(
    val v: Int = 1,
    /** `'current' | 'message' | 'latestCompleted' | 'rewind'`. */
    val mode: String,
    /** Boundary row for `message` and `rewind` modes. */
    val messageLocalId: String? = null,
    /** Hub message epoch (bumped on structural transcript changes). */
    val epoch: Int,
    /** Max seq among invoked rows when the preview was taken. */
    val tailSeq: Int,
    /** CLI-decided modes only: the pinned inclusive native cutoff turn. */
    val nativeTurnId: String? = null,
    /** The source's active state when the preview was taken. */
    val sourceActive: Boolean? = null,
)

/** `POST /api/sessions/:id/fork-preview` (`ForkPreviewRequestSchema`). */
@Serializable
data class ForkPreviewRequest(
    /** `'current' | 'message' | 'rewind'`. */
    val intent: String,
    val messageLocalId: String? = null,
)

@Serializable
data class ForkPreviewCounts(
    val kept: Int,
    val excluded: Int,
)

/** Read-only answer from the boundary owner (`ForkPreviewResponse`). */
@Serializable
data class ForkPreviewResponse(
    /** `'current' | 'message' | 'latestCompleted' | 'rewind'`. */
    val mode: String,
    val boundary: ForkBoundary,
    /** Last `FORK_PREVIEW_TAIL_ROWS` invoked rows that would be copied into the child. */
    val keptTail: List<DecryptedMessage> = emptyList(),
    /** `message`/`latestCompleted`: first row beyond the cut. `rewind`: first tail rows deleted. */
    val excluded: List<DecryptedMessage> = emptyList(),
    val counts: ForkPreviewCounts,
)

/** Returned with HTTP 409 when the transcript moved since the preview was taken. */
const val BOUNDARY_MOVED_CODE = "boundary_moved"
