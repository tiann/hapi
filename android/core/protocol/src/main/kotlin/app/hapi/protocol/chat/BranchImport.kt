package app.hapi.protocol.chat

/**
 * Portable branch import split (web `UserMessage.tsx`, `UserMessage.tsx:169-201`).
 *
 * A branch session's first user row is the prompt the hub built in
 * `buildBranchPrompt` (`hub/src/sync/branchTranscript.ts`): the imported
 * reference (header + `HISTORICAL_REFERENCE_JSON` block) joined to the real
 * instruction by the `NEW_USER_INSTRUCTION:` marker. The thread shows only
 * the instruction; the reference is a collapsed, expandable block below it.
 *
 * Only a row of a session whose `metadata.conversationBranch` exists **and**
 * whose `localId` starts with `branch-` is split (`branch-<requestId>`,
 * `hub/src/sync/syncEngine.ts`). An ordinary message that happens to contain
 * the marker is never split — the localId gate is what makes the marker
 * trustworthy.
 */
object BranchImport {
    /** The join the hub writes between the reference and the instruction (byte-for-byte). */
    const val MARKER: String = "\n\nNEW_USER_INSTRUCTION:\n\n"

    /** `localId` prefix of the message a branch request inserted. */
    const val MESSAGE_LOCAL_ID_PREFIX: String = "branch-"
}

/** Whether [localId] names the branch request's own first row (`branch-<requestId>`). */
fun isBranchImportMessageLocalId(localId: String?): Boolean =
    localId != null && localId.length > BranchImport.MESSAGE_LOCAL_ID_PREFIX.length &&
        localId.startsWith(BranchImport.MESSAGE_LOCAL_ID_PREFIX)

/**
 * The split of a branch row's text (web `importIndex` / `importedReference` /
 * `sentText`): everything ahead of the marker is the [reference] (null when
 * the row has none), everything after it the [instruction]. When there is no
 * marker — or the row is not a branch row — [reference] is null and
 * [instruction] is the whole text, so a caller renders one plain bubble.
 *
 * `hasBranch` is the session's `metadata.conversationBranch` presence flag:
 * the split only applies to rows of a branch session.
 */
data class BranchImportText(
    val reference: String?,
    val instruction: String,
)

/** Splits [text] for display (see [BranchImport]); never throws. */
fun splitBranchImportText(text: String, hasBranch: Boolean, localId: String?): BranchImportText {
    if (!hasBranch || !isBranchImportMessageLocalId(localId)) {
        return BranchImportText(reference = null, instruction = text)
    }
    val index = text.indexOf(BranchImport.MARKER)
    if (index < 0) return BranchImportText(reference = null, instruction = text)
    return BranchImportText(
        reference = text.substring(0, index),
        instruction = text.substring(index + BranchImport.MARKER.length),
    )
}
