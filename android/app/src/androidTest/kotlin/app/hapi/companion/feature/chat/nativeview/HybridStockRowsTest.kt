package app.hapi.companion.feature.chat.nativeview

import android.content.ClipboardManager
import android.content.Context
import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCompositionContext
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import app.hapi.companion.R
import app.hapi.companion.feature.chat.TranscriptMessageContent
import app.hapi.companion.feature.chat.contentKind
import app.hapi.companion.feature.chat.stableId
import app.hapi.companion.feature.chat.buildResponseFooters
import app.hapi.companion.feature.chat.messageLayout
import app.hapi.companion.feature.chat.nativeTranscriptBody
import app.hapi.companion.feature.chat.transcriptKey
import app.hapi.companion.feature.chat.transcriptRichPlan
import app.hapi.companion.ui.components.IMAGE_VIEWER_METADATA_TAG
import app.hapi.companion.ui.markdown.LocalMarkdownRenderCache
import app.hapi.companion.ui.markdown.MarkdownRenderCache
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.chat.UserTextBlock
import app.hapi.protocol.chat.VisibleChatBlock
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.junit.runners.Parameterized

/** Both hosts use the production row renderer for tool cards, attachments, and message actions. */
@RunWith(Parameterized::class)
class HybridStockRowsTest(private val native: Boolean) {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()
    private val fixture = HybridTranscriptRowsFixture()
    private val events = mutableListOf<HybridFixtureAction>()
    private val blocks = fixture.blocks + (0 until 12).map { index ->
        UserTextBlock("extra-$index", null, 500L + index, 500L + index, "History filler $index", null, null, null, null)
    }
    private val positions = blocks.mapIndexed { index, block -> block.transcriptKey to index }.toMap()
    private val groups = messageLayout(blocks)
    private val footers = buildResponseFooters(blocks, emptyMap())
    private lateinit var platform: NativeTranscript
    private lateinit var lazy: LazyListState

    private fun open() {
        val cache = MarkdownRenderCache()
        val plan = runBlocking { cache.transcriptRichPlan(fixture.rich.text) }
        val rich = checkNotNull(nativeTranscriptBody(fixture.rich, plan, revision = 0, footer = footers[fixture.rich.id]))
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                androidx.compose.runtime.CompositionLocalProvider(LocalMarkdownRenderCache provides cache) {
                    HybridFixtureActions({ events += it }) {
                        val viewport = Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing)
                        if (native) {
                            val parent = rememberCompositionContext()
                            val slots = rememberNativeComposeSlotHost(parent)
                            val items = remember {
                                blocks.mapIndexed { index, block ->
                                    if (block.stableId == fixture.rich.id && footers[block.stableId] == null) {
                                        NativeTranscriptItem.Text(rich)
                                    } else {
                                        NativeComposeSlotItem(block.transcriptKey, 0, block.contentKind, block) { modifier ->
                                            StockContent(block, index, modifier)
                                        }
                                    }
                                }
                            }
                            AndroidView(
                                factory = { context -> NativeTranscript(context, slots, onLink = {
                                    events += HybridFixtureAction.OpenLink(it)
                                }).also { platform = it } },
                                update = { it.submitItems(items) },
                                modifier = viewport,
                            )
                        } else {
                            lazy = rememberLazyListState()
                            LazyColumn(state = lazy, modifier = viewport) {
                                items(blocks, key = { it.transcriptKey }) { block ->
                                    StockContent(block, positions.getValue(block.transcriptKey), Modifier)
                                }
                            }
                        }
                    }
                }
            }
        }
        compose.waitForIdle()
    }

    @Composable
    private fun StockContent(block: VisibleChatBlock, index: Int, modifier: Modifier) {
        Box(modifier.fillMaxWidth().padding(horizontal = 12.dp).testTag(tagFor(block))) {
            TranscriptMessageContent(
                block = block,
                toolOnly = groups.toolOnly[index],
                basePath = HybridTranscriptRowsFixture.BASE_PATH,
                footer = footers[block.stableId],
            )
        }
    }

    private fun tagFor(block: VisibleChatBlock) = "stock-row-${block.transcriptKey}"

    private fun goTo(block: VisibleChatBlock) {
        compose.runOnIdle {
            if (native) assertTrue(platform.scrollToRow(block.transcriptKey))
            else lazy.requestScrollToItem(positions.getValue(block.transcriptKey))
        }
        compose.waitForIdle()
    }

    private fun descendantOf(row: VisibleChatBlock, tag: String) = compose.onNode(
        hasTestTag(tag) and hasAnyAncestor(hasTestTag(tagFor(row))), useUnmergedTree = true,
    )

    @Test fun toolGroupExpansionDetailsAndInlineDiffSurviveHostChoice() {
        open()
        val group = fixture.toolGroup
        goTo(group)
        val tool = group.tools.first()
        val toolTag = "tool-group-row-press-${tool.id}"
        compose.onNodeWithTag(toolTag, useUnmergedTree = true).assertDoesNotExist()
        val header = compose.onNodeWithTag("tool-group-header-${group.id}", useUnmergedTree = true)
        val headerTop = header.fetchSemanticsNode().boundsInRoot.top
        header.performClick()
        header.assertIsDisplayed()
        assertEquals("Expansion must keep the tool header's reading position", headerTop,
            header.fetchSemanticsNode().boundsInRoot.top, 1f)
        compose.onNodeWithTag(toolTag, useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithTag(toolTag, useUnmergedTree = true).performClick()
        compose.runOnIdle { assertEquals(HybridFixtureAction.OpenTool(tool.id), events.last()) }
        goTo(fixture.rich)
        if (native) {
            compose.runOnIdle {
                val holder = checkNotNull(platform.findViewHolderForAdapterPosition(positions.getValue(fixture.rich.transcriptKey)))
                val body = holder.itemView as NativeTranscriptText
                assertTrue(body.text.toString().contains("Fixture result"))
            }
        } else {
            compose.onNodeWithText("Fixture result", substring = true, useUnmergedTree = true).assertIsDisplayed()
        }

        // Another holder may be used after scrolling well past the group.
        goTo(blocks.last())
        goTo(group)
        compose.onNodeWithTag(toolTag, useUnmergedTree = true).assertIsDisplayed()

        val patch = fixture.standaloneTool
        goTo(patch)
        descendantOf(patch, "tool-inline-diff").assertExists()
        val description = compose.activity.getString(R.string.chat_block_header_opens_details)
        compose.onNode(
            SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, description) and
                hasAnyAncestor(hasTestTag(tagFor(patch))), useUnmergedTree = true,
        ).performClick()
        compose.runOnIdle { assertEquals(HybridFixtureAction.OpenTool(patch.id), events.last()) }
    }

    @Test fun attachmentViewerAndFailedSendActionsSurviveHostChoice() {
        open()
        val attached = fixture.failedWithAttachment
        goTo(attached)
        compose.onNodeWithText(HybridTranscriptRowsFixture.FILE_NAME, useUnmergedTree = true).assertIsDisplayed()
        val thumb = compose.onNodeWithContentDescription(HybridTranscriptRowsFixture.IMAGE_NAME, useUnmergedTree = true)
        try {
            compose.waitUntil(8_000) {
                compose.onAllNodes(androidx.compose.ui.test.hasContentDescription(HybridTranscriptRowsFixture.IMAGE_NAME),
                    useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()
            }
        } catch (timeout: androidx.compose.ui.test.ComposeTimeoutException) {
            val row = compose.onAllNodes(hasTestTag(tagFor(attached)), useUnmergedTree = true).fetchSemanticsNodes()
            val fallback = compose.onAllNodes(androidx.compose.ui.test.hasText(HybridTranscriptRowsFixture.IMAGE_NAME),
                useUnmergedTree = true).fetchSemanticsNodes()
            throw AssertionError("Thumbnail missing: attached row count=${row.size}, filename fallback count=${fallback.size}", timeout)
        }
        thumb.assertIsDisplayed().performClick()
        compose.onNodeWithTag(IMAGE_VIEWER_METADATA_TAG, useUnmergedTree = true).assertExists()
        compose.onNodeWithContentDescription(compose.activity.getString(R.string.files_image_viewer_close)).performClick()
        descendantOf(attached, "pending-row-edit").assertIsNotEnabled()
        descendantOf(attached, "send-retry").performClick()
        compose.runOnIdle { assertEquals(HybridFixtureAction.Retry(attached.localId!!), events.last()) }

        val text = fixture.failedTextOnly
        goTo(text)
        descendantOf(text, "pending-row-edit").performClick()
        compose.runOnIdle { assertEquals(HybridFixtureAction.Edit(text.localId!!), events.last()) }
        descendantOf(text, "pending-row-cancel").performClick()
        compose.runOnIdle { assertEquals(HybridFixtureAction.Dismiss(text.localId!!), events.last()) }
        descendantOf(text, "chat-message-copy").performClick()
        compose.runOnIdle {
            val clipboard = compose.activity.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            assertEquals(text.text, clipboard.primaryClip?.getItemAt(0)?.text.toString())
        }
    }

    companion object {
        @JvmStatic @Parameterized.Parameters(name = "native={0}")
        fun parameters() = listOf(arrayOf(false), arrayOf(true))
    }
}
