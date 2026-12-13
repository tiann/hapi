package app.hapi.companion.feature.chat

import app.hapi.data.api.ApiError
import app.hapi.data.api.MessageAttachmentPreview
import app.hapi.protocol.chat.ChatAttachment
import app.hapi.protocol.chat.NormalizedMessage
import app.hapi.protocol.chat.normalizeDecryptedMessage
import app.hapi.protocol.wire.AttachmentMetadata
import app.hapi.protocol.wire.MessagesResponse
import app.hapi.protocol.wire.OptionalField
import app.hapi.protocol.wire.SendMessageRequest
import app.hapi.protocol.window.MessageStatus
import app.hapi.protocol.window.WindowMessage
import app.hapi.protocol.window.buildOptimisticMessage
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withTimeout
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Attachment previews the message page left out (`hasPreview`): the hub strips
 * large inline image previews from message pages but still holds the bytes, and
 * the CLI rebuilds a file on the runner from its `previewUrl` — so a retried
 * send has to fetch the preview back first or it would drop the screenshot
 * (web `attachmentPreviews.rehydrateAttachmentPreviews` + `hydrateRetry`).
 */
private class PreviewApi : FakeMessagesApi() {
    val previewCalls = MutableStateFlow<List<Triple<String, String, String>>>(emptyList())
    val sent = MutableStateFlow<List<SendMessageRequest>>(emptyList())

    /** What the hub serves for a preview; null ⇒ the route 404s. */
    var previewBytes: ByteArray? = byteArrayOf(1, 2, 3)
    var previewFailure: Exception? = null

    override suspend fun messageAttachmentPreview(
        sessionId: String,
        messageId: String,
        attachmentId: String,
    ): MessageAttachmentPreview {
        previewCalls.value = previewCalls.value + Triple(sessionId, messageId, attachmentId)
        previewFailure?.let { throw it }
        return MessageAttachmentPreview(previewBytes ?: ByteArray(0), "image/jpeg")
    }

    override suspend fun sendMessage(sessionId: String, message: SendMessageRequest) {
        sent.value = sent.value + message
    }
}

private fun shotAttachment(previewUrl: String? = null, hasPreview: Boolean = false) = AttachmentMetadata(
    id = "att-1",
    filename = "shot.jpg",
    mimeType = "image/jpeg",
    size = 3,
    path = "/uploads/shot.jpg",
    previewUrl = previewUrl,
    hasPreview = hasPreview,
)

/** A failed row the hub echoed (`id != localId`) whose preview the page left out (web `getMessageAttachments`). */
private fun failedRowWithStrippedPreview(
    attachment: AttachmentMetadata,
    invoked: Boolean = false,
): WindowMessage {
    val built = buildOptimisticMessage(
        localId = "local-1",
        text = "see the screenshot",
        createdAt = 1_000,
        attachments = listOf(attachment),
        status = MessageStatus.Failed,
    )
    val wire = built.wire.copy(
        id = "m-1",
        // A row the agent has taken renders in the thread; an uninvoked one sits in the queued bar.
        invokedAt = if (invoked) OptionalField.Present(1_000) else built.wire.invokedAt,
    )
    return built.copy(wire = wire, status = MessageStatus.Failed)
}

private suspend fun Harness.startWithFailedRow(attachment: AttachmentMetadata): app.hapi.data.store.MessageWindowStore {
    api.tailResponses += MessagesResponse(emptyList(), page("latest", hasMore = false))
    viewModel.start()
    val store = messageWindows.open(SESSION_ID)
    store.appendOptimistic(failedRowWithStrippedPreview(attachment))
    store.state.first { state -> state.messages.any { it.localId == "local-1" && it.status == MessageStatus.Failed } }
    return store
}

class ChatViewModelAttachmentPreviewTest {

    @Test
    fun `a retry fetches the preview back before it sends and carries it as a data url`() = runTest {
        val api = PreviewApi()
        val h = Harness(this, ScriptedTransport(listOf("ok")), api)
        h.startWithFailedRow(shotAttachment(hasPreview = true))

        h.viewModel.retryFailedMessage("local-1")
        val request = withTimeout(1_000) { api.sent.first { it.isNotEmpty() } }.single()

        // The hub is asked by the row's own message id and the attachment's id.
        assertEquals(listOf(Triple(SESSION_ID, "m-1", "att-1")), api.previewCalls.value)
        assertEquals("data:image/jpeg;base64,AQID", request.attachments?.single()?.previewUrl)
        h.viewModel.stop()
    }

    @Test
    fun `a preview the hub no longer has sends the row as it is`() = runTest {
        val api = PreviewApi()
        api.previewBytes = null
        val h = Harness(this, ScriptedTransport(listOf("ok")), api)
        h.startWithFailedRow(shotAttachment(hasPreview = true))

        h.viewModel.retryFailedMessage("local-1")
        val request = withTimeout(1_000) { api.sent.first { it.isNotEmpty() } }.single()

        assertEquals(listOf(Triple(SESSION_ID, "m-1", "att-1")), api.previewCalls.value)
        assertNull(request.attachments?.single()?.previewUrl, "best effort: the name and size still go out")
        h.viewModel.stop()
    }

    @Test
    fun `an older hub without the preview route sends the row as it is`() = runTest {
        val api = PreviewApi()
        api.previewFailure = ApiError(404)
        val h = Harness(this, ScriptedTransport(listOf("ok")), api)
        h.startWithFailedRow(shotAttachment(hasPreview = true))

        h.viewModel.retryFailedMessage("local-1")
        val request = withTimeout(1_000) { api.sent.first { it.isNotEmpty() } }.single()

        assertNull(request.attachments?.single()?.previewUrl)
        h.viewModel.stop()
    }

    @Test
    fun `a row that still carries its preview asks the hub nothing`() = runTest {
        val api = PreviewApi()
        val h = Harness(this, ScriptedTransport(listOf("ok")), api)
        h.startWithFailedRow(shotAttachment(previewUrl = "data:image/jpeg;base64,QUJD"))

        h.viewModel.retryFailedMessage("local-1")
        val request = withTimeout(1_000) { api.sent.first { it.isNotEmpty() } }.single()

        assertTrue(api.previewCalls.value.isEmpty())
        assertEquals("data:image/jpeg;base64,QUJD", request.attachments?.single()?.previewUrl)
        h.viewModel.stop()
    }

    @Test
    fun `an attachment without a preview mark is never fetched`() = runTest {
        val api = PreviewApi()
        val h = Harness(this, ScriptedTransport(listOf("ok")), api)
        h.startWithFailedRow(shotAttachment())

        h.viewModel.retryFailedMessage("local-1")
        withTimeout(1_000) { api.sent.first { it.isNotEmpty() } }

        assertTrue(api.previewCalls.value.isEmpty())
        h.viewModel.stop()
    }

    @Test
    fun `the bubble marks a stripped preview and leaves an inline one alone`() = runTest {
        // The parse the bubble reads (web `MessageAttachments` `isLazyImage`).
        val api = PreviewApi()
        val h = Harness(this, ScriptedTransport(listOf("ok")), api)
        api.tailResponses += MessagesResponse(
            listOf(failedRowWithStrippedPreview(shotAttachment(hasPreview = true), invoked = true).wire),
            page("latest", hasMore = false),
        )
        h.viewModel.start()
        val state = h.viewModel.uiState.first { it.blocks.isNotEmpty() }
        val attachments = state.blocks.filterIsInstance<app.hapi.protocol.chat.UserTextBlock>().single().attachments
        val attachment: ChatAttachment = attachments.orEmpty().single()
        assertTrue(attachment.hasPreview)
        assertNull(attachment.previewUrl)
        // And the bytes are asked for only when something asks (the bubble does, on composition).
        assertTrue(api.previewCalls.value.isEmpty())

        val normalized = normalizeDecryptedMessage(
            failedRowWithStrippedPreview(shotAttachment(previewUrl = "data:image/jpeg;base64,QUJD")).wire,
        ) as NormalizedMessage.User
        assertEquals(false, normalized.attachments?.single()?.hasPreview)
        h.viewModel.stop()
    }
}
