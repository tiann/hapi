package app.hapi.companion.feature.files

import android.app.Activity
import android.content.Intent
import android.net.Uri
import androidx.activity.ComponentActivity
import androidx.activity.compose.LocalActivityResultRegistryOwner
import androidx.activity.result.ActivityResultRegistry
import androidx.activity.result.ActivityResultRegistryOwner
import androidx.activity.result.contract.ActivityResultContract
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.performClick
import androidx.core.app.ActivityOptionsCompat
import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import androidx.test.platform.app.InstrumentationRegistry
import app.hapi.companion.R
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.wire.FileReadResponse
import app.hapi.protocol.wire.FileSearchResponse
import app.hapi.protocol.wire.GitCommandResponse
import app.hapi.protocol.wire.ListDirectoryResponse
import java.io.File
import java.util.Base64
import java.util.concurrent.CopyOnWriteArrayList
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

/**
 * Device check for pending-download recovery (files foundation review): a
 * download that reached the SAF CreateDocument picker, followed by process
 * death, recovers the file bytes without relaunching the picker — and the
 * system's redelivered Save decision lands in the file. The real DataStore-backed
 * [PendingDownloadPrefs] survives both "processes"; a recording
 * [ActivityResultRegistry] stands in for the system picker window (batch-34
 * v4 lesson: real user gesture order — tap download, process death while the
 * picker is up, then return from the picker).
 */
class FileViewerSaveRecreationTest {

    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    /** The files viewer only reads; recorded for read-count assertions. */
    private class DeviceFilesGateway(private val content: String) : FilesGateway {
        val reads = CopyOnWriteArrayList<String>()

        override suspend fun gitStatus(sessionId: String): GitCommandResponse =
            GitCommandResponse(success = true, stdout = "")

        override suspend fun gitDiffNumstat(sessionId: String, staged: Boolean): GitCommandResponse =
            GitCommandResponse(success = true, stdout = "")

        override suspend fun gitDiffFile(sessionId: String, path: String, staged: Boolean?): GitCommandResponse =
            GitCommandResponse(success = true, stdout = "")

        override suspend fun readFile(sessionId: String, path: String): FileReadResponse {
            reads += path
            return FileReadResponse(success = true, content = content)
        }

        override suspend fun searchFiles(sessionId: String, query: String, limit: Int): FileSearchResponse =
            FileSearchResponse(success = true, files = emptyList())

        override suspend fun listDirectory(sessionId: String, path: String?): ListDirectoryResponse =
            ListDirectoryResponse(success = true, entries = emptyList())
    }

    /** Stands in for the SAF picker window: records launches, delivers one Uri. */
    private class RecordingPickerRegistry : ActivityResultRegistry() {
        val launches = CopyOnWriteArrayList<Pair<String, String>>()
        private var lastRequestCode = -1
        private var lastContract: ActivityResultContract<*, *>? = null

        override fun <I, O> onLaunch(
            requestCode: Int,
            contract: ActivityResultContract<I, O>,
            input: I,
            options: ActivityOptionsCompat?,
        ) {
            @Suppress("UNCHECKED_CAST")
            launches += input as Pair<String, String>
            lastRequestCode = requestCode
            lastContract = contract
        }

        /** Delivers a picked target Uri to the most recent launch. */
        fun returnPickedUri(uri: Uri) {
            @Suppress("UNCHECKED_CAST")
            val contract = lastContract as ActivityResultContract<Pair<String, String>, Uri?>
            dispatchResult(lastRequestCode, contract.parseResult(Activity.RESULT_OK, Intent().setData(uri)))
        }
    }

    @Test
    fun returningFromTheSavePickerAfterProcessRecreationCompletesTheSave() {
        val bytes = "saved after process recreation".toByteArray()
        val gateway = DeviceFilesGateway(Base64.getEncoder().encodeToString(bytes))
        val storeFile = File(context.cacheDir, "save-recreation-${System.nanoTime()}.preferences_pb")
        val target = File(context.cacheDir, "save-recreation-${System.nanoTime()}.md")
        val storeScope = CoroutineScope(Dispatchers.IO + SupervisorJob())
        val observerScope = CoroutineScope(Dispatchers.IO + SupervisorJob())
        val prefs = PendingDownloadPrefs(PreferenceDataStoreFactory.create(scope = storeScope) { storeFile })
        val owner = "viewer:https://device.example:s1:docs/notes.md"
        val persisted = MutableStateFlow<PendingDownloadRequest?>(null)
        val observer = observerScope.launch { prefs.pendingDownload(owner).collect { persisted.value = it } }

        val registry = RecordingPickerRegistry()
        val registryOwner = object : ActivityResultRegistryOwner {
            override val activityResultRegistry: ActivityResultRegistry = registry
        }

        fun buildViewModel(scope: CoroutineScope) = FileViewerViewModel(
            sessionId = "s1",
            path = "docs/notes.md",
            initialStaged = null,
            initialMode = null,
            focusLine = null,
            gateway = gateway,
            scope = scope,
            markdownPreviewSource = kotlinx.coroutines.flow.emptyFlow(),
            onMarkdownPreviewChanged = {},
            pendingDownloadSource = prefs.pendingDownload(owner),
            onPendingDownloadChanged = { prefs.setPendingDownload(owner, it) },
        )

        // One setContent per test (the Compose test environment forbids a
        // second call). "Process death" swaps the ViewModel in place through a
        // state-backed slot read inside the single composition: the Compose
        // saveable registry — and with it the rememberLauncherForActivityResult
        // key — is retained, so the restored launcher receives the redelivered
        // original picker result exactly as a real recreation (which restores
        // saved state) does. A key(epoch) remount would discard that registry
        // and lose the launcher key, which is not what a real relaunch does.
        val firstScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        val secondScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        val processScope = mutableStateOf<CoroutineScope?>(firstScope)
        compose.setContent {
            CompositionLocalProvider(LocalActivityResultRegistryOwner provides registryOwner) {
                HapiTheme {
                    // Fresh ViewModel whenever the scope swaps (the scope itself is
                    // what dies with the process).
                    // remember(scope): a fresh ViewModel whenever the scope
                    // swaps, without re-keying the subtree (which would discard
                    // the saveable registry and the launcher key with it).
                    val scope = requireNotNull(processScope.value)
                    val viewModel = remember(scope) { buildViewModel(scope) }
                    FileViewerScreen(viewModel = viewModel, onBack = {})
                }
            }
        }

        try {
            // Process #1: content loads, the user taps download, the picker
            // opens — then the process dies with the picker still up.
            compose.waitUntil(10_000) { gateway.reads.isNotEmpty() }
            val download = context.getString(R.string.files_download)
            compose.onNodeWithContentDescription(download).performClick()
            compose.waitUntil(10_000) { registry.launches.size == 1 }
            compose.waitUntil(10_000) { persisted.value?.pickerLaunched == true }
            firstScope.cancel()
            compose.runOnIdle { processScope.value = secondScope }

            // Process #2: fresh ViewModel, same DataStore file. The persisted
            // request carries the picker-outstanding marker, so recovery
            // re-runs the fetch but must NOT relaunch the picker — the system
            // redelivers the original result to the restored launcher.
            compose.waitUntil(10_000) { registry.launches.size == 1 }
            compose.waitUntil(10_000) { gateway.reads.size >= 4 }
            compose.waitForIdle()
            assertEquals("recovery must not relaunch the picker", 1, registry.launches.size)

            // The ORIGINAL outstanding picker finally returns with a target:
            // the write goes through the recreated screen, and consuming the
            // payload clears the persisted request.
            registry.returnPickedUri(Uri.fromFile(target))
            compose.waitUntil(10_000) { target.exists() && target.readBytes().contentEquals(bytes) }
            compose.waitUntil(10_000) { persisted.value == null }

            assertEquals(
                "exactly one picker launch, carrying the payload",
                List(1) { "application/octet-stream" to "notes.md" },
                registry.launches,
            )
            // Content + download in process #1, then content + the recovery
            // re-fetch in process #2.
            assertEquals(List(4) { "docs/notes.md" }, gateway.reads.toList())
        } finally {
            firstScope.cancel()
            secondScope.cancel()
            observerScope.cancel()
            storeScope.cancel()
            storeFile.delete()
            target.delete()
        }
    }
}
