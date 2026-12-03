package app.hapi.companion.feature.chat.share

import app.hapi.protocol.chat.AgentTextBlock
import app.hapi.protocol.chat.UserTextBlock
import app.hapi.protocol.chat.VisibleChatBlock
import java.io.File
import java.nio.file.Files
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking

class ShareTurnPreparationTest {

    private val scratch = Files.createTempDirectory("share-turn").toFile()

    @AfterTest fun cleanUp() {
        scratch.deleteRecursively()
    }

    private fun user(id: String, text: String) =
        UserTextBlock(id, null, 0, null, text, null, null, null, null)

    private fun agent(id: String, text: String) =
        AgentTextBlock(id, null, 0, null, null, null, null, null, text, null)

    // ------------------------------------------------------------ capture --

    @Test fun theCaptureHoldsTheTurnAndIgnoresLaterBlockUpdates() {
        val question = user("q1", "how do I share a turn?")
        val answer = agent("a1", "tap the image icon")
        val blocks = listOf(question, answer)
        val capture = ShareTurnCapture.open(answer, blocks)

        assertEquals(listOf("how do I share a turn?", "tap the image icon"), capture.segments.map { it.text })
        assertEquals("how do I share a turn?\n\ntap the image icon", capture.plainText)

        // The transcript rebuilds its list while the session runs: new block
        // objects, more answers. The capture taken at open is unchanged.
        val later = listOf(
            user("q1", "how do I share a turn?"),
            agent("a1", "tap the image icon"),
            agent("a2", "streaming more text"),
        )
        val reopened = ShareTurnCapture.open(answer, later)
        assertTrue(reopened.segments.size > capture.segments.size)
        assertEquals(2, capture.segments.size)
    }

    // ----------------------------------------------------------- staging --

    @Test fun aFinishedPreparationHandsTheStagedFileOver() = runBlocking<Unit> {
        val file = File(scratch, "card.png")
        val result = prepareStagedShare(
            io = Dispatchers.Default,
            render = { "raster" },
            store = { raster ->
                file.writeText(raster)
                file
            },
            finish = { raster, staged -> "${raster}:${staged.name}" },
        )
        assertEquals("raster:card.png", result)
        assertTrue(file.exists())
    }

    @Test fun aShareCancelledWhileTheFileIsWrittenLeavesNoFileBehind() = runBlocking<Unit> {
        val file = File(scratch, "card.png")
        val writing = CompletableDeferred<Unit>()
        var finished = false
        lateinit var job: Job
        job = launch(start = CoroutineStart.LAZY) {
            prepareStagedShare(
                io = Dispatchers.Default,
                render = { "raster" },
                store = { raster ->
                    file.writeText(raster)
                    writing.complete(Unit)
                    // The write cannot be interrupted; it ends on its own after the cancel.
                    while (job.isActive) Thread.sleep(2)
                    file
                },
                finish = { _, _ -> finished = true },
            )
        }
        job.start()
        writing.await()
        job.cancelAndJoin()
        assertFalse(finished, "a cancelled share must not complete")
        assertFalse(file.exists(), "the PNG nobody will share stayed behind")
    }

    @Test fun aStoreFailureSurfacesToTheCaller() = runBlocking<Unit> {
        val file = File(scratch, "card.png")
        var failure: Throwable? = null
        try {
            prepareStagedShare(
                io = Dispatchers.Default,
                render = { "raster" },
                store = { file.outputStream().use { it.write(byteArrayOf(1)); throw java.io.IOException("disk full") } },
                finish = { _, _ -> },
            )
        } catch (thrown: Throwable) {
            failure = thrown
        }
        assertTrue(failure is java.io.IOException, "$failure")
    }
}
