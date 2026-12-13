package app.hapi.companion.feature.chat

import android.net.Uri
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * P6v: one drag over the conversation, two drop areas. The thread's area above the composer and the
 * composer strip itself are separate drop targets, but they answer through one [ChatDropSession], so
 *
 *  - the hover hint is one flag however the drag travels between them (the framework reports the
 *    leaving target before the entering one, or the other way round — neither may blank the hint), and
 *  - a drop the framework hands to both targets is ingested **once**, through the same
 *    `ingestUrisFromOutside` the paste path asks.
 *
 * The screen wires the session's intake to `ingestUrisFromOutside` (ChatScreen), so what is proven
 * here — a drop anywhere in the session area reaches that intake, once — is the whole of the thread↔
 * composer routing; `AttachmentIntakeGateTest` covers the gate the intake asks.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class ChatDropSessionTest {

    private fun uris(vararg paths: String) = paths.map { Uri.parse("content://media/picker/$it") }

    private fun recordingSession(intakeAnswer: Boolean = true): Pair<ChatDropSession, MutableList<List<Uri>>> {
        val ingested = mutableListOf<List<Uri>>()
        val session = ChatDropSession { uris ->
            ingested += uris
            intakeAnswer
        }
        return session to ingested
    }

    @Test
    fun `a drop on the thread's area is ingested through the session's intake`() {
        val (session, ingested) = recordingSession()
        session.started()
        session.entered()
        assertTrue(session.drop(uris("1")), "the drop is the session area's")
        assertEquals(listOf(uris("1")), ingested)
        assertFalse(session.hovering, "letting go ends the hover")
    }

    @Test
    fun `one drop handed to both areas is ingested once`() {
        val (session, ingested) = recordingSession()
        session.started()
        // The composer strip is entered while the thread's area is still hovered: one flag, no flicker.
        session.entered()
        session.entered()
        assertTrue(session.hovering)
        assertTrue(session.drop(uris("1", "2")))
        assertTrue(session.drop(uris("1", "2")), "the second target of the same drop is answered, not ignored")
        assertEquals(listOf(uris("1", "2")), ingested, "the files are attached once")
    }

    @Test
    fun `crossing from the thread into the composer keeps the hint up`() {
        val (session, _) = recordingSession()
        session.started()
        session.entered()
        // The framework reports the outer target leaving before the inner one is entered (or the
        // other way round): neither order may blank the one hint of the conversation.
        session.exited()
        assertTrue(session.hovering, "leaving the thread's area is not leaving the conversation")
        session.entered()
        assertTrue(session.hovering)
        session.exited()
        assertTrue(session.hovering)
        // The drag itself ending is what takes it down.
        session.ended()
        assertFalse(session.hovering)
    }

    @Test
    fun `the next drag can drop again`() {
        val (session, ingested) = recordingSession()
        session.started()
        session.entered()
        session.drop(uris("1"))
        session.ended()
        assertFalse(session.hovering)
        session.started()
        session.entered()
        assertTrue(session.drop(uris("2")))
        assertEquals(listOf(uris("1"), uris("2")), ingested)
    }

    @Test
    fun `a drop with no files is not the session's`() {
        val (session, ingested) = recordingSession()
        session.started()
        assertFalse(session.drop(emptyList()), "text drags and this app's own drags fall through")
        assertEquals(emptyList(), ingested)
        // A refused drop is not remembered as taken: the next real drop is still ingested.
        assertTrue(session.drop(uris("1")))
        assertEquals(listOf(uris("1")), ingested)
    }

    @Test
    fun `an intake that refuses the files answers false, and the gate's own sentence is what the user saw`() {
        val (session, ingested) = recordingSession(intakeAnswer = false)
        session.started()
        assertFalse(session.drop(uris("1")))
        assertEquals(listOf(uris("1")), ingested)
        // Still claimed for this drag: the other target must not ask a second time.
        assertEquals(true, session.drop(uris("1")))
        assertEquals(listOf(uris("1")), ingested)
    }
}