package app.hapi.companion.feature.settings

import androidx.compose.foundation.layout.Column
import app.hapi.companion.ui.components.Text
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.assertEquals
import kotlin.test.assertNull
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * A machine's line under its name in the model catalog (web
 * `agentStatusLine`, `ModelCatalogMachines.tsx:21–24`): the flavor's own name,
 * then what the machine does with that agent in this app's words, then the
 * hub's note exactly as it sent it. The statuses are the web's
 * `modelCatalog.machine.agentStatus.*` set; one this build does not know
 * stays the hub's raw string rather than being guessed at.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35])
class ModelCatalogMachineStatusWordsTest {
    @get:Rule val compose = createComposeRule()

    /** Every case of a test in one composition: one `setContent` per test. */
    private fun show(vararg cases: Triple<String, String, String?>) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Column {
                    cases.forEach { (agent, status, note) ->
                        Text(
                            text = agentStatusLine(agent, status, note),
                            modifier = Modifier.testTag("line-$agent-$status"),
                        )
                    }
                }
            }
        }
    }

    @Test
    fun `the statuses the web names are translated and the note is the hub's`() {
        show(
            Triple("claude", "managed", "key on box"),
            Triple("dsh", "routes", "  "),
            Triple("dsh", "legacy", null),
            Triple("claude", "unconfigured", null),
            Triple("claude", "unsupported", null),
            Triple("claude", "old-runner", null),
            Triple("dsh", "not-collected", null),
        )
        compose.onNodeWithTag("line-claude-managed").assertTextEquals("Claude Code · Ready — key on box")
        // A blank note says nothing: neither the dash nor the space.
        compose.onNodeWithTag("line-dsh-routes").assertTextEquals("DSH · Ready, with its own routes")
        compose.onNodeWithTag("line-dsh-legacy").assertTextEquals("DSH · Keeps its own setup")
        compose.onNodeWithTag("line-claude-unconfigured").assertTextEquals("Claude Code · Not set up on this machine")
        compose.onNodeWithTag("line-claude-unsupported").assertTextEquals("Claude Code · Not available on this machine")
        compose.onNodeWithTag("line-claude-old-runner").assertTextEquals("Claude Code · hapi needs an update")
        compose.onNodeWithTag("line-dsh-not-collected").assertTextEquals("DSH · Not read yet")
    }

    @Test
    fun `a status this build has no words for stays as the hub sent it`() {
        assertEquals("managed", modelCatalogAgentStatusId("managed"))
        assertNull(modelCatalogAgentStatusId("half-configured"))
        show(Triple("claude", "half-configured", null))
        compose.onNodeWithTag("line-claude-half-configured").assertTextEquals("Claude Code · half-configured")
    }

    @Test
    @Config(sdk = [35], qualifiers = "zh-rCN-w412dp-h915dp-xxhdpi")
    fun `the words follow the app's language`() {
        show(
            Triple("claude", "managed", "钥匙在本机"),
            Triple("dsh", "routes", null),
        )
        compose.onNodeWithTag("line-claude-managed").assertTextEquals("Claude Code · 就绪 — 钥匙在本机")
        compose.onNodeWithTag("line-dsh-routes").assertTextEquals("DSH · 就绪 · 带着自己的路由")
    }
}