package app.hapi.companion.feature.chat

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * P6q, E and A, in the reader's own language: a retry of an unknown delivery and
 * a file the hub would not take are said in the four tables the app ships
 * (`strings_p6q_chat.xml`), not in the hub's English.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "zh-rCN-w412dp-h915dp-xxhdpi")
class P6qChatWordsTest {
    private val context: Context get() = ApplicationProvider.getApplicationContext()

    @Test
    fun `a retry that found nothing says why, in Chinese`() {
        val missing = assertNotNull(
            chatNoticeToast(context, ChatNotice.RetryQueuedFailed(reason = ChatNotice.RetryQueuedFailed.Reason.MISSING)),
        )
        assertEquals("重试失败", missing.title)
        assertEquals("消息已不存在", missing.body)

        val unavailable = assertNotNull(
            chatNoticeToast(context, ChatNotice.RetryQueuedFailed(reason = ChatNotice.RetryQueuedFailed.Reason.UNAVAILABLE)),
        )
        assertEquals("重试失败", unavailable.title)
        assertEquals("代理仍在处理这条消息的发送结果", unavailable.body)
    }

    @Test
    fun `an upload that did not go says so, in Chinese, and the cancel keeps its own sentence`() {
        val upload = assertNotNull(chatNoticeToast(context, ChatNotice.AttachmentUploadFailed))
        assertEquals("上传失败", upload.title)
        assertEquals("文件还在你设备上——点一下卡片重试。", upload.body)

        val cancel = assertNotNull(chatNoticeToast(context, ChatNotice.CancelQueuedFailed(null)))
        assertEquals("没取消成，消息还在", cancel.title)
        assertEquals("", cancel.body)
    }
}
