package app.hapi.data.send

import java.nio.file.Files
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runTest

/** The web's `lib/abortedSends.ts`: what is remembered, for how long, and what is kept with it. */
class AbortedSendLedgerTest {

    private var clock = 1_000L

    private fun TestScope.ledger(store: AbortedSendStore = AbortedSendStore.InMemory(), maxAge: Long = ABORTED_SEND_MAX_AGE_MS) =
        AbortedSendLedger(store, backgroundScope, now = { clock }, maxAgeMs = maxAge)

    @Test
    fun `a send stopped on the wire is remembered, for its session, until its fate is known`() = runTest {
        val ledger = ledger()
        ledger.whenLoaded()
        assertFalse(ledger.isAborted("s1", "l1"))
        ledger.mark("s1", "l1")
        assertTrue(ledger.isAborted("s1", "l1"))
        assertTrue(ledger.isUnsettled("s1", "l1"))
        assertEquals(setOf("l1"), ledger.abortedOf("s1"))
        assertEquals(emptySet(), ledger.abortedOf("s2"))
        assertFalse(ledger.isAborted("s2", "l1"), "another session's send is not this one's")
        assertFalse(ledger.isAborted("s1", null))
        assertEquals(listOf("s1"), ledger.sessions())

        ledger.noteWord("s1", "l1", AbortedSendWord.ACCEPTED)
        assertTrue(ledger.isAborted("s1", "l1"))
        assertFalse(ledger.isUnsettled("s1", "l1"), "the hub has said something of it")

        ledger.forget("s1", "l1")
        assertFalse(ledger.isAborted("s1", "l1"))
        assertEquals(emptyList(), ledger.sessions())
        assertEquals(emptyList(), ledger.list("s1"))
    }

    @Test
    fun `saying it again for the same send only refreshes its time and what it already knows`() = runTest {
        val ledger = ledger()
        ledger.whenLoaded()
        ledger.mark("s1", "l1")
        ledger.noteWord("s1", "l1", AbortedSendWord.CANCELLED)
        clock += 5_000
        ledger.mark("s1", "l1", again = true)
        val entry = ledger.list("s1").single()
        assertEquals(6_000L, entry.at)
        assertEquals(AbortedSendWord.CANCELLED, entry.word)
        assertTrue(entry.again)
    }

    @Test
    fun `an entry nothing settled is dropped when it is too old to matter, and given up once`() = runTest {
        val ledger = ledger(maxAge = 10_000)
        ledger.whenLoaded()
        ledger.mark("s1", "l1")
        ledger.mark("s1", "l2")
        clock += 9_000
        assertEquals(2, ledger.list("s1").size)
        clock += 2_000
        assertTrue(ledger.abortedOf("s1").isEmpty())
        assertEquals(emptyList(), ledger.list("s1"))
        assertEquals(2, ledger.takeExpired("s1").size)
        assertEquals(emptyList(), ledger.takeExpired("s1"), "heard of once")
    }

    @Test
    fun `a copy kept for an edit stays with its send until the composer has its text or it becomes the failed row`() = runTest {
        val ledger = ledger()
        ledger.whenLoaded()
        assertFalse(ledger.keepCopy("s1", "l1", copy("k1")), "nothing to keep it for")
        ledger.mark("s1", "l1")
        assertTrue(ledger.keepCopy("s1", "l1", copy("k1")))
        assertEquals(copy("k1"), ledger.keptCopiesOf("s1", "l1").single())
        assertEquals("l1", ledger.keptOf("k1")?.first?.localId)
        assertTrue(ledger.failedCopiesOf("s1").isEmpty(), "not a failed row while the composer may still take it")

        ledger.keepCopyAsFailed("s1", "k1")
        assertEquals(copy("k1", keptAsFailed = true), ledger.failedCopiesOf("s1").single())

        // The message went out after all: nothing is left of the copy to retry.
        assertEquals(listOf(copy("k1", keptAsFailed = true)), ledger.dropKeptCopiesOf("s1", "l1"))
        assertTrue(ledger.keptCopiesOf("s1", "l1").isEmpty())
        assertTrue(ledger.isAborted("s1", "l1"), "the send itself is still remembered")

        // The composer took the text: the copy is let go of.
        ledger.keepCopy("s1", "l1", copy("k2"))
        ledger.letGoOfKept("s1", "k2")
        assertTrue(ledger.keptCopiesOf("s1", "l1").isEmpty())
    }

    @Test
    fun `what is said while nobody listens is told when the chat of its session opens, once`() = runTest {
        val ledger = ledger()
        ledger.whenLoaded()
        val heard = ArrayList<AbortedSendSaying>()
        val other = ArrayList<AbortedSendSaying>()
        ledger.say(AbortedSendSaying("s1", "l1", AbortedSendNotice.CANCEL_TOO_LATE))
        ledger.say(AbortedSendSaying("s2", "l9", AbortedSendNotice.CANCEL_UNCONFIRMED))

        val unwatch = ledger.watch("s1") { heard += it }
        assertEquals(listOf("l1"), heard.map { it.localId }, "what was not heard is told first")
        val unwatchOther = ledger.watch("s2") { other += it }

        ledger.say(AbortedSendSaying("s1", "l1", AbortedSendNotice.CANCEL_FAILED))
        ledger.say(AbortedSendSaying("s2", "l9", AbortedSendNotice.CANCELLED))
        assertEquals(listOf(AbortedSendNotice.CANCEL_TOO_LATE, AbortedSendNotice.CANCEL_FAILED), heard.map { it.notice })
        assertEquals(listOf(AbortedSendNotice.CANCEL_UNCONFIRMED, AbortedSendNotice.CANCELLED), other.map { it.notice })

        unwatch()
        unwatchOther()
        ledger.say(AbortedSendSaying("s1", "l2", AbortedSendNotice.CANCELLED))
        assertEquals(2, heard.size)
        val again = ArrayList<AbortedSendSaying>()
        ledger.watch("s1") { again += it }
        assertEquals(listOf("l2"), again.map { it.localId })
    }

    @Test
    fun `the entries outlive the app, and a copy still waiting for the hub comes back as its failed row`() = runTest {
        val file = Files.createTempDirectory("aborted-sends").toFile().resolve("aborted-sends.json")
        val first = AbortedSendLedger(AbortedSendStore.OnDisk(file), backgroundScope, now = { clock })
        first.whenLoaded()
        first.mark("s1", "l1", again = true)
        first.noteWord("s1", "l1", AbortedSendWord.CANCELLED)
        first.mark("s2", "l2")
        first.keepCopy("s2", "l2", copy("k2", keptAsFailed = true))
        first.mark("s3", "l3")
        first.keepCopy("s3", "l3", copy("k3"))
        first.forget("s1", "l0")

        // The write is queued; let it land before the app "goes".
        testScheduler.runCurrent()
        val reloaded = AbortedSendLedger(AbortedSendStore.OnDisk(file), backgroundScope, now = { clock })
        reloaded.whenLoaded()

        assertTrue(reloaded.isAborted("s1", "l1"))
        val entry = reloaded.list("s1").single()
        assertTrue(entry.again)
        assertEquals(AbortedSendWord.CANCELLED, entry.word)
        assertFalse(reloaded.isAborted("s1", "l0"))
        assertEquals(copy("k2", keptAsFailed = true), reloaded.failedCopiesOf("s2").single())
        assertEquals(copy("k3", keptAsFailed = true), reloaded.failedCopiesOf("s3").single(), "nobody is left to hand its text back")
        assertNull(reloaded.list("s3").single().word)

        // A file that says nothing, or what cannot be read, is nothing remembered.
        val broken = Files.createTempDirectory("aborted-sends-broken").toFile().resolve("x.json").apply { writeText("{not json") }
        val none = AbortedSendLedger(AbortedSendStore.OnDisk(broken), backgroundScope, now = { clock })
        none.whenLoaded()
        assertEquals(emptyList(), none.sessions())
    }

    private fun copy(id: String, keptAsFailed: Boolean = false) =
        KeptSend(id = id, text = "hello", createdAt = 1L, keptAsFailed = keptAsFailed)
}
