package app.hapi.companion.feature.chat.share

import android.content.Intent
import android.graphics.BitmapFactory
import android.os.Looper
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.chat.AgentTextBlock
import app.hapi.protocol.chat.UserTextBlock
import app.hapi.protocol.chat.VisibleChatBlock
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The share dialog against a transcript and session metadata that keep
 * changing while a session is running, plus tall-card preview downscaling.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-w412dp-h915dp-xxhdpi")
class ShareTurnDialogTest {
    @get:Rule val compose = createComposeRule()

    private fun user(id: String, text: String) =
        UserTextBlock(id, null, 0, null, text, null, null, null, null)

    private fun agent(id: String, text: String) =
        AgentTextBlock(id, null, 0, null, null, null, null, null, text, null)

    private fun waitForShareReady(diagnostics: () -> String = { "" }) {
        try {
            compose.waitUntil(timeoutMillis = 15_000) {
                shadowOf(Looper.getMainLooper()).idle()
                compose.onAllNodes(hasText("Share") and isEnabled()).fetchSemanticsNodes().isNotEmpty()
            }
        } catch (t: Throwable) {
            throw AssertionError("Timed out waiting for Share ready. ${diagnostics()}", t)
        }
    }

    @Test fun `block updates while the dialog is open do not restart the preparation`() {
        val question = user("q1", "how do I share a turn?")
        val answer = agent("a1", "tap the image icon")
        var blocks by mutableStateOf<List<VisibleChatBlock>>(listOf(question, answer))
        val renders = CopyOnWriteArrayList<ShareTurnCapture>()
        val preparedCards = CopyOnWriteArrayList<PreparedCard?>()
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                ShareTurnDialog(
                    target = answer,
                    blocks = blocks,
                    info = null,
                    onDismiss = {},
                    renderCard = { capture ->
                        renders += capture
                        val layout = ShareCardLayout.layoutShareCard(
                            title = capture.title,
                            metadataLabels = capture.caption,
                            segments = capture.segments,
                            measurer = ShareCardBitmap.createMeasurer(),
                            metrics = ShareCardMetrics(width = ShareCardBitmap.CARD_WIDTH_PX.toFloat()),
                            footerText = capture.footerText,
                        )
                        ShareCardBitmap.renderBitmap(layout)
                    },
                    onPrepared = { preparedCards += it },
                )
            }
        }

        waitForShareReady { "renders=${renders.size} prepared=${preparedCards.size}" }
        assertEquals(1, renders.size)

        // The session keeps running: the transcript rebuilds its block list
        // with new objects and one more answer. The turn on screen is the
        // one captured when the dialog opened, so nothing is prepared again.
        blocks = listOf(
            user("q1", "how do I share a turn?"),
            agent("a1", "tap the image icon"),
            agent("a2", "streaming more"),
        )
        compose.waitForIdle()
        shadowOf(Looper.getMainLooper()).idle()

        compose.onNodeWithText("Preparing image…").assertDoesNotExist()
        compose.onNodeWithText("Share").assertIsEnabled()
        assertEquals(1, renders.size)
        assertEquals(1, preparedCards.size)
    }

    @Test fun `live info title and relative timestamp updates while open do not mutate or re-render the frozen snapshot`() {
        val baseNowMs = 1_800_000_000_000L
        var clockMs = baseNowMs
        val question = user("q1", "summarize the deploy")
        val answer = agent("a1", "deploy finished cleanly")
        var blocks by mutableStateOf<List<VisibleChatBlock>>(listOf(question, answer))
        val initialInfo = ShareTurnSessionInfo(
            title = "Initial session title",
            flavor = "codex",
            machineLabel = "MacBook",
            lastActiveAtMs = baseNowMs - 10_000L,
            modelId = "gpt-5.4",
            modelReasoningEffort = "high",
        )
        var info by mutableStateOf<ShareTurnSessionInfo?>(initialInfo)
        val renders = CopyOnWriteArrayList<ShareTurnCapture>()
        val preparedCards = CopyOnWriteArrayList<PreparedCard?>()

        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                ShareTurnDialog(
                    target = answer,
                    blocks = blocks,
                    info = info,
                    onDismiss = {},
                    nowMs = { clockMs },
                    renderCard = { capture ->
                        renders += capture
                        val layout = ShareCardLayout.layoutShareCard(
                            title = capture.title,
                            metadataLabels = capture.caption,
                            segments = capture.segments,
                            measurer = ShareCardBitmap.createMeasurer(),
                            metrics = ShareCardMetrics(width = ShareCardBitmap.CARD_WIDTH_PX.toFloat()),
                            footerText = capture.footerText,
                        )
                        ShareCardBitmap.renderBitmap(layout)
                    },
                    onPrepared = { preparedCards += it },
                )
            }
        }

        waitForShareReady { "renders=${renders.size} prepared=${preparedCards.size}" }
        assertEquals(1, renders.size)
        val frozen = renders.single()
        assertEquals(initialInfo, frozen.info)
        assertEquals("Initial session title", frozen.title)
        assertTrue(frozen.caption.contains("just now"), "expected 'just now' in ${frozen.caption}")
        assertTrue(frozen.caption.contains("gpt-5.4"), "expected 'gpt-5.4' in ${frozen.caption}")

        val initialCard = assertNotNull(preparedCards.single())
        assertTrue(
            initialCard.imageFile.name.startsWith("HAPI-Initial session title-"),
            "unexpected filename ${initialCard.imageFile.name}",
        )

        // Live SSE updates arrive while the dialog is still open: clock advances
        // across relative-time buckets, session title/model/timestamp change,
        // and new transcript blocks stream in.
        clockMs = baseNowMs + 15 * 60_000L
        info = initialInfo.copy(
            title = "Live SSE renamed title",
            lastActiveAtMs = baseNowMs - 5 * 60_000L,
            modelId = "claude-opus-4",
            machineLabel = "OtherHost",
        )
        blocks = listOf(
            user("q1", "summarize the deploy"),
            agent("a1", "deploy finished cleanly"),
            agent("a2", "follow-up message"),
        )
        compose.waitForIdle()
        shadowOf(Looper.getMainLooper()).idle()

        // The frozen snapshot stays intact: no re-render, no reset to Preparing.
        compose.onNodeWithText("Preparing image…").assertDoesNotExist()
        compose.onNodeWithText("Share").assertIsEnabled()
        assertEquals(1, renders.size, "SSE updates must not re-trigger card rendering")
        assertEquals(1, preparedCards.size, "SSE updates must not replace prepared card")
        assertEquals(initialInfo, renders.single().info)
        assertEquals("Initial session title", renders.single().title)
        assertEquals(frozen.caption, renders.single().caption)

        // Clicking Share after SSE updates still exports using the frozen title.
        compose.onNodeWithText("Share").performClick()
        compose.waitForIdle()
        val chooser = assertNotNull(shadowOf(RuntimeEnvironment.getApplication()).nextStartedActivity)
        assertEquals(Intent.ACTION_CHOOSER, chooser.action)
        val inner = assertNotNull(chooser.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java))
        assertEquals(Intent.ACTION_SEND, inner.action)
        assertEquals("image/png", inner.type)
        assertEquals("Initial session title", inner.getStringExtra(Intent.EXTRA_TITLE))
    }

    @Test fun `tall turn keeps full resolution png export while preview bitmap stays under GPU texture cap`() {
        val question = user("q1", "walk through every step")
        // 150 short lines render ~6,200px tall (> 4096px GPU preview cap, < 9000px card cap).
        val tallAnswerText = (1..150).joinToString("\n") { line -> "Step $line: preview cap check" }
        val answer = agent("a1", tallAnswerText)
        val preparedCards = CopyOnWriteArrayList<PreparedCard?>()

        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                ShareTurnDialog(
                    target = answer,
                    blocks = listOf(question, answer),
                    info = ShareTurnSessionInfo(title = "Tall turn", flavor = "codex"),
                    onDismiss = {},
                    onPrepared = { preparedCards += it },
                )
            }
        }

        waitForShareReady { "prepared=${preparedCards.size}" }
        val card = assertNotNull(preparedCards.single())

        // On-screen preview bitmap is capped safely for GPU texture upload.
        assertTrue(
            card.preview.height <= ShareCardBitmap.PREVIEW_MAX_EDGE_PX,
            "preview height ${card.preview.height} exceeds ${ShareCardBitmap.PREVIEW_MAX_EDGE_PX}",
        )
        assertTrue(
            card.preview.width <= ShareCardBitmap.PREVIEW_MAX_EDGE_PX,
            "preview width ${card.preview.width} exceeds ${ShareCardBitmap.PREVIEW_MAX_EDGE_PX}",
        )

        // Exported PNG keeps full crisp height (> 4096px).
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(card.imageFile.absolutePath, bounds)
        assertEquals(ShareCardBitmap.CARD_WIDTH_PX, bounds.outWidth)
        assertTrue(
            bounds.outHeight > ShareCardBitmap.PREVIEW_MAX_EDGE_PX,
            "exported PNG height ${bounds.outHeight} should preserve full >${ShareCardBitmap.PREVIEW_MAX_EDGE_PX}px resolution",
        )
    }
}
