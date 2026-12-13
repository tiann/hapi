package app.hapi.companion.feature.chat.attachments

import app.hapi.data.api.ApiError
import app.hapi.data.api.AttachmentUploadApi
import app.hapi.protocol.wire.DeleteUploadResponse
import app.hapi.protocol.wire.UploadFileResponse
import kotlin.coroutines.ContinuationInterceptor
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.runTest

private const val SESSION = "sess-stopped"

/**
 * A pick on a session that is not live: the hub's upload route wants an active
 * session (`409 session_inactive`), so the tray asks [ComposerAttachments.beforeUpload]
 * first — resume it, and retarget the tray to the id the hub hands back — and,
 * when an attempt is still refused as inactive, asks once more and retries that
 * attempt exactly once. The reason a chip failed comes back through
 * [ComposerAttachments.onUploadFailed] so the page can say it.
 */
class ComposerAttachmentsResumeTest {

    private class FakeUploadApi : AttachmentUploadApi {
        class UploadCall(val sessionId: String, val filename: String)

        val uploads = mutableListOf<UploadCall>()
        val deletes = MutableStateFlow<List<Pair<String, String>>>(emptyList())

        /** Results consumed per call; empty ⇒ success with a derived path. */
        val results = ArrayDeque<Result<UploadFileResponse>>()

        override suspend fun uploadFile(
            sessionId: String,
            filename: String,
            contentBase64: String,
            mimeType: String,
        ): UploadFileResponse = uploadFile(sessionId, filename, contentBase64, mimeType, onProgress = null)

        override suspend fun uploadFile(
            sessionId: String,
            filename: String,
            contentBase64: String,
            mimeType: String,
            onProgress: ((bytesWritten: Long, totalBytes: Long) -> Unit)?,
        ): UploadFileResponse {
            uploads += UploadCall(sessionId, filename)
            val scripted = results.removeFirstOrNull()
                ?: Result.success(UploadFileResponse(success = true, path = "/uploads/$sessionId/$filename"))
            return scripted.getOrThrow()
        }

        override suspend fun deleteUpload(sessionId: String, path: String): DeleteUploadResponse {
            deletes.value = deletes.value + (sessionId to path)
            return DeleteUploadResponse(success = true)
        }
    }

    private fun prepared(id: String = "att-1") = PreparedAttachment(
        id = id,
        filename = "shot.jpg",
        mimeType = "image/jpeg",
        bytes = byteArrayOf(1, 2, 3),
        previewBytes = byteArrayOf(4),
    )

    private fun harness(scope: kotlinx.coroutines.CoroutineScope, api: FakeUploadApi) =
        ComposerAttachments(
            api = api,
            sessionId = SESSION,
            scope = scope,
            encodeDispatcher = scope.coroutineContext[ContinuationInterceptor] as? CoroutineDispatcher
                ?: Dispatchers.Default,
        )

    private fun inactive() = ApiError(status = 409, code = "session_inactive")

    @Test
    fun `a pick on a stopped session resumes first and uploads to the id the hub hands back`() = runTest {
        val api = FakeUploadApi()
        val tray = harness(backgroundScope, api)
        var asked = 0
        tray.beforeUpload = {
            asked += 1
            // The resume superseded the session: the tray moves with it.
            tray.retarget("sess-resumed")
            null
        }

        tray.add(prepared())

        tray.items.first { it.size == 1 && it[0].status == ComposerAttachmentStatus.Ready }
        assertEquals(1, asked, "the gate is asked once, before the first attempt")
        assertEquals(listOf("sess-resumed"), api.uploads.map { it.sessionId })
        assertEquals("sess-resumed", tray.sessionId, "the tray stays on the resumed session")
    }

    @Test
    fun `an attempt refused as session_inactive asks again and retries once, then settles Ready`() = runTest {
        val api = FakeUploadApi()
        val tray = harness(backgroundScope, api)
        var asked = 0
        tray.beforeUpload = {
            asked += 1
            if (asked == 2) tray.retarget("sess-resumed")
            null
        }
        api.results += Result.failure(inactive())

        tray.add(prepared())

        tray.items.first { it.size == 1 && it[0].status == ComposerAttachmentStatus.Ready }
        assertEquals(2, asked, "one resume, and one more before the retry")
        assertEquals(listOf(SESSION, "sess-resumed"), api.uploads.map { it.sessionId })
        assertNull(tray.items.value.single().failure)
    }

    @Test
    fun `a second inactive refusal is the answer - Failed, said with its reason, no third attempt`() = runTest {
        val api = FakeUploadApi()
        val tray = harness(backgroundScope, api)
        var asked = 0
        tray.beforeUpload = { asked += 1; null }
        api.results += Result.failure(inactive())
        api.results += Result.failure(inactive())
        val said = mutableListOf<ComposerAttachmentFailure>()
        tray.onUploadFailed = { _, reason -> said += reason }

        tray.add(prepared())

        val chip = tray.items.first { it.size == 1 && it[0].status == ComposerAttachmentStatus.Failed }[0]
        assertEquals(ComposerAttachmentFailure.SessionInactive, chip.failure)
        assertEquals(listOf(ComposerAttachmentFailure.SessionInactive), said)
        assertEquals(2, api.uploads.size, "one attempt and its one retry")
        assertEquals(2, asked, "and the gate once per attempt")
    }

    @Test
    fun `a resume that did not happen stops the upload and says so on the chip`() = runTest {
        val api = FakeUploadApi()
        val tray = harness(backgroundScope, api)
        tray.beforeUpload = { ComposerAttachmentFailure.SessionInactive }
        val said = mutableListOf<ComposerAttachmentFailure>()
        tray.onUploadFailed = { _, reason -> said += reason }

        tray.add(prepared())

        val chip = tray.items.first { it.size == 1 && it[0].status == ComposerAttachmentStatus.Failed }[0]
        assertEquals(ComposerAttachmentFailure.SessionInactive, chip.failure)
        assertEquals(listOf(ComposerAttachmentFailure.SessionInactive), said)
        assertTrue(api.uploads.isEmpty(), "nothing was sent to the hub")
    }

    @Test
    fun `an upload that fails for its own reasons keeps UploadFailed, not the session's`() = runTest {
        val api = FakeUploadApi()
        val tray = harness(backgroundScope, api)
        tray.beforeUpload = { null }
        api.results += Result.failure(ApiError(status = 500, body = "boom"))
        val said = mutableListOf<ComposerAttachmentFailure>()
        tray.onUploadFailed = { _, reason -> said += reason }

        tray.add(prepared())

        val chip = tray.items.first { it.size == 1 && it[0].status == ComposerAttachmentStatus.Failed }[0]
        assertEquals(ComposerAttachmentFailure.UploadFailed, chip.failure)
        assertEquals(listOf(ComposerAttachmentFailure.UploadFailed), said)
        assertEquals(1, api.uploads.size)
    }

    @Test
    fun `a chip uploaded before a retarget is deleted from the session that holds it`() = runTest {
        val api = FakeUploadApi()
        val tray = harness(backgroundScope, api)
        tray.add(prepared())
        tray.items.first { it.size == 1 && it[0].status == ComposerAttachmentStatus.Ready }

        tray.retarget("sess-other")
        tray.remove("att-1")

        assertEquals(
            listOf("sess-stopped" to "/uploads/sess-stopped/shot.jpg"),
            api.deletes.first { it.isNotEmpty() },
        )
    }
}
