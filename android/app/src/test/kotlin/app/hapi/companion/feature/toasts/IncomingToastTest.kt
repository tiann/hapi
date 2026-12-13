package app.hapi.companion.feature.toasts

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import kotlin.test.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * What a toast the hub sent says in the user's language: web
 * `lib/incoming-toast.test.tsx`, case for case. The words expected here are
 * the web's own, read out of its locale files when this file was written.
 *
 * Robolectric resolves a language's resources only when the test says which
 * it runs in, so each language is a class of its own.
 */
private const val STUCK = "\"check the deploy\" is waiting in Release: the session could not be resumed. The hub keeps retrying."
private const val WITHOUT_PREVIEW = "A scheduled message is waiting in Release: the session could not be resumed. The hub keeps retrying."
private const val COLON = "\"ping\" is waiting in fix: release: the session could not be resumed. The hub keeps retrying."
private const val TAKEN = "The agent process reported that it took the prompt."

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class IncomingToastTest {
    private val context: Context = ApplicationProvider.getApplicationContext()
    private val en = incomingToastStrings(context)

    @Test
    fun `a scheduled message stuck on a session that will not resume`() {
        assertEquals(
            listOf("Scheduled message not sent", "\"check the deploy\" is waiting in Release: the session could not be resumed. The hub keeps retrying."),
            incomingToast("Scheduled message not sent", STUCK, en).toList(),
        )
    }

    @Test
    fun `a message without a preview is named as the hub names it in English`() {
        assertEquals(
            listOf("Scheduled message not sent", "A scheduled message is waiting in Release: the session could not be resumed. The hub keeps retrying."),
            incomingToast("Scheduled message not sent", WITHOUT_PREVIEW, en).toList(),
        )
    }

    @Test
    fun `a session name with a colon of its own stays whole`() {
        assertEquals(
            listOf("Scheduled message not sent", "\"ping\" is waiting in fix: release: the session could not be resumed. The hub keeps retrying."),
            incomingToast("Scheduled message not sent", COLON, en).toList(),
        )
    }

    @Test
    fun `the title is translated and the body shown as it came when the body has another shape`() {
        assertEquals(
            listOf("Scheduled message not sent", "Something else"),
            incomingToast(" Scheduled message not sent ", "Something else", en).toList(),
        )
    }

    @Test
    fun `a prompt of a deleted or paused task that reached the agent after all`() {
        assertEquals(
            listOf("A prompt of a deleted task reached the agent", "When you deleted the task, the agent's process still held one of its prompts, and the agent has taken it after all. Check the session."),
            incomingToast("Deleted task prompt was taken", TAKEN, en).toList(),
        )
        assertEquals(
            listOf("A prompt of a paused task reached the agent", "When you paused the task, the agent's process still held the prompt that was pulled back, and the agent has taken it after all. The task does not send it again."),
            incomingToast("Paused task prompt was taken", TAKEN, en).toList(),
        )
    }

    @Test
    fun `an input request, a permission request, a task that finished or failed, and a ready without the waiting shape`() {
        assertEquals(
            listOf("Codex needs your input", "What next?"),
            incomingToast("Codex needs your input", "What next?", en).toList(),
        )
        assertEquals(
            listOf("Permission Request", "Bash (npm test)"),
            incomingToast("Permission Request", "Bash (npm test)", en).toList(),
        )
        assertEquals(
            listOf("Task completed", "Done"),
            incomingToast("Task completed", "Done", en).toList(),
        )
        assertEquals(
            listOf("Task failed", "exit 1"),
            incomingToast("Task failed", "exit 1", en).toList(),
        )
        assertEquals(
            listOf("Ready for input", "Something else"),
            incomingToast("Ready for input", "Something else", en).toList(),
        )
        // How the hub writes "is waiting in" is not part of what it means.
        assertEquals(
            listOf("Ready for input", "Codex is waiting in Release"),
            incomingToast("Ready for input", "Codex IS WAITING IN Release", en).toList(),
        )
    }

    @Test
    fun `anything else is shown as it came`() {
        assertEquals("Custom title" to "Custom body", incomingToast("Custom title", "Custom body", en))
        assertEquals("  " to "", incomingToast("  ", "", en))
    }
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "zh-rCN")
class IncomingToastTestZh {
    private val context: Context = ApplicationProvider.getApplicationContext()
    private val zh = incomingToastStrings(context)

    @Test
    fun `a scheduled message stuck on a session that will not resume`() {
        assertEquals(
            listOf("定时消息没有发出", "\"check the deploy\" 正在 Release 等待：会话无法恢复。Hub 会继续重试。"),
            incomingToast("Scheduled message not sent", STUCK, zh).toList(),
        )
    }

    @Test
    fun `a message without a preview is named in the user's language`() {
        assertEquals(
            listOf("定时消息没有发出", "一条定时消息 正在 Release 等待：会话无法恢复。Hub 会继续重试。"),
            incomingToast("Scheduled message not sent", WITHOUT_PREVIEW, zh).toList(),
        )
    }

    @Test
    fun `the title is translated and the body shown as it came when the body has another shape`() {
        assertEquals(
            listOf("定时消息没有发出", "Something else"),
            incomingToast(" Scheduled message not sent ", "Something else", zh).toList(),
        )
    }

    @Test
    fun `a prompt of a deleted or paused task that reached the agent after all`() {
        assertEquals(
            listOf("已删除任务的一条消息还是发给了代理", "你删除任务时，代理的进程里还留着它的一条消息，后来还是被接走了。请查看这个会话。"),
            incomingToast("Deleted task prompt was taken", TAKEN, zh).toList(),
        )
        assertEquals(
            listOf("已暂停任务的一条消息还是发给了代理", "你暂停任务时，代理的进程里还留着那条已撤回的消息，后来还是被接走了。任务不会再发这一条。"),
            incomingToast("Paused task prompt was taken", TAKEN, zh).toList(),
        )
    }

    @Test
    fun `the other hub toasts are translated and the rest passes through`() {
        assertEquals(
            listOf("Codex 需要你回答", "What next?"),
            incomingToast("Codex needs your input", "What next?", zh).toList(),
        )
        assertEquals(
            listOf("等待输入", "Codex 正在 Release 等待你的输入"),
            incomingToast("Ready for input", "Codex is waiting in Release", zh).toList(),
        )
        assertEquals(
            listOf("任务完成", "Done"),
            incomingToast("Task completed", "Done", zh).toList(),
        )
        assertEquals("Custom title" to "Custom body", incomingToast("Custom title", "Custom body", zh))
    }
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja")
class IncomingToastTestJa {
    private val context: Context = ApplicationProvider.getApplicationContext()

    @Test
    fun `a scheduled message stuck on a session that will not resume`() {
        assertEquals(
            listOf("予約メッセージは送信されていません", "\"check the deploy\" が Release で待機しています。セッションを再開できませんでした。Hub は再試行を続けます。"),
            incomingToast("Scheduled message not sent", STUCK, incomingToastStrings(context)).toList(),
        )
    }
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ru")
class IncomingToastTestRu {
    private val context: Context = ApplicationProvider.getApplicationContext()

    @Test
    fun `a scheduled message stuck on a session that will not resume`() {
        assertEquals(
            listOf("Запланированное сообщение не отправлено", "\"check the deploy\" ожидает в Release: не удалось возобновить сессию. Hub продолжает попытки."),
            incomingToast("Scheduled message not sent", STUCK, incomingToastStrings(context)).toList(),
        )
    }
}
