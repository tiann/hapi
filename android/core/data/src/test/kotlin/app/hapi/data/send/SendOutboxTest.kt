package app.hapi.data.send

import java.nio.file.Files
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import app.hapi.protocol.wire.AttachmentMetadata

/** The web's `lib/sendOutbox.ts`: what is carried, in what order, and what outlives the process. */
class SendOutboxTest {

    private var clock = 1_000L

    private fun TestScope.outbox(store: SendOutboxStore = SendOutboxStore.InMemory(), capacity: Int = SEND_OUTBOX_CAPACITY) =
        SendOutbox(store, backgroundScope, capacity = capacity, now = { clock })

    private fun input(sessionId: String = "s1", localId: String, text: String = "m", createdAt: Long = 1) =
        OutboxSendInput(sessionId = sessionId, text = text, localId = localId, createdAt = createdAt)

    @Test
    fun `a send is carried for its session, oldest first, until its fate is this device's no longer`() = runTest {
        val outbox = outbox()
        outbox.whenLoaded()
        assertTrue(outbox.list("s1").isEmpty())

        outbox.remember(input(localId = "l1"))
        outbox.remember(input(localId = "l2"))
        outbox.remember(input(localId = "l3", sessionId = "s2"))
        assertEquals(listOf("l1", "l2"), outbox.list("s1").map { it.input.localId })
        assertEquals(listOf("l3"), outbox.list("s2").map { it.input.localId })
        assertEquals(listOf("s1", "s2"), outbox.sessions())
        assertNull(outbox.list("s1").first().failed, "on its way, not failed")

        outbox.forget("s1", "l1")
        assertEquals(listOf("l2"), outbox.list("s1").map { it.input.localId })
        outbox.forget("s1", "nope")
        assertEquals(listOf("l2"), outbox.list("s1").map { it.input.localId }, "forgetting what is not carried changes nothing")
    }

    @Test
    fun `said again, the entry stays where it was, and keeps what it already carries`() = runTest {
        val outbox = outbox()
        outbox.whenLoaded()
        outbox.remember(input(localId = "l1"))
        outbox.remember(input(localId = "l2"))
        clock += 3_000
        outbox.markAttempted("s1", "l1")
        outbox.markFailed("s1", "l1", "the line")
        outbox.remember(input(localId = "l3"))
        outbox.remember(input(localId = "l1"), keptFrom = null)

        val entry = outbox.list("s1")[0]
        assertEquals("l1", entry.input.localId, "where it was: what was typed after it is still after it")
        assertEquals(4_000L, entry.attemptedAt, "an earlier request of it may have reached the hub")
        assertNull(entry.failed, "it is on its way again")
        assertEquals(listOf("l1", "l2", "l3"), outbox.list("s1").map { it.input.localId })
    }

    @Test
    fun `a kept copy rides with the send it is a copy of`() = runTest {
        val outbox = outbox()
        outbox.whenLoaded()
        outbox.remember(input(localId = "l1"))
        outbox.remember(input(localId = "k1", text = "the text"), keptFrom = "l1")
        val copy = outbox.keptCopiesOf("s1", "l1").single()
        assertEquals("k1", copy.input.localId)
        assertEquals("l1", copy.keptFrom)
        // Said again without saying what it is a copy of: what it already carries stays with it.
        outbox.remember(input(localId = "k1", text = "the text"))
        assertEquals("l1", outbox.keptCopiesOf("s1", "l1").single().keptFrom)
        assertTrue(outbox.keptCopiesOf("s1", "l2").isEmpty())
    }

    @Test
    fun `a retry takes its place behind the line, carrying what it carries`() = runTest {
        val outbox = outbox()
        outbox.whenLoaded()
        outbox.remember(input(localId = "l1"))
        outbox.remember(input(localId = "l2"))
        outbox.remember(input(localId = "l3"))

        outbox.putBehindTheLine("s1", "l1")
        assertEquals(listOf("l2", "l3", "l1"), outbox.line("s1").onTheirWay)
        outbox.putBehindTheLine("s1", "l1")
        assertEquals(listOf("l2", "l3", "l1"), outbox.line("s1").onTheirWay, "already last: nothing moves")
        outbox.putBehindTheLine("s1", "nope")
        assertEquals(3, outbox.line("s1").onTheirWay.size)
    }

    @Test
    fun `the line holds the sends on their way in order, and the failed ones apart`() = runTest {
        val outbox = outbox()
        outbox.whenLoaded()
        outbox.remember(input(localId = "l1"))
        outbox.remember(input(localId = "l2"))
        outbox.remember(input(localId = "l3"))
        outbox.markFailed("s1", "l2", "the line")
        assertEquals(listOf("l1", "l3"), outbox.line("s1").onTheirWay)
        assertEquals(setOf("l2"), outbox.line("s1").failed)
        // Said again: it takes its place behind the line, not failed.
        outbox.putBehindTheLine("s1", "l2")
        outbox.remember(input(localId = "l2"))
        assertEquals(listOf("l1", "l3", "l2"), outbox.line("s1").onTheirWay)
        assertTrue(outbox.line("s1").failed.isEmpty())
    }

    @Test
    fun `a full outbox refuses rather than drop the oldest, and marks the attempt and the failure`() = runTest {
        val outbox = outbox(capacity = 3)
        outbox.whenLoaded()
        repeat(3) { index -> outbox.remember(input(localId = "l$index")) }
        assertTrue(outbox.isFull())
        assertEquals(3, outbox.size())
        // A new one is refused — not carried by letting an older one go.
        assertFalse(outbox.remember(input(localId = "l3")))
        assertEquals(3, outbox.size())
        // One said again replaces its own entry: capacity is not its problem.
        assertTrue(outbox.remember(input(localId = "l0")))
        assertEquals(3, outbox.size())

        clock += 2_000
        outbox.markAttempted("s1", "l1")
        assertEquals(3_000L, outbox.list("s1").first { it.input.localId == "l1" }.attemptedAt)
        outbox.markAttempted("s1", "nope")
        assertEquals(1, outbox.list("s1").count { it.attemptedAt != null })

        outbox.markFailed("s1", "l1", null)
        assertNull(outbox.list("s1").first { it.input.localId == "l1" }.failed, "no reason is a failure said as none: it is back on its way")
        outbox.markFailed("s1", "l1", "the line")
        assertEquals("the line", outbox.list("s1").first { it.input.localId == "l1" }.failed)
        outbox.markFailed("s1", "nope", "not carried")
        assertEquals(1, outbox.list("s1").count { it.failed != null })

        outbox.forget("s1", "l0")
        assertFalse(outbox.isFull())
    }

    @Test
    fun `what is carried moves whenever the entries change`() = runTest {
        val outbox = outbox()
        outbox.whenLoaded()
        val before = outbox.version.value
        outbox.remember(input(localId = "l1"))
        assertEquals(before + 1, outbox.version.value)
        outbox.markFailed("s1", "l1", "why")
        assertEquals(before + 2, outbox.version.value)
        outbox.forget("s1", "l1")
        assertEquals(before + 3, outbox.version.value)
    }

    @Test
    fun `nothing is kept from an unreadable file, and what cannot be written leaves the entries working here`() = runTest {
        val dir = Files.createTempDirectory("send-outbox")
        val file = dir.resolve("send-outbox.json").toFile()
        file.writeText("{not json")
        val outbox = outbox(store = SendOutboxStore.OnDisk(file))
        outbox.whenLoaded()
        assertTrue(outbox.list("s1").isEmpty())

        outbox.remember(input(localId = "l1"))
        runCurrent()
        file.writeText("{broken again")
        val reloaded = outbox(store = SendOutboxStore.OnDisk(file))
        reloaded.whenLoaded()
        assertTrue(reloaded.list("s1").isEmpty(), "what is there but cannot be read is treated as nothing")
    }

    @Test
    fun `what is carried outlives the process, in its order`() = runTest {
        val dir = Files.createTempDirectory("send-outbox")
        val file = dir.resolve("send-outbox.json").toFile()
        val outbox = outbox(store = SendOutboxStore.OnDisk(file))
        outbox.whenLoaded()
        outbox.remember(input(localId = "l1"))
        outbox.remember(input(localId = "l2"))
        clock += 4_000
        outbox.markAttempted("s1", "l2")
        outbox.remember(input(localId = "l3"))
        outbox.markFailed("s1", "l3", "the line")
        runCurrent()

        val next = outbox(store = SendOutboxStore.OnDisk(file))
        next.whenLoaded()
        assertEquals(listOf("l1", "l2", "l3"), next.list("s1").map { it.input.localId })
        assertEquals(5_000L, next.list("s1")[1].attemptedAt)
        assertEquals("the line", next.list("s1")[2].failed)
    }

    @Test
    fun `an oversized inline preview is stripped on the way to disk`() = runTest {
        val dir = Files.createTempDirectory("send-outbox")
        val file = dir.resolve("send-outbox.json").toFile()
        val outbox = outbox(store = SendOutboxStore.OnDisk(file))
        outbox.whenLoaded()
        val huge = "x".repeat(MAX_PERSISTED_PREVIEW_URL_CHARS + 1)
        val small = "y".repeat(8)
        outbox.remember(
            OutboxSendInput(
                sessionId = "s1", text = "with files", localId = "l1", createdAt = 1,
                attachments = listOf(
                    AttachmentMetadata(id = "a1", filename = "one", mimeType = "image/png", size = 1, path = "/p1", previewUrl = huge),
                    AttachmentMetadata(id = "a2", filename = "two", mimeType = "image/png", size = 1, path = "/p2", previewUrl = small),
                ),
            ),
        )
        runCurrent()

        val next = outbox(store = SendOutboxStore.OnDisk(file))
        next.whenLoaded()
        val kept = next.list("s1").single().input.attachments!!
        assertNull(kept[0].previewUrl, "the huge one is dropped before the write")
        assertEquals(small, kept[1].previewUrl)
        assertEquals("/p1", kept[0].path, "the rest of it is carried")
    }

    @Test
    fun `an entry moves with its send to the session a resume gave it, keeping what it carries`() = runTest {
        val outbox = outbox()
        outbox.whenLoaded()
        outbox.remember(input(localId = "l1"))
        outbox.markAttempted("s1", "l1")
        outbox.markFailed("s1", "l1", "why")
        outbox.remember(input(localId = "l1"), keptFrom = "l0")
        outbox.markFailed("s1", "l1", "why")

        outbox.rekey(fromSessionId = "s1", toSessionId = "s2", localId = "l1", input = input(localId = "l1"))
        assertTrue(outbox.list("s1").isEmpty())
        val moved = outbox.list("s2").single()
        assertEquals("l1", moved.input.localId)
        assertEquals("s2", moved.input.sessionId)
        assertEquals("why", moved.failed, "its failure moves with it")
        assertEquals(1_000L, moved.attemptedAt, "its attempt moves with it")
        assertEquals("l0", moved.keptFrom, "what it is a copy of moves with it")
        // One move adds nothing: capacity is untouched.
        assertEquals(1, outbox.size())
    }

    @Test
    fun `what is carried is on disk the moment it is carried, and its attempt with it`() = runTest {
        val dir = Files.createTempDirectory("send-outbox")
        val file = dir.resolve("send-outbox.json").toFile()
        val outbox = outbox(store = SendOutboxStore.OnDisk(file))
        outbox.whenLoaded()
        outbox.remember(input(localId = "l1"))
        clock += 2_000
        outbox.markAttempted("s1", "l1")
        outbox.markFailed("s1", "l1", "why")
        // No scheduler pass, no yield: the next process already finds all of it, or a death
        // between a composer clearing and this write would lose the message — and one between
        // the request and its write would have the send posted again unasked.
        val next = SendOutbox(SendOutboxStore.OnDisk(file), backgroundScope, now = { clock })
        next.whenLoaded()
        val entry = next.list("s1").single()
        assertEquals("l1", entry.input.localId)
        assertEquals(3_000L, entry.attemptedAt)
        assertEquals("why", entry.failed)
    }

    @Test
    fun `the file is written in the web's own shape`() = runTest {
        val dir = Files.createTempDirectory("send-outbox")
        val file = dir.resolve("send-outbox.json").toFile()
        val outbox = outbox(store = SendOutboxStore.OnDisk(file))
        outbox.whenLoaded()
        assertTrue(outbox.remember(OutboxSendInput(sessionId = "s1", text = "m", localId = "l1", createdAt = 1)))
        runCurrent()
        val raw = file.readText()
        // `failed` is always written — null while on its way, as the web writes it and as its
        // reader demands — and the input keeps `deliveryMode` and `live` as the web's does.
        assertTrue("\"failed\":null" in raw, "failed is written as null while on its way: $raw")
        assertTrue("\"deliveryMode\":\"queue\"" in raw, "the default delivery mode is kept: $raw")
        assertTrue("\"live\":false" in raw, "the default liveness is kept: $raw")
        assertTrue("\"scheduledAt\":null" in raw, "no schedule is written as the web's null: $raw")
        assertFalse("attemptedAt" in raw, "nothing is said of an attempt that never left")
        assertFalse("keptFrom" in raw, "nothing is said of a copy it is not")

        clock += 1_000
        outbox.markAttempted("s1", "l1")
        outbox.markFailed("s1", "l1", "why")
        runCurrent()
        val updated = file.readText()
        assertTrue("\"failed\":\"why\"" in updated, updated)
        assertTrue("\"attemptedAt\":2000" in updated || "\"attemptedAt\":2.0E3" in updated, updated)
    }

    @Test
    fun `reset carries nothing for any session, here or on disk`() = runTest {
        val dir = Files.createTempDirectory("send-outbox")
        val file = dir.resolve("send-outbox.json").toFile()
        val outbox = outbox(store = SendOutboxStore.OnDisk(file))
        outbox.whenLoaded()
        outbox.remember(input(localId = "l1"))
        outbox.remember(input(localId = "l2", sessionId = "s2"))
        runCurrent()

        outbox.reset()
        runCurrent()
        assertTrue(outbox.list("s1").isEmpty())
        assertTrue(outbox.list("s2").isEmpty())
        assertTrue(outbox.sessions().isEmpty())

        val next = outbox(store = SendOutboxStore.OnDisk(file))
        next.whenLoaded()
        assertTrue(next.list("s1").isEmpty())
        assertTrue(next.list("s2").isEmpty())
    }
}
