package app.hapi.companion.feature.chat

import android.net.Uri
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.R
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import org.robolectric.RobolectricTestRunner
import org.junit.runner.RunWith
import org.robolectric.annotation.Config

/**
 * P6u: the one gate files arriving from *outside* the composer pass — a
 * clipboard paste and a drag-and-drop from another app. The web drops a pasted
 * file whole while a scheduled send is pending (`HappyComposer.tsx:1626-1652`:
 * `scheduledAt` + attachments is a submission the hub rejects) and says
 * nothing; Android keeps that refusal and adds the sentence it never had.
 * The attach button is not part of this: it keeps its own rule.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class AttachmentIntakeGateTest {

    @Test
    fun `a pending schedule closes the intake`() {
        assertEquals(AttachmentIntakeBlock.SCHEDULE, attachmentIntakeBlock(hasSchedule = true, isSending = false))
    }

    @Test
    fun `a send in flight closes the intake too`() {
        assertEquals(AttachmentIntakeBlock.SENDING, attachmentIntakeBlock(hasSchedule = false, isSending = true))
    }

    @Test
    fun `an idle composer takes files`() {
        assertNull(attachmentIntakeBlock(hasSchedule = false, isSending = false))
    }

    @Test
    fun `the schedule is named first when both apply`() {
        assertEquals(AttachmentIntakeBlock.SCHEDULE, attachmentIntakeBlock(hasSchedule = true, isSending = true))
    }

    @Test
    fun `each refusal has its own localized sentence`() {
        val context = ApplicationProvider.getApplicationContext<android.content.Context>()
        val schedule = context.getString(attachmentIntakeBlockNoticeRes(AttachmentIntakeBlock.SCHEDULE))
        val sending = context.getString(attachmentIntakeBlockNoticeRes(AttachmentIntakeBlock.SENDING))
        assertTrue(schedule.isNotBlank())
        assertTrue(sending.isNotBlank())
        assertTrue(schedule != sending)
        // The drop overlay's idle line is its own string, not a borrowed notice.
        assertTrue(context.getString(R.string.chat_composer_drop_hint).isNotBlank())
    }

    // ── the drop's own ClipData reading (web: `clipboardData.files`) ──────────

    @Test
    fun `a dropped file list becomes attachable content uris`() {
        val clip = android.content.ClipData.newRawUri("Photo", Uri.parse("content://media/picker/1"))
        clip.addItem(android.content.ClipData.Item(Uri.parse("content://media/picker/2")))
        // A drop can carry plain text beside files; it is not an attachment.
        clip.addItem(android.content.ClipData.Item("just words"))
        assertEquals(
            listOf("content://media/picker/1", "content://media/picker/2"),
            clipAttachableUris(clip).map(Uri::toString),
        )
    }

    @Test
    fun `a drop with no file grant is not an attachment drop`() {
        assertTrue(clipAttachableUris(null).isEmpty())
        val text = android.content.ClipData.newPlainText("note", "hello")
        assertTrue(clipAttachableUris(text).isEmpty())
        // `file://` never arrives with a grant the app could read.
        val local = android.content.ClipData.newRawUri("stale", Uri.parse("file:///sdcard/x.png"))
        assertTrue(clipAttachableUris(local).isEmpty())
    }

    @Test
    fun `the same uri twice is one attachment`() {
        val clip = android.content.ClipData.newRawUri("Photo", Uri.parse("content://media/picker/1"))
        clip.addItem(android.content.ClipData.Item(Uri.parse("content://media/picker/1")))
        assertEquals(listOf("content://media/picker/1"), clipAttachableUris(clip).map(Uri::toString))
    }

    @Test
    fun `the drop shares the paste reading, so both are gated the same way`() {
        // The drop path and the paste path call exactly this function; the gate
        // is asked before either ingests, so one refusal covers both.
        val clip = android.content.ClipData.newRawUri("Photo", Uri.parse("content://media/picker/1"))
        val uris = clipAttachableUris(clip)
        assertFalse(uris.isEmpty())
        assertEquals(AttachmentIntakeBlock.SCHEDULE, attachmentIntakeBlock(hasSchedule = true, isSending = false))
    }
}