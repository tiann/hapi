package app.hapi.companion.feature.chat

import android.os.Build
import android.os.SystemClock
import android.view.InputDevice
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.Window
import androidx.activity.ComponentActivity
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Button
import androidx.compose.material3.Text
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.test.platform.app.InstrumentationRegistry
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.wire.BotItem
import app.hapi.protocol.wire.BotItemEvent
import app.hapi.protocol.wire.BotSummary
import app.hapi.protocol.wire.BotWorker
import app.hapi.protocol.wire.CreateBotItemRequest
import app.hapi.protocol.wire.NeedsYouEntry
import app.hapi.protocol.wire.UpdateBotItemRequest
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test

class BotLedgerWindowTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val gateway = WindowLedgerGateway()
    private val viewModel = BotLedgerViewModel(gateway.bot.id, gateway, scope, initialBot = gateway.bot)
    private val showLedger = mutableStateOf(false)
    private var dismissals = 0
    private var hostTaps = 0

    @Before fun configureHost() {
        compose.runOnUiThread { compose.activity.enableEdgeToEdge() }
    }

    @After fun cleanup() { scope.cancel() }

    @Test fun backAndCloseReleaseTheDialogWithoutPausingOrArchiving() {
        mount()
        val byBack = openLedger()
        instrumentation.sendKeyDownUpSync(KeyEvent.KEYCODE_BACK)
        assertReleased(byBack, expectedDismissals = 1)

        val byClose = openLedger()
        tap("bot-ledger-close-button")
        assertReleased(byClose, expectedDismissals = 2)
    }

    @Test fun ledgerWindowCoversReportedBarAreasWhileTheSheetStaysInsideThem() {
        mount()
        val host = compose.runOnIdle { compose.activity.window.decorView.geometry() }
        val dialog = openLedger()
        val sheet = control(SHEET).fetchSemanticsNode()
        compose.runOnIdle {
            val frame = dialog.decorView.geometry()
            val content = sheet.screenBounds()
            // A fitted Dialog might report zero where the host still has a bar. Check both
            // windows rather than allowing that to skip the assertion. An ATD with no bar
            // or cutout on an edge has nothing to check there; the native lifecycle still runs.
            val safe = Insets.max(host.insets, frame.insets)
            if (safe.top > 0) {
                assertEquals("window extends behind the top bar/cutout", host.bounds.top, frame.bounds.top, 2f)
                assertEquals("content consumes one top inset", frame.bounds.top + safe.top, content.top, 2f)
            }
            if (safe.bottom > 0) {
                assertEquals("window extends behind the navigation bar", host.bounds.bottom, frame.bounds.bottom, 2f)
                assertEquals("content consumes one bottom inset", frame.bounds.bottom - safe.bottom, content.bottom, 2f)
            }
            if (safe.left > 0) {
                assertEquals("window extends behind the left bar/cutout", host.bounds.left, frame.bounds.left, 2f)
                assertEquals("content consumes one left inset", frame.bounds.left + safe.left, content.left, 2f)
            }
            if (safe.right > 0) {
                assertEquals("window extends behind the right bar/cutout", host.bounds.right, frame.bounds.right, 2f)
                assertEquals("content consumes one right inset", frame.bounds.right - safe.right, content.right, 2f)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                val insets = ViewCompat.getRootWindowInsets(dialog.decorView)
                val bars = WindowCompat.getInsetsController(dialog, dialog.decorView)
                if (insets != null && insets.getInsets(WindowInsetsCompat.Type.statusBars()) != Insets.NONE) {
                    assertTrue("light ledger requests dark status bar icons", bars.isAppearanceLightStatusBars)
                }
                if (insets != null && insets.getInsets(WindowInsetsCompat.Type.navigationBars()) != Insets.NONE) {
                    assertTrue("light ledger requests dark navigation bar icons", bars.isAppearanceLightNavigationBars)
                }
            }
        }
        tap("bot-ledger-close-button")
        assertReleased(dialog, expectedDismissals = 1)
    }

    private fun mount() {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Column(
                    modifier = Modifier.fillMaxSize(),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.Center,
                ) {
                    Button(onClick = { showLedger.value = true }, modifier = Modifier.testTag(OPEN)) {
                        Text("Open test ledger")
                    }
                    Button(onClick = { hostTaps++ }, modifier = Modifier.testTag(HOST_ACTION)) {
                        Text("Host action")
                    }
                }
                if (showLedger.value) {
                    BotLedgerSheet(
                        viewModel = viewModel,
                        ledgerTick = 0L,
                        onDismiss = {
                            dismissals++
                            showLedger.value = false
                        },
                        onOpenSession = { sessionId, _ -> error("Unexpected worker navigation: $sessionId") },
                        onBotGone = { error("Synthetic bot should not disappear") },
                    )
                }
            }
        }
        awaitWindow { compose.activity.window.decorView.hasWindowFocus() }
    }

    private fun openLedger(): Window {
        tap(OPEN)
        compose.waitUntil(timeoutMillis = 5_000) {
            compose.onAllNodesWithTag(SHEET, useUnmergedTree = true)
                .fetchSemanticsNodes(atLeastOneRootRequired = false).isNotEmpty()
        }
        val sheet = control(SHEET).assertIsDisplayed().fetchSemanticsNode()
        compose.onNode(isDialog(), useUnmergedTree = true).assertExists()
        val dialog = compose.runOnIdle {
            val root = sheet.root as View
            val provider = generateSequence(root.parent) { it.parent }
                .filterIsInstance<DialogWindowProvider>()
                .firstOrNull()
            checkNotNull(provider) { "Ledger semantics must be hosted in an Android Dialog window" }.window
        }
        assertNotSame(compose.activity.window, dialog)
        awaitWindow { dialog.decorView.hasWindowFocus() }
        control("bot-ledger-close-button").assertIsDisplayed()
        return dialog
    }

    private fun assertReleased(dialog: Window, expectedDismissals: Int) {
        awaitWindow { !dialog.decorView.isAttachedToWindow && compose.activity.window.decorView.hasWindowFocus() }
        control(SHEET).assertDoesNotExist()
        compose.onNode(isDialog(), useUnmergedTree = true).assertDoesNotExist()
        tap(HOST_ACTION)
        compose.runOnIdle {
            assertEquals("one dismissal callback per exit", expectedDismissals, dismissals)
            assertEquals("host receives real input again", expectedDismissals, hostTaps)
            assertEquals("dismissal must not pause or resume the bot", 0, gateway.pauseCalls)
            assertEquals("dismissal must not archive the bot", 0, gateway.archiveCalls)
        }
    }

    private fun awaitWindow(condition: () -> Boolean) {
        compose.waitUntil(timeoutMillis = 5_000) { compose.runOnUiThread(condition) }
    }

    private fun control(tag: String) = compose.onNodeWithTag(tag, useUnmergedTree = true)

    // Locate by semantics, but inject through Android so a stale/misplaced modal can block
    // the touch. A semantics performClick would call onClick even behind another window.
    private fun tap(tag: String) {
        val node = control(tag).assertIsDisplayed().fetchSemanticsNode()
        val point = compose.runOnIdle { node.screenBounds().center }
        val downTime = SystemClock.uptimeMillis()
        for (action in listOf(MotionEvent.ACTION_DOWN, MotionEvent.ACTION_UP)) {
            val event = MotionEvent.obtain(downTime, SystemClock.uptimeMillis(), action, point.x, point.y, 0)
            try {
                event.source = InputDevice.SOURCE_TOUCHSCREEN
                instrumentation.sendPointerSync(event)
            } finally {
                event.recycle()
            }
        }
    }

    private fun SemanticsNode.screenBounds(): Rect {
        val coordinates = layoutInfo.coordinates
        val origin = coordinates.localToScreen(Offset.Zero)
        check(origin != Offset.Unspecified) { "Expected an attached Compose node" }
        return Rect(origin.x, origin.y, origin.x + coordinates.size.width, origin.y + coordinates.size.height)
    }

    private data class WindowGeometry(val bounds: Rect, val insets: Insets)

    private fun View.geometry(): WindowGeometry {
        val location = IntArray(2)
        getLocationOnScreen(location)
        val (left, top) = location
        val types = WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
        return WindowGeometry(
            bounds = Rect(left.toFloat(), top.toFloat(), (left + width).toFloat(), (top + height).toFloat()),
            insets = ViewCompat.getRootWindowInsets(this)?.getInsets(types) ?: Insets.NONE,
        )
    }

    private companion object {
        const val SHEET = "bot-ledger-sheet"
        const val OPEN = "test-open-ledger"
        const val HOST_ACTION = "test-host-action"
    }
}

private class WindowLedgerGateway : BotLedgerGateway {
    val bot = BotSummary(
        id = "test-bot",
        name = "Fixture ledger bot",
        machineId = "test-machine",
        homeDir = "~/fixture-ledger",
        agent = "claude",
        homeChatSessionId = "test-chat",
        state = "active",
        machineOnline = true,
    )
    var pauseCalls = 0
        private set
    var archiveCalls = 0
        private set

    override suspend fun getBot(botId: String): BotSummary = bot
    override suspend fun listItems(botId: String): List<BotItem> = emptyList()
    override suspend fun listWorkers(botId: String): List<BotWorker> = emptyList()
    override suspend fun getNeedsYou(botId: String): List<NeedsYouEntry> = emptyList()
    override suspend fun listItemEvents(botId: String, itemId: String): List<BotItemEvent> = emptyList()

    override suspend fun updatePaused(botId: String, paused: Boolean): BotSummary {
        pauseCalls++
        return bot.copy(state = if (paused) "paused" else "active")
    }

    override suspend fun archiveBot(botId: String) { archiveCalls++ }
    override suspend fun createItem(botId: String, request: CreateBotItemRequest): Unit = error("Unexpected create")
    override suspend fun updateItem(botId: String, itemId: String, request: UpdateBotItemRequest): Unit = error("Unexpected update")
    override suspend fun commentItem(botId: String, itemId: String, text: String): Unit = error("Unexpected comment")
}
