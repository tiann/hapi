package app.hapi.companion.specimens

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextReplacement
import app.hapi.companion.feature.chat.HistoryActionConfirmDialog
import app.hapi.companion.feature.chat.PendingHistoryAction
import app.hapi.companion.feature.sessions.DeleteSessionDialog
import app.hapi.companion.feature.sessions.DialogRefusal
import app.hapi.companion.feature.sessions.RenameSessionDialog
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.data.api.ApiError
import com.github.takahirom.roborazzi.ExperimentalRoborazziApi
import com.github.takahirom.roborazzi.captureScreenRoboImage
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The dialogs that keep a refusal inside themselves (web `RenameSessionDialog`,
 * `DeleteSessionDialog` on `ConfirmDialog`): light and dark in Chinese, paired
 * with the web reference shots in `web-ref-usage/zh-CN-{light,dark}/`; and the
 * rewind confirm, which is the same `ConfirmDialog`.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "zh-rCN-w412dp-h915dp-xxhdpi")
@OptIn(ExperimentalRoborazziApi::class)
class DialogErrorSpecimenTest {
    @get:Rule val compose = createComposeRule()

    @Test fun renameLight() = showRename("dialog-error-rename", SpecimenTheme.Light)
    @Test fun renameDark() = showRename("dialog-error-rename", SpecimenTheme.Dark)
    @Test fun deleteLight() = showDelete("dialog-error-delete", SpecimenTheme.Light)
    @Test fun deleteDark() = showDelete("dialog-error-delete", SpecimenTheme.Dark)
    @Test fun historyLight() = showHistory("dialog-error-history", SpecimenTheme.Light)
    @Test fun historyDark() = showHistory("dialog-error-history", SpecimenTheme.Dark)

    private fun showRename(name: String, theme: SpecimenTheme) {
        compose.setContent {
            HapiTheme(darkTheme = theme.dark, dynamicColor = false, oled = theme.oled) {
                Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
                    Box(Modifier.fillMaxSize())
                }
                RenameSessionDialog(
                    initialName = "",
                    onConfirm = { _, _ -> throw ApiError(500, body = """{"error":"refused"}""") },
                    onLockChange = {},
                    onDismiss = {},
                    onSuggestTitle = { "A suggested title" },
                )
            }
        }
        compose.waitForIdle()
        compose.onNodeWithTag("rename-session-field-input").performTextReplacement("(renamed)")
        compose.onNodeWithText("保存").performClick()
        compose.waitForIdle()
        captureScreenRoboImage("build/outputs/roborazzi/specimens/$name-${theme.name.lowercase()}.png")
    }

    /** A rewind the hub refused: the same `ConfirmDialog`, said in the same red block (no web shot: the reference hub has the preview route, so its web shows the preview dialog). */
    private fun showHistory(name: String, theme: SpecimenTheme) {
        compose.setContent {
            HapiTheme(darkTheme = theme.dark, dynamicColor = false, oled = theme.oled) {
                Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
                    Box(Modifier.fillMaxSize())
                }
                HistoryActionConfirmDialog(
                    action = PendingHistoryAction.Rewind(messageLocalId = "u-local-1"),
                    pending = false,
                    onConfirm = {},
                    onDismiss = {},
                    refusal = DialogRefusal.Said("未找到该历史边界消息，或它还没有被调用"),
                )
            }
        }
        compose.waitForIdle()
        captureScreenRoboImage("build/outputs/roborazzi/specimens/$name-${theme.name.lowercase()}.png")
    }

    private fun showDelete(name: String, theme: SpecimenTheme) {
        compose.setContent {
            HapiTheme(darkTheme = theme.dark, dynamicColor = false, oled = theme.oled) {
                Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
                    Box(Modifier.fillMaxSize())
                }
                DeleteSessionDialog(
                    sessionTitle = "fx: event-compact-summary",
                    onConfirm = { throw ApiError(500, body = """{"error":"无法删除该会话：目录正被占用"}""") },
                    onDismiss = {},
                )
            }
        }
        compose.waitForIdle()
        compose.onNodeWithText("删除").performClick()
        compose.waitForIdle()
        captureScreenRoboImage("build/outputs/roborazzi/specimens/$name-${theme.name.lowercase()}.png")
    }
}
