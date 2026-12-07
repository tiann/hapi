package app.hapi.companion.feature.chat.attachments

import app.hapi.data.api.AttachmentUploadApi
import app.hapi.protocol.wire.AttachmentMetadata
import java.util.Base64
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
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
 * - **Drafts (v1 simplification)**: unlike the web (IndexedDB attachment
 *   drafts), attachments never persist. Leaving the chat for good discards
 *   un-sent chips via [discardAllDetached] after best-effort hub deletes;
 *   text drafts alone survive.
 * - **Inactive sessions (v1 simplification)**: the hub's upload route
 *   requires an active session, and unlike the web this tray does not
 *   resume-then-upload — a pick on an inactive session settles Failed;
 *   sending any text auto-resumes (B-M3ab), after which the chip's retry
 *   succeeds. Uploaded paths are absolute on the agent machine, so they
 *   stay readable across a resume (even one that supersedes the id).
 */
class ComposerAttachments(
    private val api: AttachmentUploadApi,
    private val sessionId: String,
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
         * Upload payload. Retained through Ready (park migration source — a
         * chat upload path cannot become an entry attachment without the
         * bytes being re-uploaded into hub scratchlist storage).
         */
        val bytes: ByteArray? = null,
    )

    private val entries = MutableStateFlow<List<Entry>>(emptyList())
    private val jobsLock = Any()
    private val uploadJobs = HashMap<String, Job>()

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
        removed?.path?.let { path ->
            scope.launch { runCatching { api.deleteUpload(sessionId, path) } }
        }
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
     * pattern as the draft flush). Attachments are NOT part of drafts v1.
     */
    @OptIn(DelicateCoroutinesApi::class)
    fun discardAllDetached() {
        cancelAllUploads()
        var dropped: List<Entry> = emptyList()
        entries.update { list ->
            dropped = list
            emptyList()
        }
        val paths = dropped.mapNotNull { it.path }
        if (paths.isEmpty()) return
        (detachedCleanupScope ?: GlobalScope).launch(Dispatchers.IO) {
            paths.forEach { path -> runCatching { api.deleteUpload(sessionId, path) } }
        }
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
                        bytes = entry.bytes,
                    )
                } else {
                    entry
                }
            }
        }
    }

    private fun upload(id: String, filename: String, mimeType: String, bytes: ByteArray) {
        var jobRef: Job? = null
        val job = scope.launch(start = CoroutineStart.LAZY) {
            try {
                val base64 = withContext(encodeDispatcher) { Base64.getEncoder().encodeToString(bytes) }
                val path = try {
                    val response = api.uploadFile(
                        sessionId = sessionId,
                        filename = filename,
                        contentBase64 = base64,
                        mimeType = mimeType,
                        onProgress = { written, total -> updateProgress(id, written, total) },
                    )
                    if (response.success) response.path else null
                } catch (cancellation: CancellationException) {
                    throw cancellation
                } catch (_: Exception) {
                    null
                }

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
                                ),
                                path = path,
                                bytes = entry.bytes,
                            )
                            else -> Entry(
                                entry.ui.copy(
                                    status = ComposerAttachmentStatus.Failed,
                                    uploadProgress = null,
                                ),
                                bytes = entry.bytes,
                            )
                        }
                    }
                }
                // Removed right as the response landed: the hub file just became an orphan.
                if (!applied && path != null) {
                    runCatching { api.deleteUpload(sessionId, path) }
                }
            } finally {
                synchronized(jobsLock) {
                    if (uploadJobs[id] === jobRef) {
                        uploadJobs.remove(id)
                    }
                }
            }
        }
        jobRef = job
        val previous = synchronized(jobsLock) {
            uploadJobs.put(id, job)
        }
        previous?.cancel()
        job.start()
    }
}
