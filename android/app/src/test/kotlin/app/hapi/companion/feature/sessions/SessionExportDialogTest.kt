package app.hapi.companion.feature.sessions

import android.app.Activity
import android.app.Application
import android.content.Intent
import android.net.Uri
import android.os.Looper
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.activity.ComponentActivity
import androidx.activity.compose.LocalActivityResultRegistryOwner
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContract
import androidx.activity.result.ActivityResultRegistry
import androidx.activity.result.ActivityResultRegistryOwner
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.ComposeTimeoutException
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.printToString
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
import java.util.UUID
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

        /** What dispatchResult answered: "delivered or stashed" is true, "no such request code" is false. */
        var lastAnswerAccepted: Boolean? = null

        /** Registry bookkeeping right before the last answer (diagnostics). */
        var beforeAnswer: String = ""

        /** null = the user backed out of the picker. */
        fun answer(uri: Uri?) {
            beforeAnswer = snapshot()
            lastAnswerAccepted = dispatchResult(
                requestCode,
                if (uri == null) Activity.RESULT_CANCELED else Activity.RESULT_OK,
                Intent().setData(uri),
            )
        }

        fun snapshot(): String = ActivityResultRegistry::class.java.declaredFields
            .filter { it.name in REGISTRY_FIELDS }
            .joinToString(" ") { field ->
                field.isAccessible = true
                "${field.name}=${field.get(this)}"
            }

        private companion object {
            val REGISTRY_FIELDS = setOf("keyToCallback", "rcToKey", "keyToRc", "launchedKeys", "parsedPendingResults")
        }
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
    private var mounts = 0

    /**
     * Probe for the saved-state round trip: the host composition stamps a
     * saveable id on first composition, and a recreated instance must carry
     * the same one — exactly what the armed save and its launcher key rely on.
     */
    private val hostIds = mutableListOf<String>()

    @Composable
    private fun ExportHost(mountTag: String) {
        var open by rememberSaveable { mutableStateOf(true) }
        val hostId = rememberSaveable { UUID.randomUUID().toString() }
        SideEffect { hostIds += "$mountTag:$hostId" }
        Box(Modifier.fillMaxSize().testTag(mountTag)) {
            if (open) {
                SessionExportDialog(
                    sessionId = "sess-1",
                    support = support,
                    onDismiss = { open = false },
                    onSaved = { savedFilename = it },
                )
            }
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

        val document = registerDocument(scenario, "content://picker/export")
        picker.answer(Uri.parse("content://picker/export"))

        await("the saved filename after the picker answered") { savedFilename != null }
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

            await("the staged file to be discarded after the picker was cancelled") { stagedFiles().isEmpty() }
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

            await("the write-error box") {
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
        val tag = "export-host-${++mounts}"
        onActivity { activity ->
            cacheDir = activity.cacheDir
            activity.setContent {
                CompositionLocalProvider(LocalActivityResultRegistryOwner provides PickerOwner(picker)) {
                    HapiTheme(darkTheme = false, dynamicColor = false) { ExportHost(mountTag = tag) }
                }
            }
        }
        // The recreated activity composes on a later main-looper pass, and
        // waitForIdle() can return before that has happened. A picker result
        // dispatched then is only parked until the new composition registers
        // its launcher — a race, not a guarantee. Waiting for the dialog's
        // title is not enough either: right after recreate() the destroyed
        // instance's dialog can still be in the tree. So wait for a tag only
        // this composition carries; the launcher that has to receive the
        // result registers in that same composition.
        compose.waitUntil(30_000) {
            idleMainLooper()
            compose.onAllNodesWithTag(tag).fetchSemanticsNodes().isNotEmpty()
        }
    }

    private fun save() {
        compose.onNodeWithText("Save").performClick()
        compose.waitForIdle()
    }

    private fun PickerRegistry.assertLaunched(artifact: SessionExportArtifact) {
        await("the picker launch") { launches == 1 }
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

    /**
     * Polls [condition] only after the main looper has run whatever is due.
     * Under Robolectric the pausable main looper advances only when someone
     * idles it, the dialog's work rides real IO threads, and every hop back
     * — the controller's state write, the effect that stages and launches, an
     * Activity-result callback — is a main-thread continuation. Idling
     * explicitly keeps the waits independent of how much of the queue
     * `waitUntil`'s own pass happens to drain on a slow runner. A timeout
     * reports what the dialog and the registry looked like, so the failing
     * step is readable from the test log alone.
     */
    private fun await(what: String, timeoutMillis: Long = 30_000, condition: () -> Boolean) {
        try {
            compose.waitUntil(timeoutMillis) {
                idleMainLooper()
                compose.onAllNodesWithText("Export conversation").fetchSemanticsNodes()
                condition()
            }
        } catch (timeout: ComposeTimeoutException) {
            throw AssertionError(
                "Timed out waiting for $what: launches=${picker.launches} mime=${picker.mime} " +
                    "filename=${picker.filename} savedFilename=$savedFilename staged=${stagedFiles().map { it.name }} " +
                    "hostIds=$hostIds requestCode=${picker.requestCode} " +
                    "accepted=${picker.lastAnswerAccepted} " +
                    "registryBeforeAnswer=${picker.beforeAnswer} registryNow=${picker.snapshot()}\n" +
                    compose.onAllNodes(SemanticsMatcher("any") { true }, useUnmergedTree = true).printToString(),
                timeout,
            )
        }
    }

    private fun idleMainLooper() {
        shadowOf(Looper.getMainLooper()).idle()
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
