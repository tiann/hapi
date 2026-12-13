package app.hapi.companion.feature.settings

import app.hapi.data.update.AvailableUpdate
import app.hapi.data.update.DownloadProgress
import app.hapi.data.update.UpdateFailure
import java.io.File

/**
 * The update panel's faces, in the order a check walks them: nothing asked yet
 * ([IDLE]) → asking ([CHECKING]) → either the feed is not newer ([UP_TO_DATE])
 * or it is ([AVAILABLE]) → its APK is coming ([DOWNLOADING]) → it is on disk and
 * the installer can have it ([READY]). Any of the steps that talks to the
 * network can also end at [FAILED], and [FAILED] is where a retry starts again.
 */
enum class UpdatePhase { IDLE, CHECKING, UP_TO_DATE, AVAILABLE, DOWNLOADING, READY, FAILED }

/** What stopped an install from opening the system installer. */
enum class InstallTrouble {
    /** This app is not allowed to install packages yet ("unknown sources" off for it). */
    UNKNOWN_SOURCES,

    /** No activity on the device handles package archives. */
    NO_INSTALLER,
}

/**
 * Everything the update panel draws, in one value.
 *
 * [update] survives a failed *download* (so a retry downloads the same release
 * rather than asking GitHub again) and is null after a failed *check* (there is
 * no release to name).
 */
data class UpdateState(
    val phase: UpdatePhase = UpdatePhase.IDLE,
    val update: AvailableUpdate? = null,
    /** The finished APK, only once it matched its published checksum ([UpdatePhase.READY]). */
    val apk: File? = null,
    val progress: DownloadProgress = DownloadProgress(bytesRead = 0L, totalBytes = 0L),
    val failure: UpdateFailure? = null,
    val installTrouble: InstallTrouble? = null,
) {
    /** A check can start whenever nothing is in flight. */
    val canCheck: Boolean
        get() = phase != UpdatePhase.CHECKING && phase != UpdatePhase.DOWNLOADING

    /**
     * A download needs a release the feed named — the one just found
     * ([UpdatePhase.AVAILABLE]) or the one a failed download kept
     * ([UpdatePhase.FAILED], so a retry fetches it again rather than re-asking GitHub).
     */
    val canDownload: Boolean
        get() = (phase == UpdatePhase.AVAILABLE || phase == UpdatePhase.FAILED) && update != null

    /** The installer is offered only for a file that is already verified on disk. */
    val canInstall: Boolean
        get() = phase == UpdatePhase.READY && apk != null

    /** Retry belongs to a failure, and resumes the step that failed. */
    val canRetry: Boolean
        get() = phase == UpdatePhase.FAILED
}

/**
 * What the panel needs to be drawn and driven: the state, the running version as
 * one line, and the four things a tap can do. Kept a value (rather than the view
 * model) so a preview or a test can pose any face of the panel.
 */
data class UpdatePanel(
    val state: UpdateState,
    /** "0.0.1-v29.268-stack (3284)" — the build the comparison is made against. */
    val currentVersion: String,
    val onCheck: () -> Unit,
    val onDownload: () -> Unit,
    val onInstall: () -> Unit,
    val onRetry: () -> Unit,
    /** Opens the system's "install unknown apps" page for this app. */
    val onOpenInstallSettings: () -> Unit = {},
)

/**
 * The release notes as the panel prints them: whole, but never unbounded — a
 * release body is arbitrary Markdown-shaped text and the row is not a document
 * viewer. Cuts on a line break where there is one near the limit.
 */
fun updateNotesPreview(notes: String, limit: Int = MAX_NOTES_PREVIEW_CHARS): String {
    val trimmed = notes.trim()
    if (trimmed.length <= limit) return trimmed
    val head = trimmed.take(limit)
    val lineBreak = head.lastIndexOf('\n')
    val cut = if (lineBreak >= limit / 2) head.substring(0, lineBreak) else head
    return "${cut.trimEnd()}\n…"
}

/** Roughly a screen and a half of notes: enough to judge a release by. */
const val MAX_NOTES_PREVIEW_CHARS: Int = 800
