package app.hapi.companion.feature.chat.attachments

import app.hapi.data.api.ApiError
import app.hapi.data.api.AttachmentUploadApi
import app.hapi.data.api.HapiApi
import app.hapi.protocol.wire.AttachmentMetadata
import java.util.Base64
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.DelicateCoroutinesApi
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.GlobalScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * A picked file after platform preparation (ContentResolver read + optional
 * image downscale): everything the upload flow needs, no Android types —
 * JVM tests feed these directly.
 */
class PreparedAttachment(
    val id: String,
    /** Display/upload filename (extension rewritten to `.jpg` when compressed). */
    val filename: String,
    val mimeType: String,
    /** The exact bytes that will upload (post-compression when applicable). */
    val bytes: ByteArray,
    /** Small JPEG thumbnail for the chip + wire `previewUrl`; null for non-images. */
    val previewBytes: ByteArray? = null,
) {
    val sizeBytes: Long get() = bytes.size.toLong()
}

/** Chip lifecycle: uploading → ready (or failed → retry/remove). */
enum class ComposerAttachmentStatus { Uploading, Ready, Failed }

/**
 * Why a chip could not upload — the page localizes it ([ComposerAttachmentUi.failure]).
 */
enum class ComposerAttachmentFailure {
    /** The session could not be brought back (archived, no machine online, unreachable): the hub refuses uploads to an inactive one. */
    SessionInactive,

    /** The session was live (or came back) and the upload itself failed — network, a 5xx, a rejected payload. */
    UploadFailed,
}

/** One composer attachment chip. */
@Suppress("ArrayInDataClass")
data class ComposerAttachmentUi(
    val id: String,
    val filename: String,
    val mimeType: String,
    val sizeBytes: Long,
    /** JPEG thumbnail bytes for image picks; null renders a file glyph. */
    val previewBytes: ByteArray?,
    val status: ComposerAttachmentStatus,
    /** Real-time upload fraction in `0f..1f` while uploading; null when indeterminate or settled. */
    val uploadProgress: Float? = null,
    /** Bytes written to the network so far for the current upload attempt. */
    val uploadedBytes: Long = 0L,
    /** Total request payload bytes for the current upload attempt (0 when unknown). */
    val uploadTotalBytes: Long = 0L,
    /**
     * Why the last attempt failed — the composer shows the localized sentence
     * for it beside the retry ([ComposerAttachmentFailure]); null while
     * uploading, ready, or after a failure whose reason is not known.
     */
    val failure: ComposerAttachmentFailure? = null,
)

/**
 * Composer attachment tray (B-M3f): upload-on-pick state machine feeding
 * `SendMessageRequest.attachments`.
 *
 * Mirrors the web `attachmentAdapter.ts` flow with mobile adjustments:
 *
 * - [add] uploads immediately (`POST upload`, JSON + base64) and tracks the
 *   chip through [ComposerAttachmentStatus]; failures keep the payload bytes
 *   for [retry], successes also retain them — a Ready chip must be able to
 *   migrate into hub scratchlist storage when the draft is parked (web keeps
 *   the `File` refs for the same reason; bounded by the 50 MB wire cap and
 *   pre-compressed images).
 * - [remove] deletes the uploaded file best-effort (`POST upload/delete`);
 *   removing a chip whose upload is still in flight lets the upload finish
 *   and then deletes the orphan (web `cancelledAttachmentIds` semantics).
 * - [consume] converts every Ready chip into [AttachmentMetadata] for the
 *   send body — `previewUrl` is a small JPEG data URL
 *   ([AttachmentPolicy.PREVIEW_MAX_DIMENSION]) so user bubbles render
 *   thumbnails on every client.
 * - **Drafts (v2)**: Ready chips persist as [ComposerDraftAttachment]
 *   references (hub path + preview data URL — no payload blobs, the hub file
 *   is the storage) and restore as Ready chips on the next visit
 *   ([draftRefs]/[restoreDraftAttachments]). Leaving the chat for good no
 *   longer hub-deletes un-sent uploads ([discardAllKeepingUploads]) — the
 *   persisted references keep them alive; the v1 detach-with-delete remains
 *   only for callers without draft persistence wired.
 * - **Inactive sessions**: the hub's upload route requires an active
 *   session (`409 session_inactive`), so a pick on a stopped one resumes it
 *   first — [beforeUpload] is asked before every attempt, and once more when
 *   the hub still refuses an attempt as inactive (the process died again in
 *   between), after which the attempt is retried once. A resume may hand back
 *   another session id: [retarget] moves the tray there, and the caller moves
 *   its draft with it. Uploaded paths are absolute on the agent machine, so
 *   they stay readable across a resume (even one that supersedes the id).
 */
class ComposerAttachments(
    private val api: AttachmentUploadApi,
    sessionId: String,
    private val scope: CoroutineScope,
    /** Base64 of up to 50 MB happens off the main thread. */
    private val encodeDispatcher: CoroutineDispatcher = Dispatchers.Default,
    /** [discardAllDetached] launch target; null ⇒ GlobalScope (production). */
    private val detachedCleanupScope: CoroutineScope? = null,
) {
    private class Entry(
        val ui: ComposerAttachmentUi,
        /** Hub upload path once Ready. */
        val path: String? = null,
        /**
         * The session that took the upload behind [path]: a chip picked before
         * a resume that superseded the id still asks the session that holds the
         * file to delete it, not the one the tray moved to.
         */
        val uploadedTo: String? = null,
        /**
         * Upload payload. Retained through Ready (park migration source — a
         * chat upload path cannot become an entry attachment without the
         * bytes being re-uploaded into hub scratchlist storage).
         */
        val bytes: ByteArray? = null,
    )

    private val entries = MutableStateFlow<List<Entry>>(emptyList())
    private val jobsLock = Any()
    private val uploadJobs = HashMap<String, Job>()

    /**
     * The session every upload and delete is addressed to. A resume may hand
     * back another id (`POST /resume` after the process died): [retarget]
     * moves the tray there, and chips already Ready keep their hub paths
     * (absolute on the agent machine, the `resumeAndRetry` precedent).
     */
    @Volatile
    private var currentSessionId: String = sessionId

    /** The session uploads are addressed to ([retarget] when a resume moved it). */
    val sessionId: String get() = currentSessionId

    /**
     * Asked before every upload attempt — and once more when the hub answers
     * `409 session_inactive`, before one retry — for what must happen first:
     * resume the stopped session, retarget this tray to the id it hands back,
     * move the draft with it. Returns null when the upload may go, or the
     * reason it may not ([ComposerAttachmentFailure]); the caller says that
     * reason in its own words.
     */
    var beforeUpload: (suspend () -> ComposerAttachmentFailure?)? = null

    /** Told of a chip that settled Failed, with the reason, so the caller can say it (a toast). */
    var onUploadFailed: ((String, ComposerAttachmentFailure) -> Unit)? = null

    /**
     * Address uploads at [newSessionId] from now on — the id a resume that
     * superseded the session hands back (the chat view model's upload gate). Every
     * chip remembers the session that took *its* upload ([Entry.uploadedTo]), so
     * a chip uploaded before the move is still deleted from the session that
     * holds the file, never from the one the tray moved to.
     */
    fun retarget(newSessionId: String) {
        currentSessionId = newSessionId
    }

    /** Chip states for the composer row. */
    val items: StateFlow<List<ComposerAttachmentUi>> = entries
        .map { list -> list.map { it.ui } }
        .stateIn(scope, SharingStarted.Eagerly, emptyList())

    /** Convenience for send gating: chips exist and every one settled Ready. */
    fun allReady(): Boolean =
        entries.value.let { list -> list.isNotEmpty() && list.all { it.ui.status == ComposerAttachmentStatus.Ready } }

    /** True while any chip is Uploading or Failed — send must wait or resolve. */
    fun hasUnsettled(): Boolean =
        entries.value.any { it.ui.status != ComposerAttachmentStatus.Ready }

    /** Add a prepared pick to the tray and start its upload. */
    fun add(prepared: PreparedAttachment) {
        val ui = ComposerAttachmentUi(
            id = prepared.id,
            filename = prepared.filename,
            mimeType = prepared.mimeType,
            sizeBytes = prepared.sizeBytes,
            previewBytes = prepared.previewBytes,
            status = ComposerAttachmentStatus.Uploading,
        )
        entries.update { it + Entry(ui, bytes = prepared.bytes) }
        upload(prepared.id, prepared.filename, prepared.mimeType, prepared.bytes)
    }

    /** Failed chip tap: re-fire the upload with the retained bytes. */
    fun retry(id: String) {
        var payload: Entry? = null
        entries.update { list ->
            val entry = list.firstOrNull {
                it.ui.id == id && it.ui.status == ComposerAttachmentStatus.Failed && it.bytes != null
            } ?: return@update list
            payload = entry
            list.map {
                if (it.ui.id == id) Entry(
                    it.ui.copy(
                        status = ComposerAttachmentStatus.Uploading,
                        uploadProgress = 0f,
                        uploadedBytes = 0L,
                        uploadTotalBytes = 0L,
                        failure = null,
                    ),
                    bytes = it.bytes,
                )
                else it
            }
        }
        val entry = payload ?: return
        upload(id, entry.ui.filename, entry.ui.mimeType, entry.bytes!!)
    }

    /**
     * Drop a chip. Immediately cancels any in-flight upload coroutine / OkHttp
     * Call so weak-network bandwidth is freed right away; an already-uploaded
     * file is deleted best-effort.
     */
    fun remove(id: String) {
        synchronized(jobsLock) { uploadJobs.remove(id) }?.cancel()
        var removed: Entry? = null
        entries.update { list ->
            removed = list.firstOrNull { it.ui.id == id }
            list.filterNot { it.ui.id == id }
        }
        val entry = removed ?: return
        val path = entry.path ?: return
        val owner = entry.uploadedTo ?: currentSessionId
        scope.launch { runCatching { api.deleteUpload(owner, path) } }
    }

    /**
     * Reorder chips for drag-to-reorder: move the entry at [fromIndex] to
     * [toIndex]. Equal or out-of-bounds indices are a no-op, so a mid-drag
     * add/remove can at worst waste one guarded skip. Entries move whole
     * (path + retained retry bytes ride along), so an in-flight upload
     * settles at its new position; the id-keyed completion map in [upload]
     * never disturbs the order.
     *
     * Twin of the web `moveAttachmentId` (web/src/lib/attachmentOrder.ts):
     * [consume] emits metadata in tray order = the wire
     * `SendMessageRequest.attachments` order (web reorders the same way at
     * send time, assistant-runtime.ts `orderedAttachments`).
     */
    fun move(fromIndex: Int, toIndex: Int) {
        entries.update { list ->
            if (fromIndex == toIndex || fromIndex !in list.indices || toIndex !in list.indices) {
                list
            } else {
                val entry = list[fromIndex]
                val next = list.toMutableList()
                next.removeAt(fromIndex)
                next.add(toIndex, entry)
                next
            }
        }
    }

    /**
     * Take every Ready chip as send metadata, clearing them from the tray
     * (unsettled chips stay put — the ViewModel guards against calling with
     * any pending, but a race can settle one to Failed in between).
     *
     * @return the metadata list, or null when nothing was ready.
     */
    fun consume(): List<AttachmentMetadata>? {
        var taken: List<Entry> = emptyList()
        entries.update { list ->
            taken = list.filter { it.ui.status == ComposerAttachmentStatus.Ready && it.path != null }
            list - taken.toSet()
        }
        if (taken.isEmpty()) return null
        return taken.map { entry ->
            AttachmentMetadata(
                id = entry.ui.id,
                filename = entry.ui.filename,
                mimeType = entry.ui.mimeType,
                size = entry.ui.sizeBytes,
                path = entry.path!!,
                previewUrl = entry.ui.previewBytes?.let { AttachmentPolicy.dataUrl("image/jpeg", it) },
            )
        }
    }

    /**
     * Drafts v2: the tray's persistable references — Ready chips with a hub
     * path, preview re-encoded as a data URL ([consume] parity). Unsettled
     * chips (uploading/failed) are skipped: they hold no hub file yet.
     */
    fun draftRefs(): List<ComposerDraftAttachment> =
        entries.value
            .filter { it.ui.status == ComposerAttachmentStatus.Ready && it.path != null }
            .map { entry ->
                ComposerDraftAttachment(
                    id = entry.ui.id,
                    filename = entry.ui.filename,
                    mimeType = entry.ui.mimeType,
                    sizeBytes = entry.ui.sizeBytes,
                    path = entry.path,
                    previewUrl = entry.ui.previewBytes?.let { AttachmentPolicy.dataUrl("image/jpeg", it) },
                )
            }

    /**
     * Drafts v2 restore: append persisted [refs] back as Ready chips. A
     * duplicate id (a chip still present, or a double restore) is skipped;
     * a reference without a path cannot become Ready again and is dropped.
     */
    fun restoreDraftAttachments(refs: List<ComposerDraftAttachment>) {
        if (refs.isEmpty()) return
        entries.update { list ->
            val present = list.map { it.ui.id }.toHashSet()
            list + refs.filter { it.path != null && it.id !in present }.map { ref ->
                Entry(
                    ui = ComposerAttachmentUi(
                        id = ref.id,
                        filename = ref.filename,
                        mimeType = ref.mimeType,
                        sizeBytes = ref.sizeBytes,
                        previewBytes = ref.previewUrl?.let { AttachmentPolicy.bytesFromDataUrl(it) },
                        status = ComposerAttachmentStatus.Ready,
                    ),
                    path = ref.path,
                    uploadedTo = currentSessionId,
                )
            }
        }
    }

    /**
     * Snapshot of one Ready chip for the scratchlist park migration (the
     * tray itself is untouched — see [parkableChips]).
     */
    class ParkableChip(
        val id: String,
        val filename: String,
        val mimeType: String,
        val bytes: ByteArray,
        /** Chat upload path behind the chip; the park deletes it on success. */
        val path: String?,
    )

    /**
     * Snapshot the Ready chips for a scratchlist park (web
     * `prepareScratchlistParkAttachments` source shape): the caller migrates
     * each into hub scratchlist storage, and only after the entry write is
     * accepted calls [removeParked] to drop the chips (their chat uploads
     * became orphans). A rejected park leaves everything in place.
     */
    fun parkableChips(): List<ParkableChip> = entries.value
        .filter { it.ui.status == ComposerAttachmentStatus.Ready }
        .map { ParkableChip(it.ui.id, it.ui.filename, it.ui.mimeType, it.bytes ?: ByteArray(0), it.path) }

    /**
     * Drop the chips that migrated into an accepted scratchlist entry —
     * same cleanup as [remove], so the chat uploads behind the new hub blobs
     * are deleted best-effort.
     */
    fun removeParked(ids: Set<String>) {
        ids.forEach(::remove)
    }

    /**
     * Leaving the chat for good (ViewModel holder `onCleared`): un-sent
     * uploads are orphans on the hub — delete them best-effort on a detached
     * scope, because the owning scope is being cancelled right after (same
     * pattern as the draft flush). Drafts v2 call sites use
     * [discardAllKeepingUploads] instead: their Ready paths are referenced
     * by a persisted/carried draft and must survive the exit.
     */
    @OptIn(DelicateCoroutinesApi::class)
    fun discardAllDetached() {
        cancelAllUploads()
        var dropped: List<Entry> = emptyList()
        entries.update { list ->
            dropped = list
            emptyList()
        }
        val paths = dropped.mapNotNull { entry -> entry.path?.let { it to (entry.uploadedTo ?: currentSessionId) } }
        if (paths.isEmpty()) return
        (detachedCleanupScope ?: GlobalScope).launch(Dispatchers.IO) {
            paths.forEach { (path, owner) -> runCatching { api.deleteUpload(owner, path) } }
        }
    }

    /**
     * Drafts v2 exit: empty the tray with NO hub deletes — the Ready paths
     * are draft assets now (persisted for this session or carried into a
     * superseding session's draft); deleting them would dangle the
     * references. Unsettled chips keep no hub file, so nothing leaks.
     */
    fun discardAllKeepingUploads() {
        cancelAllUploads()
        entries.value = emptyList()
    }

    private fun cancelAllUploads() {
        val jobs = synchronized(jobsLock) {
            val copy = uploadJobs.values.toList()
            uploadJobs.clear()
            copy
        }
        jobs.forEach { it.cancel() }
    }

    private fun updateProgress(id: String, bytesWritten: Long, totalBytes: Long) {
        val fraction = if (totalBytes > 0L) (bytesWritten.toFloat() / totalBytes.toFloat()).coerceIn(0f, 1f) else null
        entries.update { list ->
            list.map { entry ->
                if (entry.ui.id == id && entry.ui.status == ComposerAttachmentStatus.Uploading) {
                    Entry(
                        entry.ui.copy(
                            uploadProgress = fraction,
                            uploadedBytes = bytesWritten,
                            uploadTotalBytes = totalBytes.coerceAtLeast(0L),
                        ),
                        path = entry.path,
                        uploadedTo = entry.uploadedTo,
                        bytes = entry.bytes,
                    )
                } else {
                    entry
                }
            }
        }
    }

    /** One attempt's outcome: what the hub said of it, or nothing at all. */
    private sealed interface Attempt {
        /** The hub took the file; [path] is where it put it. */
        data class Taken(val path: String, val sessionId: String) : Attempt

        /** The hub refused the attempt as `409 session_inactive` — the session stopped again under us. */
        data object Inactive : Attempt

        /** Anything else: the network, a 5xx, an empty answer. */
        data object Failed : Attempt
    }

    private fun upload(id: String, filename: String, mimeType: String, bytes: ByteArray) {
        lateinit var job: Job
        job = scope.launch {
            try {
                var taken: Attempt.Taken? = null
                var failure: ComposerAttachmentFailure? = null
                var attempts = 0
                while (true) {
                    attempts += 1
                    // What must happen before an upload may go (a stopped
                    // session comes back first, web `resolveSessionId`), and —
                    // after an inactive refusal — once more before the retry.
                    val refused = beforeUpload?.invoke()
                    if (refused != null) {
                        failure = refused
                        break
                    }
                    when (val attempt = attempt(id, filename, mimeType, bytes)) {
                        is Attempt.Taken -> {
                            taken = attempt
                            break
                        }
                        Attempt.Inactive -> {
                            // One resume and one retry: a second refusal is the answer.
                            if (attempts >= 2) {
                                failure = ComposerAttachmentFailure.SessionInactive
                                break
                            }
                        }
                        Attempt.Failed -> {
                            failure = ComposerAttachmentFailure.UploadFailed
                            break
                        }
                    }
                }

                val path = taken?.path
                var applied = false
                entries.update { list ->
                    applied = list.any { it.ui.id == id }
                    if (!applied) list
                    else list.map { entry ->
                        when {
                            entry.ui.id != id -> entry
                            // Success: keep the payload bytes — park migration
                            // re-uploads them into hub scratchlist storage.
                            path != null -> Entry(
                                entry.ui.copy(
                                    status = ComposerAttachmentStatus.Ready,
                                    uploadProgress = null,
                                    failure = null,
                                ),
                                path = path,
                                uploadedTo = taken?.sessionId,
                                bytes = entry.bytes,
                            )
                            else -> Entry(
                                entry.ui.copy(
                                    status = ComposerAttachmentStatus.Failed,
                                    uploadProgress = null,
                                    failure = failure,
                                ),
                                bytes = entry.bytes,
                            )
                        }
                    }
                }
                val reason = failure
                if (reason != null && applied) {
                    onUploadFailed?.invoke(id, reason)
                }
                // Removed right as the response landed: the hub file just became an orphan.
                if (!applied && taken != null) {
                    runCatching { api.deleteUpload(taken.sessionId, taken.path) }
                }
            } finally {
                synchronized(jobsLock) {
                    if (uploadJobs[id] === job) {
                        uploadJobs.remove(id)
                    }
                }
            }
        }
        val previous = synchronized(jobsLock) {
            uploadJobs.put(id, job)
        }
        previous?.cancel()
    }

    /**
     * One upload request against the tray's current session — read per attempt,
     * because [beforeUpload] may have just moved it ([retarget]).
     */
    private suspend fun attempt(id: String, filename: String, mimeType: String, bytes: ByteArray): Attempt {
        val target = currentSessionId
        return try {
            val response = if (bytes.size > HapiApi.CHUNKED_UPLOAD_THRESHOLD_BYTES) {
                api.uploadFileBytes(
                    sessionId = target,
                    filename = filename,
                    bytes = bytes,
                    mimeType = mimeType,
                    onProgress = { written, total -> updateProgress(id, written, total) },
                )
            } else {
                val base64 = withContext(encodeDispatcher) { Base64.getEncoder().encodeToString(bytes) }
                api.uploadFile(
                    sessionId = target,
                    filename = filename,
                    contentBase64 = base64,
                    mimeType = mimeType,
                    onProgress = { written, total -> updateProgress(id, written, total) },
                )
            }
            val path = response.path
            if (response.success && path != null) Attempt.Taken(path, target) else Attempt.Failed
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: ApiError) {
            // The hub's own word that the session is not live (409 `session_inactive`).
            if (error.status == 409 && error.code == "session_inactive") Attempt.Inactive else Attempt.Failed
        } catch (_: Exception) {
            Attempt.Failed
        }
    }
}
