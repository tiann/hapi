package app.hapi.companion.feature.sessions

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextReplacement
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.data.store.BotListState
import app.hapi.protocol.wire.AgentAvailabilityEntry
import app.hapi.protocol.wire.AgentAvailabilityResponse
import app.hapi.protocol.wire.BotCounts
import app.hapi.protocol.wire.BotSummary
import app.hapi.protocol.wire.CreateBotRequest
import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.MachineMetadata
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
class BotsUiTest {
    @get:Rule val compose = createComposeRule()

    @Test
    fun `BotsSection opens home chat on tap and supports two-step failed archive`() {
        val opened = mutableListOf<String>()
        val archived = mutableListOf<String>()
        val activeBot = BotSummary(
            id = "b1",
            name = "Release Manager",
            machineId = "m1",
            homeDir = "~/.hapi/bots/release-manager",
            agent = "claude",
            homeChatSessionId = "s1",
            state = "active",
            machineOnline = true,
            counts = BotCounts(needsYou = 3, working = 1, workers = 1),
        )
        val failedBot = BotSummary(
            id = "b2",
            name = "Broken Bot",
            machineId = "m1",
            homeDir = "~/.hapi/bots/broken",
            agent = "claude",
            homeChatSessionId = null,
            state = "failed",
            lastError = "spawn failed",
            machineOnline = true,
        )

        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
                    BotsSection(
                        state = BotListState.Loaded(listOf(activeBot, failedBot)),
                        onOpenSession = { opened += it },
                        onArchiveBot = { archived += it },
                        onRetry = {},
                    )
                }
            }
        }
        compose.waitForIdle()
        compose.onNodeWithText("Release Manager").assertIsDisplayed()
        compose.onNodeWithText("3").assertIsDisplayed()
        // The failure reason the hub sent is on the row, and only on the row of a failed bot.
        compose.onNodeWithTag("bot-row-error-b2").assertIsDisplayed()
        compose.onNodeWithText("spawn failed").assertIsDisplayed()
        compose.onNodeWithTag("bot-row-error-b1").assertDoesNotExist()
        compose.onNodeWithTag("bot-row-b1").performClick()
        assertEquals(listOf("s1"), opened)

        // Two-step inline archive on failed bot without home chat.
        compose.onNodeWithTag("bot-row-archive-b2").performClick()
        compose.onNodeWithText("Confirm?").assertIsDisplayed()
        compose.onNodeWithTag("bot-row-archive-b2").performClick()
        compose.waitForIdle()
        assertEquals(listOf("b2"), archived)
    }

    @Test
    fun `CreateBotDialog validates name shows advanced preview and submits`() = runBlocking {
        val requests = mutableListOf<CreateBotRequest>()
        val machine = Machine(
            id = "m1",
            namespace = "default",
            seq = 1L,
            createdAt = 100L,
            updatedAt = 100L,
            active = true,
            activeAt = 100L,
            metadata = MachineMetadata(
                host = "workstation",
                platform = "darwin",
                happyCliVersion = "0.29.0",
                displayName = "Workstation",
            ),
            metadataVersion = 1L,
            runnerStateVersion = 1L,
        )
        val createdBot = BotSummary(
            id = "b9",
            name = "Ops",
            machineId = "m1",
            homeDir = "~/.hapi/bots/ops",
            agent = "claude",
            homeChatSessionId = "s9",
            state = "creating",
            machineOnline = true,
        )

        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) { Box(Modifier.fillMaxSize()) }
                CreateBotDialog(
                    machines = listOf(machine),
                    checkAgentAvailability = {
                        AgentAvailabilityResponse(listOf(AgentAvailabilityEntry(agent = "claude", available = true)))
                    },
                    onCreateBot = { req ->
                        requests += req
                        createdBot
                    },
                    onCreated = {},
                    onDismiss = {},
                )
            }
        }
        compose.waitForIdle()
        compose.onNodeWithTag("create-bot-submit").assertIsEnabled()

        // Empty name shows inline validation error.
        compose.onNodeWithTag("create-bot-submit").performClick()
        compose.waitForIdle()
        compose.onNodeWithTag("create-bot-error").assertIsDisplayed()
        assertEquals(0, requests.size)

        // Valid name + advanced preview + submit.
        compose.onNodeWithTag("create-bot-name-input").performTextReplacement("Ops Bot")
        compose.onNodeWithTag("create-bot-advanced").performClick()
        compose.waitForIdle()
        compose.onNodeWithText("Default: ~/.hapi/bots/ops-bot. A leading ~ is resolved on the machine.").assertIsDisplayed()
        compose.onNodeWithTag("create-bot-submit").performClick()
        compose.waitForIdle()
        assertEquals(1, requests.size)
        assertEquals("Ops Bot", requests.single().name)
        assertEquals("m1", requests.single().machineId)
        assertEquals("claude", requests.single().agent)
    }
}
