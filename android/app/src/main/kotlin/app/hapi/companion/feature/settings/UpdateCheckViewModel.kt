package app.hapi.companion.feature.settings

import app.hapi.data.update.AvailableUpdate
import app.hapi.data.update.DownloadProgress
import app.hapi.data.update.UpdateCheckResult
import app.hapi.data.update.UpdateFailure
import app.hapi.data.update.UpdateFailureException
import java.io.File
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/**
 * Drives the About page's update panel: ask the release feed, download the APK
 * it names, hand it to the installer — one step at a time, with every failure
 * kept as the reason it happened ([UpdateState.failure]) so the panel can say
 * what went wrong and offer the retry that fixes it.
 *
 * The three inputs are functions rather than types the page can reach for, so
 * the whole flow (including a checksum refusal) is driven by fakes in a JVM
 * test; see `UpdateCheckViewModelTest`.
 */
class UpdateCheckViewModel(
    private val currentVersionCode: Int,
    private val currentVersionName: String,
    private val scope: CoroutineScope,
    /** Reads the release feed — `UpdateChecker.check` in the app. */
    private val check: suspend () -> UpdateCheckResult,
    /** Downloads and verifies the APK, reporting progress — `UpdateDownloader.download`. */
    private val download: suspend (AvailableUpdate, (DownloadProgress) -> Unit) -> File,
    /** Hands the verified file to the installer — `UpdateInstaller.install`. */
    private val install: (File) -> InstallLaunch,
) {
    private val mutableState = MutableStateFlow(UpdateState())

    val state: StateFlow<UpdateState> = mutableState.asStateFlow()

    /** The build this page is running, in the shape the panel shows it. */
    val currentVersion: String = "$currentVersionName ($currentVersionCode)"

    /** The step in flight, so a second tap cannot start a second copy of it. */
    private var inFlight: Job? = null

    /** Asks the feed whether a later build exists. */
    fun checkForUpdate() {
        if (!mutableState.value.canCheck || inFlight?.isActive == true) return
        // The previous release (if any) is dropped: the feed is being asked again.
        mutableState.value = UpdateState(phase = UpdatePhase.CHECKING)
        inFlight = scope.launch {
            val next = try {
                when (val result = check()) {
                    is UpdateCheckResult.Available ->
                        UpdateState(phase = UpdatePhase.AVAILABLE, update = result.update)
                    is UpdateCheckResult.UpToDate -> UpdateState(phase = UpdatePhase.UP_TO_DATE)
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: UpdateFailureException) {
                UpdateState(phase = UpdatePhase.FAILED, failure = failure.failure)
            }
            mutableState.value = next
        }
    }

    /** Downloads the release the feed named, keeping the panel's progress live. */
    fun downloadUpdate() {
        val current = mutableState.value
        if (!current.canDownload || inFlight?.isActive == true) return
        startDownload(current.update ?: return)
    }

    /** The download itself; [retry] reaches it too, from a failed one. */
    private fun startDownload(update: AvailableUpdate) {
        mutableState.value = UpdateState(
            phase = UpdatePhase.DOWNLOADING,
            update = update,
            progress = DownloadProgress(bytesRead = 0L, totalBytes = update.apk.sizeBytes),
        )
        inFlight = scope.launch {
            val next = try {
                val apk = download(update) { progress ->
                    // Reported from the IO thread the bytes are written on.
                    mutableState.update { current ->
                        if (current.phase == UpdatePhase.DOWNLOADING) current.copy(progress = progress) else current
                    }
                }
                val size = apk.length()
                UpdateState(
                    phase = UpdatePhase.READY,
                    update = update,
                    apk = apk,
                    progress = DownloadProgress(bytesRead = size, totalBytes = size),
                )
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: UpdateFailureException) {
                // The release stays named: a retry downloads it again, not re-asks GitHub.
                UpdateState(phase = UpdatePhase.FAILED, update = update, failure = failure.failure)
            }
            mutableState.value = next
        }
    }

    /** Hands the verified APK to the system installer, or says why it could not. */
    fun installUpdate() {
        val current = mutableState.value
        val apk = current.apk ?: return
        if (!current.canInstall) return
        val trouble = when (install(apk)) {
            InstallLaunch.Started -> null
            InstallLaunch.UnknownSourcesBlocked -> InstallTrouble.UNKNOWN_SOURCES
            InstallLaunch.NoInstaller -> InstallTrouble.NO_INSTALLER
        }
        mutableState.update { it.copy(installTrouble = trouble) }
    }

    /**
     * Repeats the step that failed: a failed download downloads the release it
     * already knows about, a failed check asks again.
     */
    fun retry() {
        val current = mutableState.value
        if (!current.canRetry) return
        val update = current.update
        if (update != null) startDownload(update) else checkForUpdate()
    }
}
