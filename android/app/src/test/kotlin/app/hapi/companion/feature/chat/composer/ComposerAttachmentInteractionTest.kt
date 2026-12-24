package app.hapi.companion.feature.chat.composer

import android.app.Application
import android.view.KeyEvent as AndroidKeyEvent
import androidx.compose.material3.Surface
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.key.KeyEvent
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performKeyPress
import androidx.compose.ui.test.performTouchInput
import app.hapi.companion.feature.chat.ComposerUiState
import app.hapi.companion.feature.chat.attachments.AttachmentPickerSheet
import app.hapi.companion.feature.chat.attachments.ComposerAttachmentStatus
import app.hapi.companion.feature.chat.attachments.ComposerAttachmentUi
import app.hapi.companion.ui.theme.HapiTheme
import java.util.concurrent.TimeUnit
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.shadows.ShadowLooper

/**
 * Robolectric Compose UI coverage for PR #2120's real composer interactions:
 * - Long-press drag reorder across unequal chip widths with a preceding visible chip,
 *   verifying both stability (no reverse flicker) and deliberate retreat reversal.
 * - Normal tap/swipe coexistence: quick swipe does not reorder; remove and failed-chip
 *   retry taps still work; releasing a long-press on a failed chip does not trigger retry.
 * - Ctrl+V hardware-keyboard paste interception (and suppression during share import).
 * - "+" sheet clipboard row visibility even when the clip has no label or MIME detail.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = Application::class, qualifiers = "w600dp-h915dp-xxhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ComposerAttachmentInteractionTest {
    @get:Rule val compose = createComposeRule()

    private fun chip(
        id: String,
        filename: String,
        status: ComposerAttachmentStatus = ComposerAttachmentStatus.Ready,
    ) = ComposerAttachmentUi(
        id = id,
        filename = filename,
        mimeType = "image/png",
        sizeBytes = 1024,
        previewBytes = null,
        status = status,
    )

    @Test
    fun longPressDragWithPrecedingChipAndUnequalWidthsReordersOnceAndRetreatsCleanly() {
        val items = mutableStateOf(
            listOf(
                chip("p", "p.png"),
                chip("a", "a.jpg"),
                chip("b", "very-long-attachment-filename.png"),
            ),
        )
        val moves = mutableListOf<Pair<Int, Int>>()

        compose.setContent {
            HapiTheme {
                Surface {
                    ChatComposer(
                        state = ComposerUiState(text = "", isSending = false, canSteer = false),
                        onTextChange = { _, _, _ -> },
                        onSend = {},
                        onSendSteer = {},
                        onAbort = {},
                        attachments = items.value,
                        onAttachmentMove = { from, to ->
                            moves += from to to
                            val next = items.value.toMutableList()
                            next.add(to, next.removeAt(from))
                            items.value = next
                        },
                    )
                }
            }
        }

        val trayBounds = compose.onNodeWithTag("chat-composer-attachments").fetchSemanticsNode().boundsInRoot
        val narrowBounds = compose.onNodeWithText("a.jpg").fetchSemanticsNode().boundsInRoot
        val wideBounds = compose.onNodeWithText("very-long-attachment-filename.png").fetchSemanticsNode().boundsInRoot

        val startLocal = Offset(
            x = narrowBounds.center.x - trayBounds.left,
            y = narrowBounds.center.y - trayBounds.top,
        )
        val endLocalX = (wideBounds.right - trayBounds.left) - 4f
        val y = startLocal.y

        // Long-press on the narrow chip (index 1, after preceding chip "p"),
        // then drag rightward step-by-step across the wider neighbor "b".
        var lpMs = 500L
        compose.onNodeWithTag("chat-composer-attachments").performTouchInput {
            lpMs = viewConfiguration.longPressTimeoutMillis
            down(startLocal)
        }
        compose.mainClock.advanceTimeBy(lpMs + 100L)
        ShadowLooper.idleMainLooper(lpMs + 100L, TimeUnit.MILLISECONDS)
        compose.waitForIdle()

        compose.onNodeWithTag("chat-composer-attachments").performTouchInput {
            val steps = 16
            for (i in 1..steps) {
                val x = startLocal.x + (endLocalX - startLocal.x) * (i.toFloat() / steps)
                moveTo(Offset(x, y))
                advanceEventTime(16L)
            }
        }
        compose.waitForIdle()

        assertEquals(listOf(1 to 2), moves)
        assertEquals(listOf("p", "b", "a"), items.value.map { it.id })

        // Genuine retreat back across B's new midpoint reverses the order cleanly.
        compose.onNodeWithTag("chat-composer-attachments").performTouchInput {
            val steps = 16
            for (i in 1..steps) {
                val x = endLocalX + (startLocal.x - endLocalX) * (i.toFloat() / steps)
                moveTo(Offset(x, y))
                advanceEventTime(16L)
            }
            up()
        }
        compose.waitForIdle()

        assertEquals(listOf(1 to 2, 2 to 1), moves)
        assertEquals(listOf("p", "a", "b"), items.value.map { it.id })
    }

    @Test
    fun quickSwipeDoesNotReorderAndChipTapsRemainIntact() {
        val items = mutableStateOf(
            listOf(
                chip("a", "a.jpg", status = ComposerAttachmentStatus.Failed),
                chip("b", "very-long-attachment-filename.png"),
            ),
        )
        val moves = mutableListOf<Pair<Int, Int>>()
        val retried = mutableListOf<String>()
        val removed = mutableListOf<String>()

        compose.setContent {
            HapiTheme {
                Surface {
                    ChatComposer(
                        state = ComposerUiState(text = "", isSending = false, canSteer = false),
                        onTextChange = { _, _, _ -> },
                        onSend = {},
                        onSendSteer = {},
                        onAbort = {},
                        attachments = items.value,
                        onAttachmentMove = { from, to -> moves += from to to },
                        onAttachmentRetry = { retried += it },
                        onAttachmentRemove = { removed += it },
                    )
                }
            }
        }

        val trayBounds = compose.onNodeWithTag("chat-composer-attachments").fetchSemanticsNode().boundsInRoot
        val firstBounds = compose.onNodeWithText("a.jpg").fetchSemanticsNode().boundsInRoot
        val secondBounds = compose.onNodeWithText("very-long-attachment-filename.png").fetchSemanticsNode().boundsInRoot
        val startLocal = Offset(
            x = firstBounds.center.x - trayBounds.left,
            y = firstBounds.center.y - trayBounds.top,
        )
        val endLocal = Offset(
            x = (secondBounds.right - trayBounds.left) - 4f,
            y = startLocal.y,
        )

        // Immediate horizontal swipe (no long-press) must not reorder.
        compose.onNodeWithTag("chat-composer-attachments").performTouchInput {
            down(startLocal)
            moveTo(endLocal)
            up()
        }
        compose.waitForIdle()
        assertTrue(moves.isEmpty())

        // Long-press + release on a failed chip must not fire retry.
        var lpMs = 500L
        compose.onNodeWithTag("chat-composer-attachments").performTouchInput {
            lpMs = viewConfiguration.longPressTimeoutMillis
            down(startLocal)
        }
        compose.mainClock.advanceTimeBy(lpMs + 100L)
        ShadowLooper.idleMainLooper(lpMs + 100L, TimeUnit.MILLISECONDS)
        compose.waitForIdle()
        compose.onNodeWithTag("chat-composer-attachments").performTouchInput { up() }
        compose.waitForIdle()
        assertTrue(retried.isEmpty())

        // Short tap on failed chip triggers retry.
        compose.onNodeWithText("a.jpg").performClick()
        assertEquals(listOf("a"), retried)

        // Short tap on remove button triggers removal.
        compose.onNodeWithContentDescription("Remove a.jpg").performClick()
        assertEquals(listOf("a"), removed)
    }

    @Test
    fun ctrlVInterceptsPasteUnlessImportingShare() {
        val importing = mutableStateOf(false)
        var pasteCalls = 0
        compose.setContent {
            HapiTheme {
                Surface {
                    ChatComposer(
                        state = ComposerUiState(
                            text = "",
                            isSending = false,
                            canSteer = false,
                            isImportingShare = importing.value,
                        ),
                        onTextChange = { _, _, _ -> },
                        onSend = {},
                        onSendSteer = {},
                        onAbort = {},
                        onPasteFromClipboard = {
                            pasteCalls++
                            true
                        },
                    )
                }
            }
        }

        val ctrlV = KeyEvent(
            AndroidKeyEvent(0L, 0L, AndroidKeyEvent.ACTION_DOWN, AndroidKeyEvent.KEYCODE_V, 0, AndroidKeyEvent.META_CTRL_ON),
        )
        compose.onNodeWithTag("chat-composer-input").performClick()
        assertTrue(compose.onNodeWithTag("chat-composer-input").performKeyPress(ctrlV))
        assertEquals(1, pasteCalls)

        compose.runOnIdle { importing.value = true }
        compose.onNodeWithTag("chat-composer-input").performKeyPress(ctrlV)
        assertEquals(1, pasteCalls)
    }

    @Test
    fun attachmentPickerSheetShowsClipboardRowWithoutLabelWhenCallbackPresent() {
        var pasted = 0
        var dismissed = 0
        compose.setContent {
            HapiTheme {
                AttachmentPickerSheet(
                    onDismiss = { dismissed++ },
                    onPickPhotos = {},
                    onTakePhoto = {},
                    onPickFiles = {},
                    clipboardLabel = null,
                    onPasteFromClipboard = { pasted++ },
                )
            }
        }

        compose.onNodeWithText("Paste from clipboard").assertIsDisplayed().performClick()
        assertEquals(1, pasted)
        assertEquals(1, dismissed)
    }

    @Test
    fun attachmentPickerSheetHidesClipboardRowWhenCallbackAbsent() {
        compose.setContent {
            HapiTheme {
                AttachmentPickerSheet(
                    onDismiss = {},
                    onPickPhotos = {},
                    onTakePhoto = {},
                    onPickFiles = {},
                    clipboardLabel = "image/png",
                    onPasteFromClipboard = null,
                )
            }
        }

        compose.onNodeWithText("Paste from clipboard").assertDoesNotExist()
    }
}
