package app.hapi.companion.feature.settings

import android.app.Application
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.data.update.AvailableUpdate
import app.hapi.data.update.DownloadProgress
import app.hapi.data.update.ReleaseAsset
import app.hapi.data.update.UpdateFailure
import java.io.File
import kotlin.test.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The About page's update card, one test per face: what each phase says, which
 * buttons it offers, and the two sentences that explain an install Android
 * refused to start.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h900dp", application = Application::class)
class SettingsUpdateSectionTest {

    @get:Rule
    val compose = createComposeRule()

    private val current = "0.0.1-v29.268-stack (3284)"

    private val update = AvailableUpdate(
        tagName = "v0.0.1-v29.268-stack",
        versionName = "0.0.1-v29.268-stack",
        versionCode = 3285,
        notes = "Sticky list rows and a quieter composer.",
        apk = ReleaseAsset(
            name = "berry-hapi-android-0.0.1-v29.268-stack-3285.apk",
            url = "https://example.test/app.apk",
            sizeBytes = 41_943_040,
        ),
        checksums = null,
    )

    private fun panel(
        state: UpdateState,
        onCheck: () -> Unit = {},
        onDownload: () -> Unit = {},
        onInstall: () -> Unit = {},
        onRetry: () -> Unit = {},
        onOpenInstallSettings: () -> Unit = {},
    ) = UpdatePanel(
        state = state,
        currentVersion = current,
        onCheck = onCheck,
        onDownload = onDownload,
        onInstall = onInstall,
        onRetry = onRetry,
        onOpenInstallSettings = onOpenInstallSettings,
    )

    private fun show(update: UpdatePanel?) {
        compose.setContent {
            HapiTheme(darkTheme = false) {
                SettingsAboutContent(
                    onBack = {},
                    onExportBackup = {},
                    onImportBackup = {},
                    update = update,
                )
            }
        }
    }

    @Test
    fun `the idle card names the running build and offers the check`() {
        var checks = 0
        show(panel(UpdateState(), onCheck = { checks++ }))

        compose.onNodeWithTag("settings-update-current").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText(current).assertIsDisplayed()
        compose.onNodeWithText("App updates").assertIsDisplayed()
        compose.onNodeWithTag("settings-update-check").performScrollTo().performClick()
        compose.runOnIdle { assertEquals(1, checks) }
        // No face other than the idle one is on screen.
        compose.onNodeWithTag("settings-update-progress").assertDoesNotExist()
        compose.onNodeWithTag("settings-update-install").assertDoesNotExist()
    }

    @Test
    fun `checking says so and offers nothing to press twice`() {
        show(panel(UpdateState(phase = UpdatePhase.CHECKING)))

        compose.onNodeWithTag("settings-update-checking").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("Checking the release feed…").assertIsDisplayed()
        compose.onNodeWithTag("settings-update-check").assertDoesNotExist()
    }

    @Test
    fun `up to date says so and lets the check run again`() {
        var checks = 0
        show(panel(UpdateState(phase = UpdatePhase.UP_TO_DATE), onCheck = { checks++ }))

        compose.onNodeWithTag("settings-update-status").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("You are on the latest version.").assertIsDisplayed()
        compose.onNodeWithTag("settings-update-check").performScrollTo().performClick()
        compose.runOnIdle { assertEquals(1, checks) }
    }

    @Test
    fun `a newer release shows its version, notes and size, and can be downloaded`() {
        var downloads = 0
        show(
            panel(
                UpdateState(phase = UpdatePhase.AVAILABLE, update = update),
                onDownload = { downloads++ },
            ),
        )

        compose.onNodeWithText("Version 0.0.1-v29.268-stack is available").performScrollTo().assertIsDisplayed()
        compose.onNodeWithTag("settings-update-notes").assertIsDisplayed()
        compose.onNodeWithText("Sticky list rows and a quieter composer.").assertIsDisplayed()
        compose.onNodeWithText("40 MB").assertIsDisplayed()
        compose.onNodeWithTag("settings-update-download").performScrollTo().performClick()
        compose.runOnIdle { assertEquals(1, downloads) }
    }

    @Test
    fun `a download in flight shows its percentage and a bar`() {
        show(
            panel(
                UpdateState(
                    phase = UpdatePhase.DOWNLOADING,
                    update = update,
                    progress = DownloadProgress(bytesRead = 1024, totalBytes = 4096),
                ),
            ),
        )

        compose.onNodeWithTag("settings-update-progress").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("Downloading… 25%").assertIsDisplayed()
        compose.onNodeWithTag("settings-update-meter").assertIsDisplayed()
        compose.onNodeWithTag("settings-update-install").assertDoesNotExist()
    }

    @Test
    fun `a download with an unknown total shows the bytes moved, never a made-up percentage`() {
        show(
            panel(
                UpdateState(
                    phase = UpdatePhase.DOWNLOADING,
                    update = update,
                    progress = DownloadProgress(bytesRead = 2_097_152, totalBytes = -1),
                ),
            ),
        )

        compose.onNodeWithText("Downloading… 2 MB").performScrollTo().assertIsDisplayed()
    }

    @Test
    fun `a verified download offers install`() {
        var installs = 0
        val apk = File.createTempFile("hapi-update", ".apk").apply { deleteOnExit() }
        show(
            panel(
                UpdateState(
                    phase = UpdatePhase.READY,
                    update = update,
                    apk = apk,
                    progress = DownloadProgress(bytesRead = 4096, totalBytes = 4096),
                ),
                onInstall = { installs++ },
            ),
        )

        compose.onNodeWithTag("settings-update-ready").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("Version 0.0.1-v29.268-stack is downloaded. Install it to finish.").assertIsDisplayed()
        compose.onNodeWithTag("settings-update-install").performScrollTo().performClick()
        compose.runOnIdle { assertEquals(1, installs) }
        compose.onNodeWithTag("settings-update-notice").assertDoesNotExist()
    }

    @Test
    fun `an install blocked by unknown sources explains it and opens the switch`() {
        var opened = 0
        val apk = File.createTempFile("hapi-update", ".apk").apply { deleteOnExit() }
        show(
            panel(
                UpdateState(
                    phase = UpdatePhase.READY,
                    update = update,
                    apk = apk,
                    installTrouble = InstallTrouble.UNKNOWN_SOURCES,
                ),
                onOpenInstallSettings = { opened++ },
            ),
        )

        compose.onNodeWithTag("settings-update-notice").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText(
            "Android has not allowed this app to install packages. Turn on “Allow from this source” in the settings this opens, then tap Install again.",
        ).assertIsDisplayed()
        compose.onNodeWithTag("settings-update-notice").performClick()
        compose.runOnIdle { assertEquals(1, opened) }
        // The install button is still there: a retry is the point of the sentence.
        compose.onNodeWithTag("settings-update-install").assertIsDisplayed()
    }

    @Test
    fun `a device with no installer says that instead`() {
        val apk = File.createTempFile("hapi-update", ".apk").apply { deleteOnExit() }
        show(
            panel(
                UpdateState(
                    phase = UpdatePhase.READY,
                    update = update,
                    apk = apk,
                    installTrouble = InstallTrouble.NO_INSTALLER,
                ),
            ),
        )

        compose.onNodeWithTag("settings-update-notice").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("No app on this device can install the downloaded package.").assertIsDisplayed()
    }

    @Test
    fun `a failure says why and offers the retry`() {
        var retries = 0
        show(
            panel(
                UpdateState(phase = UpdatePhase.FAILED, failure = UpdateFailure.Offline),
                onRetry = { retries++ },
            ),
        )

        compose.onNodeWithTag("settings-update-error").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("No network — check the connection and retry.").assertIsDisplayed()
        compose.onNodeWithTag("settings-update-retry").performScrollTo().performClick()
        compose.runOnIdle { assertEquals(1, retries) }
    }

    @Test
    fun `each failure keeps its own sentence`() {
        val cases = listOf(
            UpdateFailure.RateLimited to "GitHub is limiting requests from this device. Try again later.",
            UpdateFailure.NoRelease to "The release feed publishes no release yet.",
            UpdateFailure.NoApkAsset to "This release publishes no installable APK.",
            UpdateFailure.MalformedRelease to "The release feed could not be read.",
            UpdateFailure.Http(503) to "The release feed answered HTTP 503.",
            UpdateFailure.ChecksumMissing to "This release publishes no checksum for the file.",
            UpdateFailure.Storage to "The download could not be saved on this device.",
            UpdateFailure.ChecksumMismatch("a".repeat(64), "b".repeat(64)) to
                "The downloaded file does not match its published checksum.",
        )
        var state by mutableStateOf(
            UpdateState(phase = UpdatePhase.FAILED, failure = UpdateFailure.Offline),
        )
        compose.setContent {
            HapiTheme(darkTheme = false) {
                SettingsAboutContent(
                    onBack = {},
                    onExportBackup = {},
                    onImportBackup = {},
                    update = panel(state),
                )
            }
        }
        cases.forEach { (failure, sentence) ->
            compose.runOnIdle { state = UpdateState(phase = UpdatePhase.FAILED, failure = failure) }
            compose.waitForIdle()
            compose.onNodeWithTag("settings-update-error").performScrollTo().assertIsDisplayed()
            compose.onNodeWithText(sentence).assertIsDisplayed()
        }
    }

    @Test
    fun `a page that was given no update card draws none`() {
        show(null)

        compose.onNodeWithTag("settings-update-current").assertDoesNotExist()
        compose.onNodeWithText("App version").assertIsDisplayed()
    }
}
