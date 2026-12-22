package app.hapi.companion.feature.sessions

import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.listSaver
import app.hapi.protocol.chat.SessionExportArtifact
import app.hapi.protocol.chat.SessionExportFormat
import app.hapi.protocol.chat.SessionExportWriteResult
import app.hapi.protocol.chat.writeSessionExportArtifact
import app.hapi.protocol.wire.SESSION_EXPORT_MOBILE_MAX_BYTES
import app.hapi.protocol.wire.SessionExport
import java.io.File
import java.io.OutputStream
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement

/** Age past which a staged export is swept from the cache (FullTextAction precedent). */
private const val STAGED_EXPORT_MAX_AGE_MS: Long = 86_400_000

/** A built export artifact already streamed to a cache file (no full text held in heap). */
data class SessionExportStagedArtifact(
    val path: String,
    val filename: String,
    val format: SessionExportFormat,
    val messageCount: Int,
    /** Exact UTF-8 byte count written to [path]. */
    val byteCount: Long,
)

/** Outcome of streaming a fetched session export directly into the cache directory. */
internal sealed class StageSessionExportResult {
    data class Staged(val artifact: SessionExportStagedArtifact) : StageSessionExportResult()
    data class TooLarge(val count: Int, val estimatedBytes: Long, val maxBytes: Long) : StageSessionExportResult()
}

private fun prepareExportCacheDir(cacheDir: File): File {
    val directory = File(cacheDir, "text-exports").apply { mkdirs() }
    directory.listFiles()
        ?.filter { System.currentTimeMillis() - it.lastModified() > STAGED_EXPORT_MAX_AGE_MS }
        ?.forEach { it.delete() }
    return directory
}

/**
 * Streams a fetched export directly into a UTF-8 file in `cacheDir/text-exports`
 * via [writeSessionExportArtifact] (BufferedWriter / OutputStreamWriter),
 * avoiding full-payload [String] and [ByteArray] copies in heap. Removes the
 * temp file on any write failure or when [maxBytes] is exceeded.
 */
internal fun stageSessionExportStream(
    export: SessionExport,
    raw: JsonElement,
    format: SessionExportFormat,
    cacheDir: File,
    maxBytes: Long = SESSION_EXPORT_MOBILE_MAX_BYTES,
): StageSessionExportResult {
    val directory = prepareExportCacheDir(cacheDir)
    val staged = File.createTempFile("hapi-export-", ".${format.extension}", directory)
    try {
        val result = staged.outputStream().use { out ->
            writeSessionExportArtifact(export, raw, format, out, maxBytes)
        }
        return when (result) {
            is SessionExportWriteResult.Written -> StageSessionExportResult.Staged(
                SessionExportStagedArtifact(
                    path = staged.absolutePath,
                    filename = result.info.filename,
                    format = result.info.format,
                    messageCount = result.info.messageCount,
                    byteCount = result.info.byteCount,
                ),
            )
            is SessionExportWriteResult.TooLarge -> {
                staged.delete()
                StageSessionExportResult.TooLarge(
                    count = result.count,
                    estimatedBytes = result.estimatedBytes,
                    maxBytes = result.maxBytes,
                )
            }
        }
    } catch (failure: Throwable) {
        staged.delete()
        throw failure
    }
}

/**
 * Stages export [text] as a UTF-8 file in the cache directory both outlets
 * share (`text-exports`, swept of day-old files first — the FullTextAction
 * precedent). A failed write removes the file it started, so a full disk
 * leaves no partial artifact behind. [write] is the seam that regression
 * drives; production streams [text] through a [java.io.BufferedWriter] without
 * allocating a full-payload [ByteArray].
 */
internal fun stageSessionExport(
    text: String,
    extension: String,
    cacheDir: File,
    write: (File) -> Unit = { file -> file.bufferedWriter(Charsets.UTF_8).use { it.write(text) } },
): File {
    val directory = prepareExportCacheDir(cacheDir)
    val staged = File.createTempFile("hapi-export-", ".$extension", directory)
    try {
        write(staged)
    } catch (failure: Throwable) {
        staged.delete()
        throw failure
    }
    return staged
}

/**
 * Destination seam over `ContentResolver.openOutputStream` — plain strings so
 * the pending-save machinery stays JVM-testable; the dialog supplies the real
 * resolver (`Uri.parse` + open).
 */
fun interface SessionExportDocumentSink {
    /** Opens the picked document for writing; null when the provider refuses. */
    fun open(uri: String): OutputStream?
}

/** Outcome of delivering a picker result to an armed save. */
sealed class SessionExportSaveOutcome {
    /** The artifact bytes landed in the picked document. */
    data object Saved : SessionExportSaveOutcome()

    /** Nothing was written — the stream was never opened empty-handed. */
    data object Failed : SessionExportSaveOutcome()
}

/**
 * A SAF save armed while the system picker is open (review r4367883584): the
 * artifact bytes are staged in the same cache directory the share outlet
 * uses, and only this small record (path + filename + size) travels through
 * `rememberSaveable`. The system picker routinely rotates or kills the
 * activity behind it — the armed operation survives that recreation without
 * shipping megabytes through the saved-instance bundle, so a completed picker
 * can never silently leave an empty document.
 */
class SessionExportPendingSave(
    /** Cache file holding the staged artifact bytes. */
    val path: String,
    /** The suggested filename that armed the picker (snackbar feedback). */
    val filename: String,
    /** Staged byte count (the web twin's `blob.size`). */
    val byteCount: Long,
) {

    /**
     * The picker answered with a document: copy the staged bytes into it and
     * consume the cache file. A missing cache file fails *before* any stream
     * opens, so the picked document is either written in full or untouched —
     * never created empty.
     */
    suspend fun complete(
        uri: String,
        sink: SessionExportDocumentSink,
        io: CoroutineDispatcher = Dispatchers.IO,
    ): SessionExportSaveOutcome {
        val outcome = withContext(io) {
            val staged = File(path)
            if (!staged.isFile) {
                return@withContext SessionExportSaveOutcome.Failed
            }
            try {
                // Open the staged file before the document: a stage that cannot
                // be read must fail before the picked document is touched, as
                // it did when the bytes were read into memory first. From there
                // the file is streamed into the document instead of being read
                // back into memory — the artifact was already held as text once
                // during staging, and a multi-megabyte export must not need a
                // second full-size copy on the heap.
                staged.inputStream().use { source ->
                    val stream = sink.open(uri)
                    if (stream == null) {
                        SessionExportSaveOutcome.Failed
                    } else {
                        stream.use { target -> source.copyTo(target) }
                        SessionExportSaveOutcome.Saved
                    }
                }
            } catch (cancel: CancellationException) {
                throw cancel
            } catch (_: Exception) {
                SessionExportSaveOutcome.Failed
            }
        }
        // Consumed either way: there is no retry-on-this-arming path — a
        // failed write surfaces the error box and a fresh Save re-arms.
        discard(io)
        return outcome
    }

    /** The picker was cancelled or the write finished: drop the staged file. */
    suspend fun discard(io: CoroutineDispatcher = Dispatchers.IO) {
        withContext(io) { File(path).delete() }
    }

    companion object {
        /**
         * Stages the artifact bytes the way the share outlet does (cache
         * `text-exports` directory with the 24 h sweep) and returns the
         * recreation-proof record.
         */
        suspend fun arm(
            artifact: SessionExportArtifact,
            cacheDir: File,
            io: CoroutineDispatcher = Dispatchers.IO,
        ): SessionExportPendingSave = withContext(io) {
            val staged = stageSessionExport(artifact.text, artifact.format.extension, cacheDir)
            SessionExportPendingSave(
                path = staged.absolutePath,
                filename = artifact.filename,
                byteCount = staged.length(),
            )
        }

        /**
         * Hands off an already-streamed [SessionExportStagedArtifact] to the
         * SAF picker. If launching the picker fails or is cancelled, the staged
         * file is removed cleanly and the failure propagates.
         */
        suspend fun armStagedAndLaunch(
            staged: SessionExportStagedArtifact,
            io: CoroutineDispatcher = Dispatchers.IO,
            launch: (pending: SessionExportPendingSave) -> Unit,
        ): SessionExportPendingSave {
            val pending = SessionExportPendingSave(
                path = staged.path,
                filename = staged.filename,
                byteCount = staged.byteCount,
            )
            try {
                launch(pending)
            } catch (failure: Throwable) {
                withContext(NonCancellable + io) { File(pending.path).delete() }
                throw failure
            }
            return pending
        }

        /**
         * The Save outlet's hand-off: [arm], then open the picker. When
         * staging fails (cache file creation or write — e.g. storage full)
         * or the picker cannot be launched, the staged file is removed again
         * and the failure propagates, so the dialog shows the write error
         * instead of crashing; cancellation passes through untouched.
         */
        suspend fun armAndLaunch(
            artifact: SessionExportArtifact,
            cacheDir: File,
            io: CoroutineDispatcher = Dispatchers.IO,
            launch: (pending: SessionExportPendingSave) -> Unit,
        ): SessionExportPendingSave {
            val pending = arm(artifact, cacheDir, io)
            try {
                launch(pending)
            } catch (failure: Throwable) {
                // The picker never opened: release the staged bytes even when
                // the caller was cancelled on the way in.
                withContext(NonCancellable + io) { File(pending.path).delete() }
                throw failure
            }
            return pending
        }
    }
}

/**
 * `rememberSaveable` payload for the armed save (the `CameraCaptureSaver`
 * shape): `[path, filename, byteCount]`, empty when no save is pending.
 * Plain functions so the recreation round trip is directly testable — the
 * saver below is a thin delegation onto them.
 */
internal fun pendingSessionExportToSavedState(pending: SessionExportPendingSave?): List<String> =
    if (pending == null) {
        emptyList()
    } else {
        listOf(pending.path, pending.filename, pending.byteCount.toString())
    }

/** Inverse of [pendingSessionExportToSavedState]; null when nothing usable. */
internal fun pendingSessionExportFromSavedState(saved: List<String>): SessionExportPendingSave? =
    if (saved.size < 3 || saved[0].isBlank()) {
        null
    } else {
        SessionExportPendingSave(saved[0], saved[1], saved[2].toLong())
    }

val SessionExportPendingSaveSaver: Saver<SessionExportPendingSave?, Any> = listSaver(
    save = { pending -> pendingSessionExportToSavedState(pending) },
    restore = { saved -> pendingSessionExportFromSavedState(saved) },
)
