package app.hapi.companion.feature.sessions

import android.app.Activity
import android.app.Application
import android.content.Intent
import android.net.Uri
import androidx.activity.ComponentActivity
import androidx.activity.compose.LocalActivityResultRegistryOwner
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContract
import androidx.activity.result.ActivityResultRegistry
import androidx.activity.result.ActivityResultRegistryOwner
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.core.app.ActivityOptionsCompat
import androidx.test.core.app.ActivityScenario
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.chat.SessionExportArtifact
import app.hapi.protocol.chat.SessionExportArtifactResult
import app.hapi.protocol.chat.SessionExportFormat
import app.hapi.protocol.chat.buildSessionExportArtifact
import app.hapi.protocol.wire.SessionExportResponse
import java.io.ByteArrayOutputStream
import java.io.File
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * [SessionExportDialog] on a real activity with a stand-in for the system
 * picker: the Save outlet's hand-off across the recreation the picker causes,
 * and the staging failure that used to escape the dialog's effect and crash
 * (review 2026-11-04). Both hosts keep the dialog-open flag saveable; the
 * host below mirrors that.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = Application::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class SessionExportDialogTest {
    @get:Rule val compose = createEmptyComposeRule()

    /** Stands in for the system picker: records the launch, answers on demand. */
    private class PickerRegistry : ActivityResultRegistry() {
        var requestCode = -1
        var launches = 0
        var mime: String? = null
        var filename: String? = null

        override fun <I, O> onLaunch(
            requestCode: Int,
            contract: ActivityResultContract<I, O>,
            input: I,
            options: ActivityOptionsCompat?,
        ) {
            this.requestCode = requestCode
            launches++
            @Suppress("UNCHECKED_CAST") // CreateSessionExportDocument's input.
            val requested = input as Pair<String, String>
            mime = requested.first
            filename = requested.second
        }

        /** null = the user backed out of the picker. */
        fun answer(uri: Uri?) = dispatchResult(
            requestCode,
            if (uri == null) Activity.RESULT_CANCELED else Activity.RESULT_OK,
            Intent().setData(uri),
        )
    }

    private class PickerOwner(override val activityResultRegistry: ActivityResultRegistry) :
        ActivityResultRegistryOwner

    private val picker = PickerRegistry()
    private val full = SessionExportResponse.parse(FULL_BODY) as SessionExportResponse.Full
    private val artifact: SessionExportArtifact =
        (buildSessionExportArtifact(full.export, full.raw, SessionExportFormat.JSON)
            as SessionExportArtifactResult.Ready).artifact
    private val support = SessionExportSupport(
        fetcher = { _, _ -> full },
        formatStore = object : SessionExportFormatStore {
            override suspend fun read(): SessionExportFormat = SessionExportFormat.JSON
            override suspend fun write(format: SessionExportFormat) = Unit
        },
    )
    private var savedFilename: String? = null
    private lateinit var cacheDir: File

    @Composable
    private fun ExportHost() {
        var open by rememberSaveable { mutableStateOf(true) }
        if (open) {
            SessionExportDialog(
                sessionId = "sess-1",
                support = support,
                onDismiss = { open = false },
                onSaved = { savedFilename = it },
            )
        }
    }

    @Test
    fun `picker result after recreation writes the staged document`() = withDialog { scenario ->
        save()
        picker.assertLaunched(artifact)
        assertEquals(listOf(artifact.text), stagedFiles().map { it.readText() })

        // The picker rotates/kills the activity behind it: the dialog (and
        // its launcher registration) must come back armed.
        scenario.recreate()
        scenario.mountDialog()
        compose.onNodeWithText("Export conversation").assertExists()

        val document = registerDocument(scenario, "content://picker/export")
        picker.answer(Uri.parse("content://picker/export"))

        await { savedFilename != null }
        assertEquals(artifact.filename, savedFilename)
        assertEquals(artifact.text, document.toString(Charsets.UTF_8.name()))
        assertTrue(stagedFiles().isEmpty(), "the staged file must be consumed")
        compose.onAllNodesWithText("Export conversation").assertCountEquals(0)
    }

    @Test
    fun `a picker cancelled after recreation discards the staged bytes and stays open`() =
        withDialog { scenario ->
            save()
            picker.assertLaunched(artifact)
            scenario.recreate()
            scenario.mountDialog()

            picker.answer(null)

            await { stagedFiles().isEmpty() }
            compose.onNodeWithText("Export conversation").assertExists()
            compose.onNodeWithText("Save").assertIsEnabled()
            assertEquals(null, savedFilename)
        }

    @Test
    fun `a staging failure shows the write error instead of crashing`() = withDialog {
        // Storage is "full": a plain file sits where the staging directory
        // goes, so the cache file cannot even be created.
        val blocker = File(cacheDir, "text-exports").apply { writeText("not a directory") }
        try {
            save()

            compose.waitUntil(15_000) {
                compose.onAllNodesWithText("Could not write the export file.").fetchSemanticsNodes().isNotEmpty()
            }
            compose.onNodeWithText("Could not write the export file.").assertExists()
            assertEquals(0, picker.launches)
            // Nothing is pending and the dialog is usable again.
            compose.onNodeWithText("Save").assertIsEnabled()
            assertEquals(null, savedFilename)
        } finally {
            blocker.delete()
        }
    }

    // ------------------------------------------------------------- helpers --

    private fun withDialog(block: (ActivityScenario<ComponentActivity>) -> Unit) {
        ActivityScenario.launch(ComponentActivity::class.java).use { scenario ->
            scenario.mountDialog()
            block(scenario)
        }
    }

    private fun ActivityScenario<ComponentActivity>.mountDialog() {
        onActivity { activity ->
            cacheDir = activity.cacheDir
            activity.setContent {
                CompositionLocalProvider(LocalActivityResultRegistryOwner provides PickerOwner(picker)) {
                    HapiTheme(darkTheme = false, dynamicColor = false) { ExportHost() }
                }
            }
        }
        compose.waitForIdle()
    }

    private fun save() {
        compose.onNodeWithText("Save").performClick()
        compose.waitForIdle()
    }

    private fun PickerRegistry.assertLaunched(artifact: SessionExportArtifact) {
        await { launches == 1 }
        assertEquals(artifact.format.mimeType, mime)
        assertEquals(artifact.filename, filename)
    }

    private fun stagedFiles(): List<File> =
        File(cacheDir, "text-exports").listFiles().orEmpty().toList()

    /** A picked document the content resolver hands an output stream for. */
    private fun registerDocument(scenario: ActivityScenario<ComponentActivity>, uri: String): ByteArrayOutputStream {
        val document = ByteArrayOutputStream()
        scenario.onActivity { shadowOf(it.contentResolver).registerOutputStream(Uri.parse(uri), document) }
        return document
    }

    /** Polls while pumping frames and the main looper (the work rides real IO threads). */
    private fun await(timeoutMillis: Long = 15_000, condition: () -> Boolean) {
        compose.waitUntil(timeoutMillis) {
            compose.onAllNodesWithText("Export conversation").fetchSemanticsNodes()
            condition()
        }
    }

    private companion object {
        const val FULL_BODY = """
            {
              "schemaVersion": 2,
              "exportedAt": 1700000000123,
              "session": {
                "id": "abcdefgh1234", "namespace": "test", "seq": 1,
                "createdAt": 1700000000000, "updatedAt": 1700000000000, "active": false,
                "metadataVersion": 1, "agentStateVersion": 1,
                "thinking": false, "thinkingAt": 0,
                "metadata": { "path": "/home/u/proj", "host": "mac", "name": "Fixture Sweep" }
              },
              "messages": [
                { "id": "m1", "createdAt": 1700000000000, "content": { "role": "user", "content": { "type": "text", "text": "export me" } } }
              ],
              "scratchlist": []
            }
        """
    }
}
