package app.hapi.companion.feature.sessions

import app.hapi.protocol.chat.SessionExportArtifact
import app.hapi.protocol.chat.SessionExportFormat
import app.hapi.protocol.wire.SessionExportResponse
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertContentEquals
import kotlin.test.assertFalse
import kotlin.test.assertFailsWith
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest

/**
 * [SessionExportPendingSave] — the review r4367883584 regression pair. The
 * system SAF picker can rotate or kill the activity behind it; the armed save
 * must survive that recreation (through the [SessionExportPendingSaveSaver]
 * round trip, exactly as `rememberSaveable` performs it) so the picker result
 * writes the staged artifact instead of silently nothing.
 */
class SessionExportPendingSaveTest {

    private val artifactText = """
        {"schemaVersion":2,"exportedAt":1700000000123,"session":{"id":"abcdefgh1234"},
        "messages":[{"id":"m1","content":{"role":"user","content":{"type":"text","text":"export me"}}}]}
    """.trimIndent()

    private fun artifact() = SessionExportArtifact(
        filename = "fixture-sweep-abcdefgh-2023-11-14.json",
        format = SessionExportFormat.JSON,
        text = artifactText,
        messageCount = 1,
        byteCount = artifactText.toByteArray(Charsets.UTF_8).size.toLong(),
    )

    /** The eager dispatcher keeps the staging/copies inline in runTest time. */
    private fun eager() = UnconfinedTestDispatcher()

    @Test
    fun `picker result after recreation writes the staged artifact not an empty document`() = runTest {
        val cacheDir = File(System.getProperty("java.io.tmpdir"), "hapi-export-pending-${System.nanoTime()}")
        val document = ByteArrayOutputStream()
        val sink = SessionExportDocumentSink { uri ->
            assertEquals("content://picked/fixture", uri)
            document
        }
        try {
            // Save armed while the picker opens…
            val armed = SessionExportPendingSave.arm(artifact(), cacheDir, eager())
            assertTrue(armed.byteCount > 0, "staging wrote no bytes")
            assertTrue(File(armed.path).isFile)

            // …then the picker rotates/kills us: recreation serializes the
            // record through the rememberSaveable payload and rebuilds every
            // remember{} holder (the controller included) from scratch. The
            // saver's save side is a one-line delegation to
            // pendingSessionExportToSavedState (SaverScope member-extension
            // save() is not invocable from this Kotlin against compose 1.8
            // metadata); the restore side runs through the real saver object.
            val saved = pendingSessionExportToSavedState(armed)
            val restored = SessionExportPendingSaveSaver.restore(saved!!)
            assertEquals(armed.path, restored!!.path)
            assertEquals(armed.filename, restored.filename)
            assertEquals(armed.byteCount, restored.byteCount)

            // The picker result now lands on the restored record.
            assertIs<SessionExportSaveOutcome.Saved>(
                restored.complete("content://picked/fixture", sink, eager()),
            )
            assertEquals(artifactText, document.toString(Charsets.UTF_8.name()))
            assertFalse(document.toByteArray().isEmpty(), "document written empty")
            assertFalse(File(restored.path).exists(), "staged cache file must be consumed")
        } finally {
            cacheDir.deleteRecursively()
        }
    }

    /**
     * The hand-off streams the staged file into the picked document instead of
     * reading it back into memory first: a multi-megabyte artifact crosses
     * many copy buffers and still lands byte-for-byte, and the stage is
     * consumed afterwards.
     */
    @Test
    fun `a staged artifact larger than any copy buffer lands byte for byte`() = runTest {
        val cacheDir = File(System.getProperty("java.io.tmpdir"), "hapi-export-pending-${System.nanoTime()}")
        // ~3 MiB with multi-byte characters so the UTF-8 length differs from
        // the char count and no single read can be assumed to line up.
        val bigText = buildString(4 * 1024 * 1024) { repeat(300_000) { append("行{}\n".format(it)) } }
        val big = SessionExportArtifact("big.json", SessionExportFormat.JSON, bigText, 1, bigText.toByteArray(Charsets.UTF_8).size.toLong())
        val document = ByteArrayOutputStream()
        val sink = SessionExportDocumentSink { document }
        try {
            val armed = SessionExportPendingSave.arm(big, cacheDir, eager())
            assertEquals(big.byteCount, armed.byteCount)

            assertIs<SessionExportSaveOutcome.Saved>(armed.complete("content://picked/fixture", sink, eager()))
            assertContentEquals(bigText.toByteArray(Charsets.UTF_8), document.toByteArray())
            assertFalse(File(armed.path).exists(), "staged cache file must be consumed")
        } finally {
            cacheDir.deleteRecursively()
        }
    }

    @Test
    fun `recreation empties the controller state that the old save path read`() = runTest {
        // Documents the gap the pending save closes: the pre-persistence
        // launcher callback sourced the artifact from controller.state, and a
        // recreated controller (remember{} rebuilt) is Idle — the completed
        // picker would have found no artifact and written nothing.
        val fetcher = SessionExportFetcher { _, _ -> fullResponse() }
        val store = object : SessionExportFormatStore {
            override suspend fun read(): SessionExportFormat = SessionExportFormat.JSON
            override suspend fun write(format: SessionExportFormat) = Unit
        }
        val cacheDir = tempDir()
        try {
            val dispatcher = eager()
            val before = SessionExportController(
                "sess-1",
                fetcher,
                store,
                CoroutineScope(dispatcher),
                cacheDir,
                dispatcher,
                dispatcher,
            )
            before.requestExport(SessionExportOutlet.SAVE)
            assertIs<SessionExportUiState.Ready>(before.state.value)

            val after = SessionExportController(
                "sess-1",
                fetcher,
                store,
                CoroutineScope(dispatcher),
                cacheDir,
                dispatcher,
                dispatcher,
            )
            assertIs<SessionExportUiState.Idle>(after.state.value)
            assertNull((after.state.value as? SessionExportUiState.Ready)?.artifact)
        } finally {
            cacheDir.deleteRecursively()
        }
    }

    @Test
    fun `cancelled or unstaged result never opens the document`() = runTest {
        val cacheDir = File(System.getProperty("java.io.tmpdir"), "hapi-export-pending-${System.nanoTime()}")
        var opened = 0
        val sink = SessionExportDocumentSink { uri ->
            opened += 1
            ByteArrayOutputStream()
        }
        try {
            // Cancelled picker: the staged file is discarded, no stream opens.
            val armed = SessionExportPendingSave.arm(artifact(), cacheDir, eager())
            armed.discard(eager())
            assertFalse(File(armed.path).exists())
            assertIs<SessionExportSaveOutcome.Failed>(
                armed.complete("content://picked/fixture", sink, eager()),
            )
            assertEquals(0, opened, "a vanished stage must not create an empty document")

            // Empty save list (nothing armed) restores to null.
            assertNull(pendingSessionExportFromSavedState(emptyList()))
            assertNull(SessionExportPendingSaveSaver.restore(emptyList<String>()))
        } finally {
            cacheDir.deleteRecursively()
        }
    }

    /**
     * The staged file is opened before the picked document: a stage that
     * exists but cannot be read must still fail before anything is opened on
     * the document side — the guarantee the read-into-memory version gave by
     * reading first, kept now that the copy streams.
     */
    @Test
    fun `an unreadable stage never opens the document`() = runTest {
        val cacheDir = File(System.getProperty("java.io.tmpdir"), "hapi-export-pending-${System.nanoTime()}")
        var opened = 0
        val sink = SessionExportDocumentSink { uri ->
            opened += 1
            ByteArrayOutputStream()
        }
        val armed = SessionExportPendingSave.arm(artifact(), cacheDir, eager())
        val stageFile = File(armed.path)
        assertTrue(stageFile.setReadable(false), "could not make the stage unreadable")
        try {
            assertTrue(stageFile.isFile)
            assertIs<SessionExportSaveOutcome.Failed>(
                armed.complete("content://picked/fixture", sink, eager()),
            )
            assertEquals(0, opened, "an unreadable stage must not touch the document")
        } finally {
            stageFile.setReadable(true)
            cacheDir.deleteRecursively()
        }
    }

    // ------------------------------------------ staging and launch failures --
    // Review r…: a staging failure used to escape the dialog's effect. The
    // hand-off below is what the dialog calls; nothing partial may survive it.

    @Test
    fun `a staging failure removes the partial file and propagates`() {
        val cacheDir = tempDir()
        try {
            // The disk fills up midway through the write: the temp file
            // exists, part of it is written.
            val failure = assertFailsWith<IOException> {
                stageSessionExport(artifact().text, "json", cacheDir) { file ->
                    file.writeText("partial")
                    throw IOException("No space left on device")
                }
            }
            assertEquals("No space left on device", failure.message)
            assertTrue(
                File(cacheDir, "text-exports").listFiles().orEmpty().isEmpty(),
                "a partial artifact was left behind",
            )

            // Nothing can be created at all (a plain file sits where the
            // staging directory goes): still an IOException, still no leftover.
            File(cacheDir, "blocked").writeText("not a directory")
            assertFailsWith<IOException> { stageSessionExport(artifact().text, "json", File(cacheDir, "blocked")) }
            assertEquals("not a directory", File(cacheDir, "blocked").readText())
            assertTrue(File(cacheDir, "text-exports").listFiles().orEmpty().isEmpty())
        } finally {
            cacheDir.deleteRecursively()
        }
    }

    @Test
    fun `a refused picker launch releases the staged bytes and propagates`() = runTest {
        val cacheDir = tempDir()
        try {
            var staged: SessionExportPendingSave? = null
            val failure = assertFailsWith<IllegalStateException> {
                SessionExportPendingSave.armAndLaunch(artifact(), cacheDir, eager()) { armed ->
                    staged = armed
                    throw IllegalStateException("No activity found to handle ACTION_CREATE_DOCUMENT")
                }
            }
            assertEquals("No activity found to handle ACTION_CREATE_DOCUMENT", failure.message)
            assertFalse(File(staged!!.path).exists(), "the staged file survived a refused launch")
            assertTrue(File(cacheDir, "text-exports").listFiles().orEmpty().isEmpty())
        } finally {
            cacheDir.deleteRecursively()
        }
    }

    @Test
    fun `cancellation on the way into the picker releases the staged bytes and passes through`() = runTest {
        val cacheDir = tempDir()
        try {
            var staged: SessionExportPendingSave? = null
            assertFailsWith<CancellationException> {
                SessionExportPendingSave.armAndLaunch(artifact(), cacheDir, eager()) { armed ->
                    staged = armed
                    throw CancellationException("dialog left composition")
                }
            }
            assertFalse(File(staged!!.path).exists(), "the staged file survived a cancelled launch")
        } finally {
            cacheDir.deleteRecursively()
        }
    }

    @Test
    fun `a successful hand-off keeps the staged bytes for the picker result`() = runTest {
        val cacheDir = tempDir()
        try {
            var launchInput: Pair<String, String>? = null
            val armed = SessionExportPendingSave.armAndLaunch(artifact(), cacheDir, eager()) { pending ->
                launchInput = "application/json" to pending.filename
            }
            assertEquals("application/json" to armed.filename, launchInput)
            assertEquals(artifactText, File(armed.path).readText())
        } finally {
            cacheDir.deleteRecursively()
        }
    }

    @Test
    fun `armStagedAndLaunch deletes already-staged file when picker launch fails`() = runTest {
        val cacheDir = tempDir()
        try {
            val full = fullResponse() as SessionExportResponse.Full
            val staged = assertIs<StageSessionExportResult.Staged>(
                stageSessionExportStream(full.export, full.raw, SessionExportFormat.JSON, cacheDir),
            ).artifact
            assertTrue(File(staged.path).isFile)

            assertFailsWith<IllegalStateException> {
                SessionExportPendingSave.armStagedAndLaunch(staged, eager()) {
                    throw IllegalStateException("picker unavailable")
                }
            }
            assertFalse(File(staged.path).exists(), "staged file survived refused launch")
        } finally {
            cacheDir.deleteRecursively()
        }
    }

    private fun tempDir(): File =
        File(System.getProperty("java.io.tmpdir"), "hapi-export-pending-${System.nanoTime()}")

    private fun fullResponse(): SessionExportResponse = SessionExportResponse.parse(
        """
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
                { "id": "m1", "createdAt": 1700000000000, "content": { "role": "user", "content": { "type": "text", "text": "hi" } } }
              ],
              "scratchlist": []
            }
        """.trimIndent(),
    )
}
