package app.hapi.companion.feature.sessions

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextReplacement
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.wire.GithubPrExternalRef
import app.hapi.protocol.wire.PrChipDisplayEntry
import app.hapi.protocol.wire.PrChipDisplayProfile
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlinx.coroutines.runBlocking
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class SessionPrChipAndDialogTest {
    @get:Rule val compose = createComposeRule()

    @Test
    fun `SessionPrChip renders glyph and status description and stale question mark`() {
        val now = 10_000_000L
        val ready = GithubPrExternalRef(
            repo = "org/app",
            number = 42,
            url = "https://github.com/org/app/pull/42",
            openState = "open",
            merge = "clean",
            checks = "pass",
            statusCheckedAt = now - 1_000L,
        )
        val stale = ready.copy(number = 43, statusCheckedAt = 1L)
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
                    Box {
                        SessionPrChip(
                            refs = listOf(ready),
                            profileOverrides = PrChipDisplayProfile(
                                forge = mapOf("merge.clean+checks.pass" to PrChipDisplayEntry(emoji = "✅", tone = "ok", label = "ready to merge")),
                            ),
                            nowMs = now,
                        )
                        SessionPrChip(refs = listOf(stale), nowMs = now)
                    }
                }
            }
        }
        compose.waitForIdle()
        compose.onNodeWithText("✅#42").assertIsDisplayed()
        compose.onNodeWithContentDescription("PR #42 (ready to merge)").assertIsDisplayed()
        compose.onNodeWithText("?#43").assertIsDisplayed()
    }

    @Test
    fun `LinkPrDialog validates input and submits parsed PR`() = runBlocking {
        val upserted = mutableListOf<GithubPrExternalRef>()
        var dismissed = 0
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) { Box(Modifier.fillMaxSize()) }
                LinkPrDialog(
                    currentPrimaryLabel = "org/old#9",
                    onUpsert = { upserted += it },
                    onRemovePrimary = {},
                    onDismiss = { dismissed++ },
                )
            }
        }
        compose.waitForIdle()
        compose.onNodeWithText("Currently linked: org/old#9").assertIsDisplayed()

        // Invalid input shows inline validation error.
        compose.onNodeWithTag("link-pr-field-input").performTextReplacement("not-a-pr")
        compose.onNodeWithTag("link-pr-submit").performClick()
        compose.waitForIdle()
        compose.onNodeWithTag("link-pr-error").assertIsDisplayed()
        assertEquals(0, upserted.size)

        // Valid input submits and closes.
        compose.onNodeWithTag("link-pr-field-input").performTextReplacement("org/new#77")
        compose.onNodeWithTag("link-pr-submit").performClick()
        compose.waitForIdle()
        assertEquals(1, upserted.size)
        assertEquals("org/new", upserted.single().repo)
        assertEquals(77, upserted.single().number)
        assertEquals("https://github.com/org/new/pull/77", upserted.single().url)
        assertEquals(1, dismissed)
    }

    @Test
    fun `LinkPrDialog unlink button triggers onRemovePrimary and dismisses`() = runBlocking {
        var unlinked = 0
        var dismissed = 0
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) { Box(Modifier.fillMaxSize()) }
                LinkPrDialog(
                    currentPrimaryLabel = "org/old#9",
                    onUpsert = {},
                    onRemovePrimary = { unlinked++ },
                    onDismiss = { dismissed++ },
                )
            }
        }
        compose.waitForIdle()
        compose.onNodeWithTag("link-pr-unlink").performClick()
        compose.waitForIdle()
        assertEquals(1, unlinked)
        assertEquals(1, dismissed)
    }
}
