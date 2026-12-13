package app.hapi.companion.feature.chat

import androidx.compose.material3.Surface
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.hapi.companion.R
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.wire.ModelFallbackNote
import app.hapi.protocol.wire.ModelPlanStaleNote
import kotlin.test.Test
import kotlin.test.assertEquals
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The chat's notice of the hub's notes on the session's model (web
 * `ModelFallbackNotice`): one card per note with its title, its body and the
 * word that closes it — each card closing its own note.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class ModelNotesBannerTest {
    @get:Rule val compose = createComposeRule()

    private val stale = ModelPlanStaleNote(reasonCode = "gateway-changed", at = 2000)
    private val fallback = ModelFallbackNote(
        from = "made-up-gone", fromSourceId = null, to = "src_bbbbbbbb:made-up-big", toSourceId = "src_bbbbbbbb",
        at = 1000, reasonCode = "machine-offline",
    )

    private fun show(notes: ModelNotes, closedStale: MutableList<Unit>, closedFallback: MutableList<Unit>) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false, oled = false) {
                Surface {
                    ModelNotesBanner(
                        notes = notes,
                        onClosePlanStale = { closedStale += Unit },
                        onCloseFallback = { closedFallback += Unit },
                    )
                }
            }
        }
        compose.waitForIdle()
    }

    private val context: android.content.Context = androidx.test.core.app.ApplicationProvider.getApplicationContext()
    private fun string(id: Int): String = context.getString(id)
    private fun string(id: Int, vararg args: Any): String = context.getString(id, *args)

    @Test
    fun `each note is a card with its title, its body and the word that closes it`() {
        show(ModelNotes(planStale = stale, fallback = fallback, gateways = mapOf("src_bbbbbbbb" to "gw-away")), mutableListOf(), mutableListOf())
        compose.onNodeWithTag("chat-model-plan-stale-note").assertIsDisplayed()
        compose.onNodeWithTag("chat-model-fallback-note").assertIsDisplayed()
        compose.onNodeWithText(string(R.string.model_catalog_plan_stale_title)).assertIsDisplayed()
        compose.onNodeWithText(string(R.string.model_catalog_fallback_title)).assertIsDisplayed()
        compose.onNodeWithText(
            string(R.string.model_catalog_fallback_body, string(R.string.model_catalog_fallback_model_on_gateway, "made-up-big", "gw-away"), "made-up-gone", string(R.string.model_catalog_reason_machine_offline)),
        ).assertIsDisplayed()
        compose.onAllNodesWithText(string(R.string.model_catalog_notice_dismiss)).assertCountEquals(2)
    }

    @Test
    fun `a card's word closes that note only`() {
        val closedStale = mutableListOf<Unit>()
        val closedFallback = mutableListOf<Unit>()
        show(ModelNotes(planStale = stale, fallback = fallback), closedStale, closedFallback)
        compose.onAllNodesWithText(string(R.string.model_catalog_notice_dismiss))[0].performClick()
        compose.waitForIdle()
        assertEquals(1, closedStale.size)
        assertEquals(0, closedFallback.size)
        compose.onAllNodesWithText(string(R.string.model_catalog_notice_dismiss))[1].performClick()
        compose.waitForIdle()
        assertEquals(1, closedStale.size)
        assertEquals(1, closedFallback.size)
    }

    @Test
    fun `a note the hub does not keep, or that was closed, has no card`() {
        show(ModelNotes(fallback = fallback), mutableListOf(), mutableListOf())
        compose.onNodeWithTag("chat-model-plan-stale-note").assertDoesNotExist()
        compose.onNodeWithTag("chat-model-fallback-note").assertIsDisplayed()
        compose.onAllNodesWithText(string(R.string.model_catalog_notice_dismiss)).assertCountEquals(1)
    }
}
