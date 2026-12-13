package app.hapi.companion.feature.chat

import android.app.Application
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.width
import androidx.compose.material3.TextButton
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.dp
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.Test
import kotlin.test.assertEquals
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w900dp-h600dp", application = Application::class)
class BotLedgerPresentationTest {
    @get:Rule val compose = createComposeRule()

    @Test
    fun `side panel leaves chat clickable, phone still has its own modal window`() {
        val dock = mutableStateOf(true)
        var chatClicks = 0
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Row(Modifier.fillMaxSize()) {
                    Box(Modifier.weight(1f)) {
                        TextButton(onClick = { chatClicks++ }) { Text("Chat action") }
                    }
                    BotLedgerPresentation(dock.value, onDismiss = {}, modifier = Modifier.width(360.dp).fillMaxHeight()) {
                        Text("Ledger fixture", Modifier.testTag("ledger-fixture"))
                    }
                }
            }
        }
        compose.onNodeWithTag("bot-ledger-docked").assertExists()
        compose.onNodeWithTag("bot-ledger-window").assertDoesNotExist()
        compose.onNodeWithText("Chat action").performClick()
        compose.runOnIdle {
            assertEquals(1, chatClicks)
            dock.value = false
        }
        compose.onNodeWithTag("bot-ledger-docked").assertDoesNotExist()
        compose.onNodeWithTag("bot-ledger-window").assertExists()
        compose.onNodeWithTag("ledger-fixture").assertExists()
    }

    @Test
    fun `width breakpoint keeps space for the companion chat`() {
        assertEquals(0.dp, botLedgerDockWidth(639.dp, open = true))
        assertEquals(320.dp, botLedgerDockWidth(640.dp, open = true))
        assertEquals(440.dp, botLedgerDockWidth(960.dp, open = true))
        assertEquals(0.dp, botLedgerDockWidth(960.dp, open = false))
    }
}
