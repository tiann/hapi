package app.hapi.protocol.chat

import app.hapi.protocol.wire.DecryptedMessage
import app.hapi.protocol.wire.HapiJson
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.serialization.json.JsonElement

/**
 * Message pages leave large inline image previews out and mark the attachment
 * `hasPreview` instead (web `stripLargeInlineImagePreviews`); the bubble then
 * fetches the bytes lazily. Small previews still ride along as `previewUrl`.
 */
class AttachmentHasPreviewTest {

    private fun attachmentsOf(json: String): List<ChatAttachment> {
        val content: JsonElement = HapiJson.parseToJsonElement(
            """{"role":"user","content":{"type":"text","text":"see the screenshot","attachments":$json}}""",
        )
        val normalized = normalizeDecryptedMessage(DecryptedMessage(id = "m1", content = content, createdAt = 1))
        val blocks = reduceChatBlocks(listOfNotNull(normalized), agentState = null, now = { 0 }).blocks
        return blocks.filterIsInstance<UserTextBlock>().single().attachments.orEmpty()
    }

    @Test
    fun `a stripped preview is marked and carries no url`() {
        val attachment = attachmentsOf(
            """[{"id":"a1","filename":"shot.jpg","mimeType":"image/jpeg","size":3,"path":"/u/shot","hasPreview":true}]""",
        ).single()
        assertTrue(attachment.hasPreview)
        assertNull(attachment.previewUrl)
    }

    @Test
    fun `an inline preview keeps its url and is not marked`() {
        val attachment = attachmentsOf(
            """[{"id":"a1","filename":"shot.jpg","mimeType":"image/jpeg","size":3,"path":"/u/shot","previewUrl":"data:image/jpeg;base64,QUJD"}]""",
        ).single()
        assertFalse(attachment.hasPreview)
        assertEquals("data:image/jpeg;base64,QUJD", attachment.previewUrl)
    }

    @Test
    fun `a mark that is not a boolean is not a preview`() {
        val attachment = attachmentsOf(
            """[{"id":"a1","filename":"notes.txt","mimeType":"text/plain","size":3,"path":"/u/notes","hasPreview":"yes"}]""",
        ).single()
        assertFalse(attachment.hasPreview)
    }
}
