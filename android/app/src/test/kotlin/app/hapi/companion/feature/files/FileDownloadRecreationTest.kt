package app.hapi.companion.feature.files

import android.app.Activity
import android.app.Application
import android.content.Intent
import android.net.Uri
import androidx.activity.ComponentActivity
import androidx.activity.compose.LocalActivityResultRegistryOwner
import androidx.activity.compose.setContent
import androidx.activity.result.ActivityResultRegistry
import androidx.activity.result.ActivityResultRegistryOwner
import androidx.activity.result.contract.ActivityResultContract
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.core.app.ActivityOptionsCompat
import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import androidx.test.core.app.ActivityScenario
import app.hapi.companion.R
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.wire.DirectoryEntry
import app.hapi.protocol.wire.FileReadResponse
import app.hapi.protocol.wire.FileSearchResponse
import app.hapi.protocol.wire.GitCommandResponse
import app.hapi.protocol.wire.ListDirectoryResponse
import java.io.File
import java.io.OutputStream
import java.util.Base64
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.firstOrNull
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * End-to-end saved-state + ActivityResultRegistry recreation tests for both
 * download surfaces ([FileViewerScreen] and [FilesScreen]):
 *
 * - Activity recreation with a retained ViewModel must not relaunch an
 *   already-outstanding SAF picker. Run through [ActivityScenario.recreate]:
 *   the activity — and with it the composition — is rebuilt from saved state,
 *   so the screen's saveable picker-outstanding flag is what keeps it from
 *   launching a second picker (a re-set `setContent` on the live activity
 *   keeps the same composition and would prove nothing).
 * - Process death while the SAF picker is open: the recreated screen re-fetches
 *   the bytes, must NOT launch a second picker (the persisted request carries a
 *   picker-outstanding marker), and the system's redelivered original result —
 *   delivered to the original launcher key — writes the recovered bytes.
 * - A request left behind by a download that never reached its picker (the
 *   user left mid-fetch or mid-save) must not pop a picker on the next visit.
 * - A recovery that cannot produce bytes surfaces an error; a cancelled picker
 *   suppresses recovery.
 *
 * Content is mounted on a plain [ComponentActivity] through
 * `ActivityScenario.onActivity { setContent }` (the codebase's Robolectric
 * convention). "Process death" swaps in a fresh ViewModel in place (the slot is
 * read inside the one composition), so the Compose saveable registry — and with
 * it the `rememberLauncherForActivityResult` key — is never discarded and the
 * launcher receives the redelivered original result exactly as a real
 * recreation (which restores saved state) does.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = Application::class, qualifiers = "en-w412dp-h915dp-xxhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class FileDownloadRecreationTest {

    @get:Rule
    val compose = createEmptyComposeRule()

    @get:Rule
    val tmp = TemporaryFolder()

    /** Stands in for the system picker window: records launches, delivers results. */
    private class RecordingPickerRegistry : ActivityResultRegistry() {
        val launches = CopyOnWriteArrayList<Pair<String, String>>()
        var lastRequestCode: Int = -1
            private set

        override fun <I, O> onLaunch(
            requestCode: Int,
            contract: ActivityResultContract<I, O>,
            input: I,
            options: ActivityOptionsCompat?,
        ) {
            @Suppress("UNCHECKED_CAST")
            launches += input as Pair<String, String>
            lastRequestCode = requestCode
        }

        fun deliverResult(requestCode: Int, uri: Uri?) {
            if (uri != null) {
                dispatchResult(requestCode, Activity.RESULT_OK, Intent().setData(uri))
            } else {
                dispatchResult(requestCode, Activity.RESULT_CANCELED, null)
            }
        }
    }

    /**
     * One composition, mounted once. The two slots are read inside that
     * composition, so swapping a ViewModel recomposes the screen in place — the
     * Compose saveable registry is never discarded, which keeps the
     * `rememberLauncherForActivityResult` key stable across the swap exactly as
     * a real activity recreation (which restores saved state) does.
     */
    private class Mount(val registry: RecordingPickerRegistry) {
        var viewer by mutableStateOf<FileViewerViewModel?>(null)
        var files by mutableStateOf<FilesViewModel?>(null)
    }

    private fun mountContent(scenario: ActivityScenario<ComponentActivity>, mount: Mount) {
        scenario.onActivity { activity ->
            activity.setContent {
                CompositionLocalProvider(
                    LocalActivityResultRegistryOwner provides object : ActivityResultRegistryOwner {
                        override val activityResultRegistry: ActivityResultRegistry = mount.registry
                    },
                ) {
                    HapiTheme {
                        mount.viewer?.let { FileViewerScreen(viewModel = it, onBack = {}) }
                        mount.files?.let { FilesScreen(viewModel = it, onBack = {}, onOpenFile = { _, _ -> }) }
                    }
                }
            }
        }
        compose.waitForIdle()
    }

    /**
     * A real activity recreation: the activity is rebuilt from its saved state
     * (fresh composition, saveable flags restored, `mount.registry` kept), then
     * the content is mounted again on the new instance as the Navigation host
     * would.
     */
    private fun recreate(scenario: ActivityScenario<ComponentActivity>, mount: Mount) {
        scenario.recreate()
        mountContent(scenario, mount)
        compose.waitForIdle()
    }

    /** Swaps in a fresh ViewModel "process" (recomposes the screen in place). */
    private fun swapViewModel(mount: Mount, action: () -> Unit) {
        action()
        compose.waitForIdle()
    }

    private class ControllableFilesGateway(private val bytes: ByteArray) : FilesGateway {
        val reads = CopyOnWriteArrayList<String>()
        var readGate: CompletableDeferred<Unit>? = null
        var failReads: String? = null

        override suspend fun gitStatus(sessionId: String): GitCommandResponse =
            GitCommandResponse(success = true, stdout = "")

        override suspend fun gitDiffNumstat(sessionId: String, staged: Boolean): GitCommandResponse =
            GitCommandResponse(success = true, stdout = "")

        override suspend fun gitDiffFile(sessionId: String, path: String, staged: Boolean?): GitCommandResponse =
            GitCommandResponse(success = true, stdout = "")

        override suspend fun readFile(sessionId: String, path: String): FileReadResponse {
            reads += path
            readGate?.await()
            failReads?.let { return FileReadResponse(success = false, error = it) }
            return FileReadResponse(success = true, content = Base64.getEncoder().encodeToString(bytes))
        }

        override suspend fun searchFiles(sessionId: String, query: String, limit: Int): FileSearchResponse =
            FileSearchResponse(success = true, files = emptyList())

        override suspend fun listDirectory(sessionId: String, path: String?): ListDirectoryResponse =
            ListDirectoryResponse(
                success = true,
                entries = listOf(DirectoryEntry(name = "notes.md", type = "file", size = bytes.size.toLong())),
            )
    }

    /** Polls on wall-clock time as well as Compose idleness (DataStore IO). */
    private fun awaitCondition(timeoutMs: Long = 5_000, what: String = "condition", condition: () -> Boolean) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (!condition()) {
            if (System.currentTimeMillis() > deadline) {
                throw androidx.compose.ui.test.ComposeTimeoutException(
                    "$what still not satisfied after $timeoutMs ms",
                )
            }
            Thread.sleep(20)
            compose.waitForIdle()
        }
    }

    private fun string(scenario: ActivityScenario<ComponentActivity>, id: Int, vararg args: Any): String {
        var value = ""
        scenario.onActivity { value = it.getString(id, *args) }
        return value
    }

    // ======================================================= viewer ==

    @Test
    fun fileViewerActivityRecreationDoesNotRelaunchOutstandingPicker() {
        val bytes = "viewer retained across recreation".toByteArray()
        val gateway = ControllableFilesGateway(bytes)
        val target = File(tmp.root, "viewer-retained-out.md")
        val vmScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        val viewModel = FileViewerViewModel(
            sessionId = "s1",
            path = "docs/notes.md",
            initialStaged = null,
            initialMode = ViewerMode.FILE,
            focusLine = null,
            gateway = gateway,
            scope = vmScope,
        )
        val mount = Mount(RecordingPickerRegistry())

        ActivityScenario.launch(ComponentActivity::class.java).use { scenario ->
            try {
                mount.viewer = viewModel
                mountContent(scenario, mount)
                awaitCondition { gateway.reads.isNotEmpty() }
                val downloadLabel = string(scenario, R.string.files_download)
                compose.onNodeWithContentDescription(downloadLabel).performClick()
                awaitCondition { mount.registry.launches.size == 1 }

                // Real recreation over the SAME retained ViewModel: the
                // composition is rebuilt from saved state, the picker-outstanding
                // flag comes back with it, and the effect must not launch a
                // second picker over the one the system still owes a result for.
                recreate(scenario, mount)
                assertEquals("no second picker after recreation", 1, mount.registry.launches.size)

                // The ORIGINAL outstanding picker returns a destination URI.
                val requestCode = mount.registry.lastRequestCode
                scenario.onActivity { mount.registry.deliverResult(requestCode, Uri.fromFile(target)) }
                awaitCondition { target.exists() && target.readBytes().contentEquals(bytes) }
                assertEquals("still no second picker", 1, mount.registry.launches.size)
            } finally {
                vmScope.cancel()
            }
        }
    }

    @Test
    fun fileViewerProcessDeathWaitsForTheOriginalPickerResultInsteadOfRelaunching() {
        val bytes = "recovered after process death".toByteArray()
        val gateway = ControllableFilesGateway(bytes)
        val storeFile = File(tmp.root, "viewer-death.preferences_pb")
        val target = File(tmp.root, "viewer-death-out.md")
        val storeScope = CoroutineScope(Dispatchers.IO + SupervisorJob())
        val observerScope = CoroutineScope(Dispatchers.IO + SupervisorJob())
        val firstScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        val secondScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        val prefs = PendingDownloadPrefs(PreferenceDataStoreFactory.create(scope = storeScope) { storeFile })
        val owner = "viewer:https://hub.example:s1:docs/notes.md"
        val persisted = MutableStateFlow<PendingDownloadRequest?>(null)
        observerScope.launch { prefs.pendingDownload(owner).collect { persisted.value = it } }

        fun newViewModel(scope: CoroutineScope) = FileViewerViewModel(
            sessionId = "s1",
            path = "docs/notes.md",
            initialStaged = null,
            initialMode = ViewerMode.FILE,
            focusLine = null,
            gateway = gateway,
            scope = scope,
            pendingDownloadSource = prefs.pendingDownload(owner),
            onPendingDownloadChanged = { prefs.setPendingDownload(owner, it) },
        )

        val registry = RecordingPickerRegistry()
        val mount = Mount(registry)

        ActivityScenario.launch(ComponentActivity::class.java).use { scenario ->
            try {
                // Process #1: content loads, download starts, picker opens, the
                // picker-outstanding marker is persisted — then the process dies.
                mount.viewer = newViewModel(firstScope)
                mountContent(scenario, mount)
                awaitCondition { gateway.reads.isNotEmpty() }
                val downloadLabel = string(scenario, R.string.files_download)
                compose.onNodeWithContentDescription(downloadLabel).performClick()
                awaitCondition { registry.launches.size == 1 }
                awaitCondition { persisted.value?.pickerLaunched == true }
                val requestCode = registry.lastRequestCode

                // Simulate process death with the picker still open.
                firstScope.cancel()
                // Recovery fetch stays blocked so the ORIGINAL result can arrive first.
                val recoveryGate = CompletableDeferred<Unit>()
                gateway.readGate = recoveryGate
                swapViewModel(mount) { mount.viewer = newViewModel(secondScope) }

                // Process #2 has re-fetched nothing yet; must not launch a picker.
                assertEquals("recovery must not relaunch the picker", 1, registry.launches.size)

                // The system redelivers the ORIGINAL result to the restored launcher.
                scenario.onActivity { registry.deliverResult(requestCode, Uri.fromFile(target)) }

                // Recovery completes and the retained URI receives the bytes.
                recoveryGate.complete(Unit)
                awaitCondition { target.exists() && target.readBytes().contentEquals(bytes) }
                awaitCondition { persisted.value == null }
                assertEquals("still no second picker", 1, registry.launches.size)
            } finally {
                firstScope.cancel()
                secondScope.cancel()
                observerScope.cancel()
                storeScope.cancel()
            }
        }
    }

    @Test
    fun fileViewerColdStartPickerResultBeforeDataStoreReadStillRecovers() {
        // Cold process death with Dispatchers.Default (production holder scope):
        // the SAF picker result is redelivered BEFORE start()'s async DataStore
        // read finishes. markPickerResultReceived must defer clearing DataStore
        // until recovery reads the persisted request, or recovery reads null and
        // leaves the created document empty.
        val bytes = "cold-start viewer recovery bytes".toByteArray()
        val gateway = ControllableFilesGateway(bytes)
        val storeFile = File(tmp.root, "viewer-cold-race.preferences_pb")
        val target = File(tmp.root, "viewer-cold-race-out.md")
        val storeScope = CoroutineScope(Dispatchers.IO + SupervisorJob())
        val observerScope = CoroutineScope(Dispatchers.IO + SupervisorJob())
        val firstScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        val secondScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val prefs = PendingDownloadPrefs(PreferenceDataStoreFactory.create(scope = storeScope) { storeFile })
        val owner = "viewer:https://hub.example:s1:docs/notes.md"
        val persisted = MutableStateFlow<PendingDownloadRequest?>(null)
        observerScope.launch { prefs.pendingDownload(owner).collect { persisted.value = it } }

        val registry = RecordingPickerRegistry()
        val mount = Mount(registry)

        ActivityScenario.launch(ComponentActivity::class.java).use { scenario ->
            try {
                mount.viewer = FileViewerViewModel(
                    sessionId = "s1",
                    path = "docs/notes.md",
                    initialStaged = null,
                    initialMode = ViewerMode.FILE,
                    focusLine = null,
                    gateway = gateway,
                    scope = firstScope,
                    pendingDownloadSource = prefs.pendingDownload(owner),
                    onPendingDownloadChanged = { prefs.setPendingDownload(owner, it) },
                )
                mountContent(scenario, mount)
                awaitCondition { gateway.reads.isNotEmpty() }
                val downloadLabel = string(scenario, R.string.files_download)
                compose.onNodeWithContentDescription(downloadLabel).performClick()
                awaitCondition { registry.launches.size == 1 }
                awaitCondition { persisted.value?.pickerLaunched == true }
                val requestCode = registry.lastRequestCode

                firstScope.cancel()
                val storeReadGate = CompletableDeferred<Unit>()
                val storeReadStarted = CompletableDeferred<Unit>()
                val clearedBeforeRead = AtomicBoolean(false)
                val gatedSource = flow {
                    storeReadStarted.complete(Unit)
                    storeReadGate.await()
                    emit(prefs.pendingDownload(owner).firstOrNull())
                }
                swapViewModel(mount) {
                    mount.viewer = FileViewerViewModel(
                        sessionId = "s1",
                        path = "docs/notes.md",
                        initialStaged = null,
                        initialMode = ViewerMode.FILE,
                        focusLine = null,
                        gateway = gateway,
                        scope = secondScope,
                        pendingDownloadSource = gatedSource,
                        onPendingDownloadChanged = {
                            if (it == null && !storeReadGate.isCompleted) clearedBeforeRead.set(true)
                            prefs.setPendingDownload(owner, it)
                        },
                    )
                }
                awaitCondition(what = "startup DataStore read started") { storeReadStarted.isCompleted }

                // Redeliver the SAF result BEFORE the cold DataStore read settles.
                scenario.onActivity { registry.deliverResult(requestCode, Uri.fromFile(target)) }
                compose.waitForIdle()
                assertEquals(
                    "persisted request must survive until startup recovery reads it",
                    true,
                    persisted.value?.pickerLaunched,
                )

                // Release the cold DataStore read: bytes recover and write to target.
                storeReadGate.complete(Unit)
                awaitCondition { target.exists() && target.readBytes().contentEquals(bytes) }
                awaitCondition { persisted.value == null }
                assertFalse("clear must not run before startup recovery reads DataStore", clearedBeforeRead.get())
                assertEquals("still no second picker", 1, registry.launches.size)
            } finally {
                firstScope.cancel()
                secondScope.cancel()
                observerScope.cancel()
                storeScope.cancel()
            }
        }
    }

    @Test
    fun fileViewerSurfacesRecoveryFailureWhenFetchFailsAfterUriReturned() {
        val bytes = "initial".toByteArray()
        val gateway = ControllableFilesGateway(bytes)
        val storeFile = File(tmp.root, "viewer-fail.preferences_pb")
        val target = File(tmp.root, "viewer-fail-out.md")
        val storeScope = CoroutineScope(Dispatchers.IO + SupervisorJob())
        val observerScope = CoroutineScope(Dispatchers.IO + SupervisorJob())
        val firstScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        val secondScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        val prefs = PendingDownloadPrefs(PreferenceDataStoreFactory.create(scope = storeScope) { storeFile })
        val owner = "viewer:https://hub.example:s1:docs/notes.md"
        val persisted = MutableStateFlow<PendingDownloadRequest?>(null)
        observerScope.launch { prefs.pendingDownload(owner).collect { persisted.value = it } }

        fun newViewModel(scope: CoroutineScope) = FileViewerViewModel(
            sessionId = "s1",
            path = "docs/notes.md",
            initialStaged = null,
            initialMode = ViewerMode.FILE,
            focusLine = null,
            gateway = gateway,
            scope = scope,
            pendingDownloadSource = prefs.pendingDownload(owner),
            onPendingDownloadChanged = { prefs.setPendingDownload(owner, it) },
        )

        val registry = RecordingPickerRegistry()
        val mount = Mount(registry)

        ActivityScenario.launch(ComponentActivity::class.java).use { scenario ->
            try {
                mount.viewer = newViewModel(firstScope)
                mountContent(scenario, mount)
                awaitCondition { gateway.reads.isNotEmpty() }
                val downloadLabel = string(scenario, R.string.files_download)
                val failedTitle = string(scenario, R.string.files_download_failed)
                compose.onNodeWithContentDescription(downloadLabel).performClick()
                awaitCondition { registry.launches.size == 1 }
                awaitCondition { persisted.value?.pickerLaunched == true }
                val requestCode = registry.lastRequestCode

                firstScope.cancel()
                gateway.failReads = "file vanished"
                swapViewModel(mount) { mount.viewer = newViewModel(secondScope) }

                scenario.onActivity { registry.deliverResult(requestCode, Uri.fromFile(target)) }

                awaitCondition {
                    runCatching {
                        compose.onNodeWithText("$failedTitle: file vanished").assertIsDisplayed()
                    }.isSuccess
                }
                assertEquals("no second picker", 1, registry.launches.size)
                assertFalse("no empty document written", target.exists())
            } finally {
                firstScope.cancel()
                secondScope.cancel()
                observerScope.cancel()
                storeScope.cancel()
            }
        }
    }

    @Test
    fun fileViewerPickerCancelAfterProcessDeathSuppressesRecovery() {
        val bytes = "cancel me".toByteArray()
        val gateway = ControllableFilesGateway(bytes)
        val storeFile = File(tmp.root, "viewer-cancel.preferences_pb")
        val storeScope = CoroutineScope(Dispatchers.IO + SupervisorJob())
        val observerScope = CoroutineScope(Dispatchers.IO + SupervisorJob())
        val firstScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        val secondScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        val prefs = PendingDownloadPrefs(PreferenceDataStoreFactory.create(scope = storeScope) { storeFile })
        val owner = "viewer:https://hub.example:s1:docs/notes.md"
        val persisted = MutableStateFlow<PendingDownloadRequest?>(null)
        observerScope.launch { prefs.pendingDownload(owner).collect { persisted.value = it } }

        fun newViewModel(scope: CoroutineScope) = FileViewerViewModel(
            sessionId = "s1",
            path = "docs/notes.md",
            initialStaged = null,
            initialMode = ViewerMode.FILE,
            focusLine = null,
            gateway = gateway,
            scope = scope,
            pendingDownloadSource = prefs.pendingDownload(owner),
            onPendingDownloadChanged = { prefs.setPendingDownload(owner, it) },
        )

        val registry = RecordingPickerRegistry()
        val mount = Mount(registry)

        ActivityScenario.launch(ComponentActivity::class.java).use { scenario ->
            try {
                mount.viewer = newViewModel(firstScope)
                mountContent(scenario, mount)
                awaitCondition { gateway.reads.isNotEmpty() }
                val downloadLabel = string(scenario, R.string.files_download)
                compose.onNodeWithContentDescription(downloadLabel).performClick()
                awaitCondition { registry.launches.size == 1 }
                awaitCondition { persisted.value?.pickerLaunched == true }
                val requestCode = registry.lastRequestCode

                // Process death with the picker open, then the user CANCELS.
                firstScope.cancel()
                swapViewModel(mount) { mount.viewer = newViewModel(secondScope) }
                scenario.onActivity { registry.deliverResult(requestCode, null) }

                awaitCondition { persisted.value == null }
                compose.waitForIdle()
                assertEquals("no picker after cancel", 1, registry.launches.size)
            } finally {
                firstScope.cancel()
                secondScope.cancel()
                observerScope.cancel()
                storeScope.cancel()
            }
        }
    }

    @Test
    fun fileViewerLeavingMidSaveLeavesNoRequestForTheNextVisit() {
        // The picker returned a URI and the bytes are being written when the
        // user leaves (ViewModel cleared, write cancelled). The persisted
        // request must not outlive that: the next open would resume it and pop
        // a picker nobody asked for. Once the result is in, the request has
        // served its purpose and is cleared before the write runs.
        val bytes = "saved unless the screen leaves mid-write".toByteArray()
        val gateway = ControllableFilesGateway(bytes)
        val storeFile = File(tmp.root, "viewer-mid-save.preferences_pb")
        val target = File(tmp.root, "viewer-mid-save-out.md")
        val storeScope = CoroutineScope(Dispatchers.IO + SupervisorJob())
        val observerScope = CoroutineScope(Dispatchers.IO + SupervisorJob())
        val firstScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        val secondScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        val prefs = PendingDownloadPrefs(PreferenceDataStoreFactory.create(scope = storeScope) { storeFile })
        val owner = "viewer:https://hub.example:s1:docs/notes.md"
        val persisted = MutableStateFlow<PendingDownloadRequest?>(null)
        observerScope.launch { prefs.pendingDownload(owner).collect { persisted.value = it } }

        fun newViewModel(scope: CoroutineScope) = FileViewerViewModel(
            sessionId = "s1",
            path = "docs/notes.md",
            initialStaged = null,
            initialMode = ViewerMode.FILE,
            focusLine = null,
            gateway = gateway,
            scope = scope,
            pendingDownloadSource = prefs.pendingDownload(owner),
            onPendingDownloadChanged = { prefs.setPendingDownload(owner, it) },
        )

        // Stands in for a slow SAF provider: the save write blocks until released.
        val writeStarted = CompletableDeferred<Unit>()
        val releaseWrite = CompletableDeferred<Unit>()
        val blockingStream = object : OutputStream() {
            override fun write(b: Int) = block()
            override fun write(b: ByteArray, off: Int, len: Int) = block()
            private fun block() {
                writeStarted.complete(Unit)
                runBlocking { releaseWrite.await() }
            }
        }

        val registry = RecordingPickerRegistry()
        val mount = Mount(registry)

        ActivityScenario.launch(ComponentActivity::class.java).use { scenario ->
            try {
                mount.viewer = newViewModel(firstScope)
                mountContent(scenario, mount)
                awaitCondition { gateway.reads.isNotEmpty() }
                val downloadLabel = string(scenario, R.string.files_download)
                compose.onNodeWithContentDescription(downloadLabel).performClick()
                awaitCondition { registry.launches.size == 1 }
                awaitCondition { persisted.value?.pickerLaunched == true }
                val requestCode = registry.lastRequestCode
                val uri = Uri.fromFile(target)
                scenario.onActivity { shadowOf(it.contentResolver).registerOutputStream(uri, blockingStream) }

                // The picker returns a destination; the save write starts and stalls.
                scenario.onActivity { registry.deliverResult(requestCode, uri) }
                awaitCondition(what = "save write started") { writeStarted.isCompleted }

                // The result is in hand: the request must already be gone,
                // before the write has had a chance to complete or fail.
                awaitCondition(what = "persisted request cleared once the picker returned") { persisted.value == null }
                assertEquals(1, registry.launches.size)

                // The user leaves while the write is still running; the write
                // is cancelled with the screen and never consumes the payload.
                mount.viewer = null
                compose.waitForIdle()
                firstScope.cancel()
                releaseWrite.complete(Unit)

                // Next open of the same file: nothing to resume, no picker.
                val second = newViewModel(secondScope)
                mount.viewer = second
                compose.waitForIdle()
                awaitCondition { second.download.value.recoveryChecked }
                compose.waitForIdle()
                assertFalse("no recovery fetch", second.download.value.fetching)
                assertNull("no ready payload", second.download.value.ready)
                assertEquals("no picker on the next visit", 1, registry.launches.size)
            } finally {
                releaseWrite.complete(Unit)
                firstScope.cancel()
                secondScope.cancel()
                observerScope.cancel()
                storeScope.cancel()
            }
        }
    }

    @Test
    fun fileViewerErrorSnackbarClearsTheErrorWhenRecreatedMidDisplay() {
        // The error snackbar is showing when the activity is recreated: the
        // effect waiting on it is cancelled. The error must still be cleared,
        // or the rebuilt screen pops the same snackbar a second time.
        val gateway = ControllableFilesGateway("x".toByteArray())
        val vmScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        val viewModel = FileViewerViewModel(
            sessionId = "s1",
            path = "docs/notes.md",
            initialStaged = null,
            initialMode = ViewerMode.FILE,
            focusLine = null,
            gateway = gateway,
            scope = vmScope,
        )
        val mount = Mount(RecordingPickerRegistry())

        ActivityScenario.launch(ComponentActivity::class.java).use { scenario ->
            try {
                mount.viewer = viewModel
                mountContent(scenario, mount)
                awaitCondition { gateway.reads.isNotEmpty() }
                // Only the download re-fetch fails (the content itself loaded).
                gateway.failReads = "file vanished"
                val downloadLabel = string(scenario, R.string.files_download)
                val failedTitle = string(scenario, R.string.files_download_failed)
                val message = "$failedTitle: file vanished"

                compose.onNodeWithContentDescription(downloadLabel).performClick()
                // Hold the clock from here on so the snackbar's auto-dismiss
                // never fires; frames are driven by hand while waiting for it.
                compose.mainClock.autoAdvance = false
                awaitCondition(what = "error snackbar shown") {
                    compose.mainClock.advanceTimeByFrame()
                    runCatching { compose.onNodeWithText(message).assertIsDisplayed() }.isSuccess
                }

                recreate(scenario, mount)
                compose.mainClock.advanceTimeBy(64)

                assertNull("error cleared despite the cancelled snackbar", viewModel.download.value.error)
                compose.onNodeWithText(message).assertDoesNotExist()
            } finally {
                compose.mainClock.autoAdvance = true
                vmScope.cancel()
            }
        }
    }

    // ======================================================= files ==

    @Test
    fun filesScreenActivityRecreationDoesNotRelaunchOutstandingPicker() {
        val bytes = "files retained across recreation".toByteArray()
        val gateway = ControllableFilesGateway(bytes)
        val target = File(tmp.root, "files-retained-out.md")
        val vmScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        val viewModel = FilesViewModel(sessionId = "s1", gateway = gateway, scope = vmScope)
        val mount = Mount(RecordingPickerRegistry())

        ActivityScenario.launch(ComponentActivity::class.java).use { scenario ->
            try {
                mount.files = viewModel
                mountContent(scenario, mount)
                compose.onNodeWithText(string(scenario, R.string.files_tab_browse)).performClick()
                awaitCondition { viewModel.browse.value.rows.any { it is BrowseRow.File } }
                compose.waitForIdle()
                val downloadNamed = string(scenario, R.string.files_download_named, "notes.md")
                compose.onNodeWithContentDescription(downloadNamed).performClick()
                awaitCondition { mount.registry.launches.size == 1 }

                // Real recreation over the SAME retained ViewModel: the
                // composition is rebuilt from saved state, the picker-outstanding
                // flag comes back with it, and the effect must not launch a
                // second picker over the one the system still owes a result for.
                recreate(scenario, mount)
                assertEquals("no second picker after recreation", 1, mount.registry.launches.size)

                val requestCode = mount.registry.lastRequestCode
                scenario.onActivity { mount.registry.deliverResult(requestCode, Uri.fromFile(target)) }
                awaitCondition { target.exists() && target.readBytes().contentEquals(bytes) }
                assertEquals("still no second picker", 1, mount.registry.launches.size)
            } finally {
                vmScope.cancel()
            }
        }
    }

    @Test
    fun filesScreenLeavingMidFetchDoesNotPopThePickerOnTheNextVisit() {
        // The user taps download and leaves while the bytes are still loading
        // (ViewModel cleared). The request persisted before the fetch outlives
        // the screen although its picker never opened; the next visit must
        // drop it instead of resuming the fetch, which would pop the SAF
        // picker with no user action.
        val bytes = "orphan".toByteArray()
        val gateway = ControllableFilesGateway(bytes)
        val storeFile = File(tmp.root, "files-orphan.preferences_pb")
        val storeScope = CoroutineScope(Dispatchers.IO + SupervisorJob())
        val observerScope = CoroutineScope(Dispatchers.IO + SupervisorJob())
        val firstScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        val secondScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        val prefs = PendingDownloadPrefs(PreferenceDataStoreFactory.create(scope = storeScope) { storeFile })
        val owner = "files:https://hub.example:s1"
        val persisted = MutableStateFlow<PendingDownloadRequest?>(null)
        observerScope.launch { prefs.pendingDownload(owner).collect { persisted.value = it } }

        fun newViewModel(scope: CoroutineScope) = FilesViewModel(
            sessionId = "s1",
            gateway = gateway,
            scope = scope,
            pendingDownloadSource = prefs.pendingDownload(owner),
            onPendingDownloadChanged = { prefs.setPendingDownload(owner, it) },
        )

        val registry = RecordingPickerRegistry()
        val mount = Mount(registry)

        ActivityScenario.launch(ComponentActivity::class.java).use { scenario ->
            try {
                mount.files = newViewModel(firstScope)
                mountContent(scenario, mount)
                compose.onNodeWithText(string(scenario, R.string.files_tab_browse)).performClick()
                awaitCondition { mount.files!!.browse.value.rows.any { it is BrowseRow.File } }
                compose.waitForIdle()

                // Fetch stays blocked → the picker never opens.
                gateway.readGate = CompletableDeferred()
                val downloadNamed = string(scenario, R.string.files_download_named, "notes.md")
                compose.onNodeWithContentDescription(downloadNamed).performClick()
                awaitCondition(what = "request persisted before the fetch") { persisted.value != null }
                assertEquals("picker never opened", 0, registry.launches.size)

                // User backs out (ViewModel cleared) … later, they open this
                // session's files screen again.
                firstScope.cancel()
                gateway.readGate = null
                val second = newViewModel(secondScope)
                mount.files = second
                compose.waitForIdle()
                awaitCondition { second.downloads.value.recoveryChecked }
                compose.waitForIdle()

                val downloads = second.downloads.value
                assertNull("no recovery fetch", downloads.inFlightPath)
                assertNull("no payload → nothing to launch the picker with", downloads.ready)
                assertNull(downloads.error)
                awaitCondition(what = "leftover request cleared") { persisted.value == null }
                assertEquals("no picker on the next visit", 0, registry.launches.size)
            } finally {
                firstScope.cancel()
                secondScope.cancel()
                observerScope.cancel()
                storeScope.cancel()
            }
        }
    }

    @Test
    fun filesScreenProcessDeathWaitsForTheOriginalPickerResultInsteadOfRelaunching() {
        val bytes = "files screen recovered bytes".toByteArray()
        val gateway = ControllableFilesGateway(bytes)
        val storeFile = File(tmp.root, "files-death.preferences_pb")
        val target = File(tmp.root, "files-death-out.md")
        val storeScope = CoroutineScope(Dispatchers.IO + SupervisorJob())
        val observerScope = CoroutineScope(Dispatchers.IO + SupervisorJob())
        val firstScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        val secondScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        val prefs = PendingDownloadPrefs(PreferenceDataStoreFactory.create(scope = storeScope) { storeFile })
        val owner = "files:https://hub.example:s1"
        val persisted = MutableStateFlow<PendingDownloadRequest?>(null)
        observerScope.launch { prefs.pendingDownload(owner).collect { persisted.value = it } }

        fun newViewModel(scope: CoroutineScope) = FilesViewModel(
            sessionId = "s1",
            gateway = gateway,
            scope = scope,
            pendingDownloadSource = prefs.pendingDownload(owner),
            onPendingDownloadChanged = { prefs.setPendingDownload(owner, it) },
        )

        val registry = RecordingPickerRegistry()
        val mount = Mount(registry)

        ActivityScenario.launch(ComponentActivity::class.java).use { scenario ->
            try {
                val firstVm = newViewModel(firstScope)
                mount.files = firstVm
                mountContent(scenario, mount)
                compose.onNodeWithText(string(scenario, R.string.files_tab_browse)).performClick()
                awaitCondition { firstVm.browse.value.rows.any { it is BrowseRow.File } }
                compose.waitForIdle()
                val downloadNamed = string(scenario, R.string.files_download_named, "notes.md")
                compose.onNodeWithContentDescription(downloadNamed).performClick()
                awaitCondition { registry.launches.size == 1 }
                awaitCondition { persisted.value?.pickerLaunched == true }
                val requestCode = registry.lastRequestCode

                firstScope.cancel()
                val recoveryGate = CompletableDeferred<Unit>()
                gateway.readGate = recoveryGate
                swapViewModel(mount) { mount.files = newViewModel(secondScope) }

                assertEquals("recovery must not relaunch the picker", 1, registry.launches.size)

                scenario.onActivity { registry.deliverResult(requestCode, Uri.fromFile(target)) }
                recoveryGate.complete(Unit)
                awaitCondition { target.exists() && target.readBytes().contentEquals(bytes) }
                awaitCondition { persisted.value == null }
                assertEquals("still no second picker", 1, registry.launches.size)
            } finally {
                firstScope.cancel()
                secondScope.cancel()
                observerScope.cancel()
                storeScope.cancel()
            }
        }
    }

    @Test
    fun filesScreenColdStartPickerResultBeforeDataStoreReadStillRecovers() {
        // Cold process death with Dispatchers.Default (production holder scope):
        // the SAF picker result is redelivered BEFORE start()'s async DataStore
        // read finishes. markPickerResultReceived must defer clearing DataStore
        // until recovery reads the persisted request, or recovery reads null and
        // leaves the created document empty.
        val bytes = "cold-start files recovery bytes".toByteArray()
        val gateway = ControllableFilesGateway(bytes)
        val storeFile = File(tmp.root, "files-cold-race.preferences_pb")
        val target = File(tmp.root, "files-cold-race-out.md")
        val storeScope = CoroutineScope(Dispatchers.IO + SupervisorJob())
        val observerScope = CoroutineScope(Dispatchers.IO + SupervisorJob())
        val firstScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        val secondScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val prefs = PendingDownloadPrefs(PreferenceDataStoreFactory.create(scope = storeScope) { storeFile })
        val owner = "files:https://hub.example:s1"
        val persisted = MutableStateFlow<PendingDownloadRequest?>(null)
        observerScope.launch { prefs.pendingDownload(owner).collect { persisted.value = it } }

        val registry = RecordingPickerRegistry()
        val mount = Mount(registry)

        ActivityScenario.launch(ComponentActivity::class.java).use { scenario ->
            try {
                val firstVm = FilesViewModel(
                    sessionId = "s1",
                    gateway = gateway,
                    scope = firstScope,
                    pendingDownloadSource = prefs.pendingDownload(owner),
                    onPendingDownloadChanged = { prefs.setPendingDownload(owner, it) },
                )
                mount.files = firstVm
                mountContent(scenario, mount)
                compose.onNodeWithText(string(scenario, R.string.files_tab_browse)).performClick()
                awaitCondition { firstVm.browse.value.rows.any { it is BrowseRow.File } }
                compose.waitForIdle()
                val downloadNamed = string(scenario, R.string.files_download_named, "notes.md")
                compose.onNodeWithContentDescription(downloadNamed).performClick()
                awaitCondition { registry.launches.size == 1 }
                awaitCondition { persisted.value?.pickerLaunched == true }
                val requestCode = registry.lastRequestCode

                firstScope.cancel()
                val storeReadGate = CompletableDeferred<Unit>()
                val storeReadStarted = CompletableDeferred<Unit>()
                val clearedBeforeRead = AtomicBoolean(false)
                val gatedSource = flow {
                    storeReadStarted.complete(Unit)
                    storeReadGate.await()
                    emit(prefs.pendingDownload(owner).firstOrNull())
                }
                swapViewModel(mount) {
                    mount.files = FilesViewModel(
                        sessionId = "s1",
                        gateway = gateway,
                        scope = secondScope,
                        pendingDownloadSource = gatedSource,
                        onPendingDownloadChanged = {
                            if (it == null && !storeReadGate.isCompleted) clearedBeforeRead.set(true)
                            prefs.setPendingDownload(owner, it)
                        },
                    )
                }
                awaitCondition(what = "startup DataStore read started") { storeReadStarted.isCompleted }

                // Redeliver the SAF result BEFORE the cold DataStore read settles.
                scenario.onActivity { registry.deliverResult(requestCode, Uri.fromFile(target)) }
                compose.waitForIdle()
                assertEquals(
                    "persisted request must survive until startup recovery reads it",
                    true,
                    persisted.value?.pickerLaunched,
                )

                // Release the cold DataStore read: bytes recover and write to target.
                storeReadGate.complete(Unit)
                awaitCondition { target.exists() && target.readBytes().contentEquals(bytes) }
                awaitCondition { persisted.value == null }
                assertFalse("clear must not run before startup recovery reads DataStore", clearedBeforeRead.get())
                assertEquals("still no second picker", 1, registry.launches.size)
            } finally {
                firstScope.cancel()
                secondScope.cancel()
                observerScope.cancel()
                storeScope.cancel()
            }
        }
    }

    @Test
    fun filesScreenSurfacesErrorWhenPersistedRequestMissingAfterUriReturned() {
        val bytes = "initial".toByteArray()
        val gateway = ControllableFilesGateway(bytes)
        val storeFile = File(tmp.root, "files-missing.preferences_pb")
        val target = File(tmp.root, "files-missing-out.md")
        val storeScope = CoroutineScope(Dispatchers.IO + SupervisorJob())
        val observerScope = CoroutineScope(Dispatchers.IO + SupervisorJob())
        val firstScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        val secondScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        val prefs = PendingDownloadPrefs(PreferenceDataStoreFactory.create(scope = storeScope) { storeFile })
        val owner = "files:https://hub.example:s1"
        val persisted = MutableStateFlow<PendingDownloadRequest?>(null)
        observerScope.launch { prefs.pendingDownload(owner).collect { persisted.value = it } }

        val registry = RecordingPickerRegistry()
        val mount = Mount(registry)
        val firstVm = FilesViewModel(
            sessionId = "s1",
            gateway = gateway,
            scope = firstScope,
            pendingDownloadSource = prefs.pendingDownload(owner),
            onPendingDownloadChanged = { prefs.setPendingDownload(owner, it) },
        )

        ActivityScenario.launch(ComponentActivity::class.java).use { scenario ->
            try {
                mount.files = firstVm
                mountContent(scenario, mount)
                val failedTitle = string(scenario, R.string.files_download_failed)
                val failedDefault = string(scenario, R.string.files_download_failed_default)
                compose.onNodeWithText(string(scenario, R.string.files_tab_browse)).performClick()
                awaitCondition { firstVm.browse.value.rows.any { it is BrowseRow.File } }
                compose.waitForIdle()
                val downloadNamed = string(scenario, R.string.files_download_named, "notes.md")
                compose.onNodeWithContentDescription(downloadNamed).performClick()
                awaitCondition { registry.launches.size == 1 }
                awaitCondition { persisted.value?.pickerLaunched == true }
                val requestCode = registry.lastRequestCode

                // The persisted request is gone when process #2 starts (lost or
                // corrupt entry): the returned URI cannot be fulfilled.
                firstScope.cancel()
                swapViewModel(mount) { mount.files = FilesViewModel(sessionId = "s1", gateway = gateway, scope = secondScope) }

                scenario.onActivity { registry.deliverResult(requestCode, Uri.fromFile(target)) }

                awaitCondition {
                    runCatching {
                        compose.onNodeWithText("$failedTitle: $failedDefault").assertIsDisplayed()
                    }.isSuccess
                }
                assertEquals("no second picker", 1, registry.launches.size)
                assertFalse("no empty document written", target.exists())
            } finally {
                firstScope.cancel()
                secondScope.cancel()
                observerScope.cancel()
                storeScope.cancel()
            }
        }
    }
}
