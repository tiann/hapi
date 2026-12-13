package app.hapi.companion.feature.chat.blocks

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import app.hapi.companion.feature.chat.ChatInteractions
import app.hapi.companion.feature.chat.LocalChatInteractions
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.chat.ChatAttachment
import app.hapi.protocol.chat.UserTextBlock
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.ByteArrayOutputStream
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * An image whose inline preview the message page left out (`hasPreview`, its
 * base64 too large to ride along) is fetched lazily by the bubble and shown as
 * the same thumbnail an inline preview gives — web `LazyImageAttachment` —
 * with the filename chip in place until it arrives, and for good when the hub
 * has none (404, an older hub, offline).
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class UserTextAttachmentPreviewTest {
    @get:Rule val compose = createComposeRule()

    private val fetched = mutableListOf<Pair<String, String>>()

    /** A real PNG, so the decode path (downsample included) is the one that runs. */
    private fun pngBytes(): ByteArray = ByteArrayOutputStream().also { out ->
        android.graphics.Bitmap.createBitmap(4, 4, android.graphics.Bitmap.Config.ARGB_8888)
            .compress(android.graphics.Bitmap.CompressFormat.PNG, 100, out)
    }.toByteArray()

    private fun shot(hasPreview: Boolean = true, previewUrl: String? = null) = ChatAttachment(
        id = "att-1",
        filename = "shot.png",
        mimeType = "image/png",
        size = 1024.0,
        path = "/uploads/shot.png",
        previewUrl = previewUrl,
        hasPreview = hasPreview,
    )

    private fun bubble(attachment: ChatAttachment) = UserTextBlock(
        id = "m-1",
        localId = "local-1",
        createdAt = 0,
        invokedAt = null,
        text = "see the screenshot",
        attachments = listOf(attachment),
        status = null,
        originalText = null,
        meta = null,
    )

    @Composable
    private fun Bubble(
        attachment: ChatAttachment,
        fetch: (suspend (String, String) -> ByteArray?)?,
    ) {
        CompositionLocalProvider(
            LocalChatInteractions provides ChatInteractions(
                flavor = "codex",
                permissionOverrides = emptyMap(),
                resolvePermission = { _, _ -> },
                retryFailedMessage = {},
                attachmentPreviewBytes = fetch,
            ),
        ) {
            HapiTheme(dynamicColor = false) {
                Surface(color = MaterialTheme.colorScheme.background, modifier = Modifier.fillMaxSize()) {
                    UserTextBlockView(bubble(attachment), modifier = Modifier.fillMaxSize())
                }
            }
        }
    }

    @Test
    fun `a stripped preview becomes the thumbnail once its bytes arrive`() {
        compose.setContent {
            Bubble(shot(hasPreview = true)) { messageId, attachmentId ->
                fetched += messageId to attachmentId
                pngBytes()
            }
        }
        compose.waitUntil(5_000) {
            compose.onAllNodesWithContentDescription("shot.png", useUnmergedTree = true)
                .fetchSemanticsNodes().isNotEmpty()
        }
        assertEquals(listOf("m-1" to "att-1"), fetched, "asked by the row's own message id")
        assertTrue(
            compose.onAllNodesWithText("shot.png", useUnmergedTree = true).fetchSemanticsNodes().isEmpty(),
            "the chip is gone once the picture is there",
        )
    }

    @Test
    fun `a preview the hub does not have keeps the filename chip`() {
        compose.setContent { Bubble(shot(hasPreview = true)) { _, _ -> null } }
        compose.waitUntil(5_000) {
            compose.onAllNodesWithContentDescription("shot.png", useUnmergedTree = true)
                .fetchSemanticsNodes().isEmpty() &&
                compose.onAllNodesWithText("shot.png", useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()
        }
        compose.onNodeWithText("shot.png", useUnmergedTree = true).assertExists()
    }

    @Test
    fun `a fetch that fails keeps the filename chip`() {
        compose.setContent { Bubble(shot(hasPreview = true)) { _, _ -> error("offline") } }
        compose.waitUntil(5_000) {
            compose.onAllNodesWithText("shot.png", useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()
        }
        compose.onNodeWithText("shot.png", useUnmergedTree = true).assertExists()
    }

    @Test
    fun `an attachment without a preview mark is never fetched`() {
        compose.setContent { Bubble(shot(hasPreview = false)) { _, _ -> pngBytes() } }
        compose.waitForIdle()
        compose.onNodeWithText("shot.png", useUnmergedTree = true).assertExists()
        assertTrue(fetched.isEmpty(), "no mark, no fetch")
    }

    @Test
    fun `a host without the preview seam shows the chip and asks nothing`() {
        compose.setContent { Bubble(shot(hasPreview = true), fetch = null) }
        compose.waitForIdle()
        compose.onNodeWithText("shot.png", useUnmergedTree = true).assertExists()
    }
}
