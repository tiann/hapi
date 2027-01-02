package app.hapi.companion.specimens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.unit.dp
import app.hapi.companion.feature.chat.blocks.SessionReceiptBlockView
import app.hapi.protocol.chat.SessionReceipt
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "zh-rCN-w412dp-h1400dp-xxhdpi")
class SessionReceiptSpecimenTest {
    @get:Rule val compose = createComposeRule()

    @Test fun light() = receipts(SpecimenTheme.Light)
    @Test fun dark() = receipts(SpecimenTheme.Dark)
    @Test fun oled() = receipts(SpecimenTheme.Oled)

    private fun receipts(theme: SpecimenTheme) {
        fun reply(text: String, truncated: Boolean = false) = SessionReceipt.Reply(text, truncated)
        compose.setContent {
            Specimen(theme) {
                Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
                    SessionReceiptBlockView(
                        "short",
                        SessionReceipt("s1", "修复解析器", 1, listOf(reply("修好了，`bun run test:web` 全部通过。\n\n- 改了 `parse()`\n- 补了一个测试")), emptyList()),
                    )
                    SessionReceiptBlockView(
                        "long",
                        SessionReceipt("s2", "codex worker: investigate why receipts repeat", 3, listOf(reply("先看了一遍。"), reply(LONG)), emptyList()),
                    )
                    SessionReceiptBlockView(
                        "cut",
                        SessionReceipt("s3", "日志整理", 1, listOf(reply("```\n[info] started\n[info] step 1", truncated = true)), emptyList()),
                    )
                    SessionReceiptBlockView(
                        "none",
                        SessionReceipt(
                            "s4", "数据导入", 2, emptyList(),
                            listOf(SessionReceipt.Unanswered.Canceled, SessionReceipt.Unanswered.Died("it stopped before replying")),
                        ),
                    )
                }
            }
        }
        compose.captureSpecimen("session-receipts", theme)
    }

    private companion object {
        val LONG = "## 结论\n\n" + (1..12).joinToString("\n\n") { "$it. 同一轮里插入的消息各自发一条回执，所以会**重复**。" }
    }
}
