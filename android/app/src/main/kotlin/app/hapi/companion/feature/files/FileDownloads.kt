package app.hapi.companion.feature.files

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContract
import androidx.compose.material3.SnackbarHostState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import app.hapi.companion.R
import java.io.IOException
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * One completed in-memory file fetch waiting to be saved — the Android analog
 * of the web's `downloadBase64File` blob hand-off (web `lib/file-download.ts`:
 * decode → Blob → object URL → `<a download>`; the browser owns the save). On
 * Android the Storage Access Framework owns it: the UI launches
 * [CreateDocumentNamed] with this payload's mime + name, then writes [bytes]
 * to the returned Uri. No storage permission is needed (`CreateDocument`
 * route, available from the app's minSdk 26).
 */
data class FileDownload(
    val fileName: String,
    val mimeType: String,
    val bytes: ByteArray,
)

/**
 * `ACTION_CREATE_DOCUMENT` with both inputs the files feature needs: the
 * contract input is (mime type, suggested file name) — the stock
 * `ActivityResultContracts.CreateDocument` bakes the mime in at registration,
 * which cannot vary per file.
 */
class CreateDocumentNamed : ActivityResultContract<Pair<String, String>, Uri?>() {
    override fun createIntent(context: Context, input: Pair<String, String>): Intent =
        Intent(Intent.ACTION_CREATE_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setTypeAndNormalize(input.first)
            .putExtra(Intent.EXTRA_TITLE, input.second)

    override fun parseResult(resultCode: Int, intent: Intent?): Uri? =
        intent.takeIf { resultCode == Activity.RESULT_OK }?.data
}

/**
 * Wires the SAF `CreateDocument` picker and recreation-safe pending-download
 * recovery for a single download surface ([FilesScreen] or [FileViewerScreen]).
 *
 * - `pickerLaunched` (saveable) prevents activity recreation or process death
 *   from launching a second picker while one is already outstanding.
 * - `pendingSaveUri` (saveable) retains a returned SAF URI when process death
 *   delivers the original picker result before async DataStore + re-fetch
 *   recovery finishes, then writes the recovered bytes without relaunching.
 * - The persisted request exists for that one case — the picker is open and the
 *   process dies — so it is cleared the moment the picker returns a destination
 *   ([onPickerResultReceived]), not after the write: a screen that goes away
 *   mid-write must not leave a request the next visit would resume with a
 *   picker nobody asked for.
 * - If recovery fails or settles without a recoverable request, an error
 *   snackbar is surfaced instead of leaving the created document silently empty.
 *
 * Returns `true` while a download, picker, or save write is active.
 */
@Composable
internal fun rememberFileDownloadBusy(
    fetching: Boolean,
    ready: FileDownload?,
    error: String?,
    recoveryChecked: Boolean,
    snackbarHostState: SnackbarHostState,
    onConsumeReady: () -> Unit,
    onCancelPending: () -> Unit,
    onClearError: () -> Unit,
    onPickerResultReceived: () -> Unit,
    onPickerLaunched: (FileDownload) -> Unit = {},
): Boolean {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val downloadFailedTitle = stringResource(R.string.files_download_failed)
    val downloadFailedDefault = stringResource(R.string.files_download_failed_default)

    var pickerLaunched by rememberSaveable { mutableStateOf(false) }
    var pendingSaveUri by rememberSaveable { mutableStateOf<String?>(null) }
    // Guards the brief frame between calling onConsumeReady/onCancelPending and
    // StateFlow.collectAsState() delivering ready == null, so clearing
    // pickerLaunched / pendingSaveUri cannot relaunch the picker for a payload
    // that was just consumed.
    var consumedReady by remember { mutableStateOf<FileDownload?>(null) }
    LaunchedEffect(ready) {
        if (ready == null) consumedReady = null
    }
    val activeReady = ready?.takeUnless { it === consumedReady }

    val latestReady by rememberUpdatedState(activeReady)
    val latestOnConsumeReady by rememberUpdatedState(onConsumeReady)
    val latestOnCancelPending by rememberUpdatedState(onCancelPending)
    val latestOnClearError by rememberUpdatedState(onClearError)
    val latestOnPickerResultReceived by rememberUpdatedState(onPickerResultReceived)
    val latestOnPickerLaunched by rememberUpdatedState(onPickerLaunched)

    val downloadPicker = rememberLauncherForActivityResult(CreateDocumentNamed()) { uri ->
        pickerLaunched = false
        if (uri == null) {
            consumedReady = latestReady
            pendingSaveUri = null
            latestOnCancelPending()
        } else {
            // The result the persisted request was waiting for is in: drop the
            // request before the write, so a screen that leaves mid-write takes
            // nothing recoverable-looking with it.
            latestOnPickerResultReceived()
            pendingSaveUri = uri.toString()
        }
    }

    // `pickerLaunched` is saveable: it survives activity recreation and process
    // death (restored from saved state), so a remount never stacks a second SAF
    // picker over the one the system will redeliver a result for.
    LaunchedEffect(activeReady, pickerLaunched, pendingSaveUri) {
        val pending = activeReady ?: return@LaunchedEffect
        if (pickerLaunched || pendingSaveUri != null) return@LaunchedEffect
        pickerLaunched = true
        latestOnPickerLaunched(pending)
        try {
            downloadPicker.launch(pending.mimeType to pending.fileName)
        } catch (_: ActivityNotFoundException) {
            pickerLaunched = false
            consumedReady = pending
            latestOnConsumeReady()
            scope.launch {
                snackbarHostState.showSnackbar("$downloadFailedTitle: $downloadFailedDefault")
            }
        }
    }

    // Write whenever both a returned URI and ready bytes are available. Kept
    // separate from recoveryChecked so completing the initial DataStore check
    // never cancels an in-flight write.
    LaunchedEffect(pendingSaveUri, activeReady) {
        val uriString = pendingSaveUri ?: return@LaunchedEffect
        val payload = activeReady ?: return@LaunchedEffect
        val saved = FileDownloads.writeTo(context, Uri.parse(uriString), payload.bytes)
        consumedReady = payload
        latestOnConsumeReady()
        pendingSaveUri = null
        if (!saved) {
            scope.launch {
                snackbarHostState.showSnackbar("$downloadFailedTitle: $downloadFailedDefault")
            }
        }
    }

    // Surface an error when a returned URI cannot be fulfilled after recovery
    // finishes (fetch failed or no persisted request existed).
    LaunchedEffect(pendingSaveUri, activeReady, fetching, error, recoveryChecked) {
        if (pendingSaveUri == null || activeReady != null) return@LaunchedEffect
        when {
            error != null -> pendingSaveUri = null
            recoveryChecked && !fetching -> {
                pendingSaveUri = null
                scope.launch {
                    snackbarHostState.showSnackbar("$downloadFailedTitle: $downloadFailedDefault")
                }
            }
        }
    }

    LaunchedEffect(error) {
        error?.let { detail ->
            try {
                snackbarHostState.showSnackbar("$downloadFailedTitle: $detail")
            } finally {
                // Also when the snackbar is cancelled by a recreation while it is
                // up: an uncleared error would pop it again on the rebuilt screen.
                latestOnClearError()
            }
        }
    }

    return fetching || activeReady != null || pickerLaunched || pendingSaveUri != null
}

object FileDownloads {

    /** Web `downloadBase64File` default when no mime is passed (directory rows). */
    const val FALLBACK_MIME = "application/octet-stream"

    /**
     * Web viewer parity (`file.tsx`): image extensions get their real mime,
     * everything else downloads as `application/octet-stream`. The web also
     * types PDFs, which it previews inline.
     */
    fun downloadMimeType(path: String): String =
        FileViewerViewModel.imageMimeType(path) ?: FALLBACK_MIME

    /**
     * Writes [bytes] to the SAF-chosen [uri] (openOutputStream on IO
     * dispatchers). False on any write failure — callers surface the shared
     * download-failed message.
     */
    suspend fun writeTo(context: Context, uri: Uri, bytes: ByteArray): Boolean = try {
        withContext(Dispatchers.IO) {
            context.contentResolver.openOutputStream(uri)?.use { it.write(bytes) } != null
        }
    } catch (e: CancellationException) {
        throw e
    } catch (_: IOException) {
        false
    } catch (_: SecurityException) {
        false
    }
}
