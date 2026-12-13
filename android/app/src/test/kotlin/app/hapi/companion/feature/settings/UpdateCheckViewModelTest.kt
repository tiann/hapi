package app.hapi.companion.feature.settings

import app.hapi.data.update.AvailableUpdate
import app.hapi.data.update.DownloadProgress
import app.hapi.data.update.ReleaseAsset
import app.hapi.data.update.UpdateCheckResult
import app.hapi.data.update.UpdateFailure
import app.hapi.data.update.UpdateFailureException
import java.io.File
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest

/**
 * The update flow's state machine, driven by fakes: every face the About page
 * can show, and — the part a phone test cannot arrange — the checksum refusal
 * and the unknown-sources answer.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class UpdateCheckViewModelTest {

    private val created = mutableListOf<File>()

    @AfterTest
    fun tearDown() {
        created.forEach { it.delete() }
    }

    private fun apkFile(bytes: Int = 4096): File =
        File.createTempFile("hapi-update-", ".apk").also {
            it.writeBytes(ByteArray(bytes) { index -> index.toByte() })
            created += it
        }

    private val available = AvailableUpdate(
        tagName = "v0.0.1-v29.268-stack",
        versionName = "0.0.1-v29.268-stack",
        versionCode = 3285,
        notes = "Sticky list rows.",
        apk = ReleaseAsset(
            name = "berry-hapi-android-0.0.1-v29.268-stack-3285.apk",
            url = "https://example.test/app.apk",
            sizeBytes = 4096,
        ),
        checksums = null,
    )

    /**
     * The page's view model on a *foreground* scope over this test's scheduler
     * (the repository's own pattern, see `SettingsViewModelTest`): work scheduled
     * there is what `advanceUntilIdle` drives.
     */
    private fun TestScope.viewModel(
        check: suspend () -> UpdateCheckResult = { UpdateCheckResult.Available(available) },
        download: suspend (AvailableUpdate, (DownloadProgress) -> Unit) -> File = { _, onProgress ->
            onProgress(DownloadProgress(bytesRead = 1024, totalBytes = 4096))
            onProgress(DownloadProgress(bytesRead = 4096, totalBytes = 4096))
            apkFile()
        },
        install: (File) -> InstallLaunch = { InstallLaunch.Started },
    ) = UpdateCheckViewModel(
        currentVersionCode = 3284,
        currentVersionName = "0.0.1-v29.268-stack",
        scope = CoroutineScope(SupervisorJob() + StandardTestDispatcher(testScheduler)),
        check = check,
        download = download,
        install = install,
    )

    @Test
    fun `the panel starts idle and names the running build`() = runTest {
        val viewModel = viewModel()

        assertEquals(UpdatePhase.IDLE, viewModel.state.value.phase)
        assertEquals("0.0.1-v29.268-stack (3284)", viewModel.currentVersion)
        assertTrue(viewModel.state.value.canCheck)
    }

    @Test
    fun `a newer release is offered with its version, notes and size`() = runTest {
        val calls = mutableListOf<Unit>()
        val viewModel = viewModel(check = { calls += Unit; UpdateCheckResult.Available(available) })

        viewModel.checkForUpdate()
        advanceUntilIdle()

        val state = viewModel.state.value
        assertEquals(UpdatePhase.AVAILABLE, state.phase)
        assertEquals(available, state.update)
        assertEquals(4096L, state.update?.apk?.sizeBytes)
        assertTrue(state.canDownload)
        assertEquals(1, calls.size)
    }

    @Test
    fun `the latest build is up to date`() = runTest {
        val viewModel = viewModel(check = { UpdateCheckResult.UpToDate(remoteVersionCode = 3284, tagName = "v0.0.1-v29.268-stack") })

        viewModel.checkForUpdate()
        advanceUntilIdle()

        assertEquals(UpdatePhase.UP_TO_DATE, viewModel.state.value.phase)
        assertNull(viewModel.state.value.update)
        assertTrue(viewModel.state.value.canCheck)
    }

    @Test
    fun `checking is a face of its own while the feed is being asked`() = runTest {
        val viewModel = viewModel(check = { UpdateCheckResult.UpToDate(remoteVersionCode = 3284, tagName = "t") })

        viewModel.checkForUpdate()

        assertEquals(UpdatePhase.CHECKING, viewModel.state.value.phase)
        assertTrue(!viewModel.state.value.canCheck)
        // A second tap while one check is in flight does not start a second one.
        viewModel.checkForUpdate()
        assertEquals(UpdatePhase.CHECKING, viewModel.state.value.phase)
    }

    @Test
    fun `a check that could not reach the feed fails with its reason, and retries`() = runTest {
        var attempts = 0
        val viewModel = viewModel(
            check = {
                attempts += 1
                if (attempts == 1) throw UpdateFailureException(UpdateFailure.Offline)
                UpdateCheckResult.Available(available)
            },
        )

        viewModel.checkForUpdate()
        advanceUntilIdle()

        assertEquals(UpdatePhase.FAILED, viewModel.state.value.phase)
        assertEquals(UpdateFailure.Offline, viewModel.state.value.failure)
        assertTrue(viewModel.state.value.canRetry)

        viewModel.retry()
        advanceUntilIdle()

        assertEquals(UpdatePhase.AVAILABLE, viewModel.state.value.phase)
        assertNull(viewModel.state.value.failure)
        assertEquals(2, attempts)
    }

    @Test
    fun `downloading reports progress and ends ready to install`() = runTest {
        val progress = mutableListOf<DownloadProgress>()
        val viewModel = viewModel(
            check = { UpdateCheckResult.Available(available) },
            download = { _, onProgress ->
                onProgress(DownloadProgress(bytesRead = 1024, totalBytes = 4096))
                progress += DownloadProgress(bytesRead = 1024, totalBytes = 4096)
                onProgress(DownloadProgress(bytesRead = 4096, totalBytes = 4096))
                apkFile()
            },
        )

        viewModel.checkForUpdate()
        advanceUntilIdle()
        viewModel.downloadUpdate()
        advanceUntilIdle()

        val state = viewModel.state.value
        assertEquals(UpdatePhase.READY, state.phase)
        assertEquals(4096L, state.progress.bytesRead)
        assertEquals(100, state.progress.percent)
        assertTrue(state.apk?.isFile == true)
        assertTrue(state.canInstall)
        assertEquals(1, progress.size)
    }

    @Test
    fun `a refused checksum fails the download and keeps the release for a retry`() = runTest {
        var downloads = 0
        val viewModel = viewModel(
            check = { UpdateCheckResult.Available(available) },
            download = { _, _ ->
                downloads += 1
                throw UpdateFailureException(
                    UpdateFailure.ChecksumMismatch(expected = "a".repeat(64), actual = "b".repeat(64)),
                )
            },
        )

        viewModel.checkForUpdate()
        advanceUntilIdle()
        viewModel.downloadUpdate()
        advanceUntilIdle()

        val failed = viewModel.state.value
        assertEquals(UpdatePhase.FAILED, failed.phase)
        assertTrue(failed.failure is UpdateFailure.ChecksumMismatch)
        // The release stays named: a retry downloads it again instead of asking GitHub.
        assertEquals(available, failed.update)
        assertNull(failed.apk)
        assertTrue(!failed.canInstall)

        viewModel.retry()
        advanceUntilIdle()

        assertEquals(UpdatePhase.FAILED, viewModel.state.value.phase)
        assertEquals(2, downloads)
    }

    @Test
    fun `installing a verified apk opens the installer`() = runTest {
        val installed = mutableListOf<File>()
        val viewModel = viewModel(
            check = { UpdateCheckResult.Available(available) },
            install = { file -> installed += file; InstallLaunch.Started },
        )

        viewModel.checkForUpdate()
        advanceUntilIdle()
        viewModel.downloadUpdate()
        advanceUntilIdle()
        viewModel.installUpdate()

        assertEquals(UpdatePhase.READY, viewModel.state.value.phase)
        assertNull(viewModel.state.value.installTrouble)
        assertEquals(1, installed.size)
        assertEquals(viewModel.state.value.apk, installed.single())
    }

    @Test
    fun `an install blocked by unknown sources says so instead of opening nothing`() = runTest {
        val viewModel = viewModel(
            check = { UpdateCheckResult.Available(available) },
            install = { InstallLaunch.UnknownSourcesBlocked },
        )

        viewModel.checkForUpdate()
        advanceUntilIdle()
        viewModel.downloadUpdate()
        advanceUntilIdle()
        viewModel.installUpdate()

        assertEquals(UpdatePhase.READY, viewModel.state.value.phase)
        assertEquals(InstallTrouble.UNKNOWN_SOURCES, viewModel.state.value.installTrouble)
    }

    @Test
    fun `a device with no package installer says so`() = runTest {
        val viewModel = viewModel(
            check = { UpdateCheckResult.Available(available) },
            install = { InstallLaunch.NoInstaller },
        )

        viewModel.checkForUpdate()
        advanceUntilIdle()
        viewModel.downloadUpdate()
        advanceUntilIdle()
        viewModel.installUpdate()

        assertEquals(InstallTrouble.NO_INSTALLER, viewModel.state.value.installTrouble)
    }

    @Test
    fun `install and download do nothing before there is something to install`() = runTest {
        var installs = 0
        val viewModel = viewModel(install = { installs += 1; InstallLaunch.Started })

        viewModel.downloadUpdate()
        advanceUntilIdle()
        viewModel.installUpdate()

        assertEquals(UpdatePhase.IDLE, viewModel.state.value.phase)
        assertEquals(0, installs)
        assertTrue(!viewModel.state.value.canDownload)
        assertTrue(!viewModel.state.value.canInstall)
        assertTrue(!viewModel.state.value.canRetry)
    }

    @Test
    fun `release notes are shown whole until they are long enough to need a cut`() {
        val short = "Sticky list rows."
        assertEquals(short, updateNotesPreview(short))

        val long = (1..400).joinToString("\n") { "line $it" }
        val preview = updateNotesPreview(long, limit = 200)
        assertTrue(preview.length <= 210)
        assertTrue(preview.endsWith("…"))
    }
}
