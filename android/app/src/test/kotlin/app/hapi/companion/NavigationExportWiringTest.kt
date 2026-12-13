package app.hapi.companion

import android.app.Activity
import android.app.Application
import android.content.Context
import android.content.Intent
import androidx.activity.compose.LocalActivityResultRegistryOwner
import androidx.activity.result.ActivityResultRegistry
import androidx.activity.result.ActivityResultRegistryOwner
import androidx.activity.result.contract.ActivityResultContract
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import androidx.core.app.ActivityOptionsCompat
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.di.AppGraph
import app.hapi.companion.di.HubGraph
import app.hapi.companion.di.LocalAppGraph
import app.hapi.companion.feature.chat.ChatHost
import app.hapi.companion.feature.chat.ChatMedia
import app.hapi.companion.feature.chat.ChatViewModel
import app.hapi.companion.feature.chat.FakeMachineStore
import app.hapi.companion.feature.chat.FakeMessagesApi
import app.hapi.companion.feature.chat.FakeSessionStore
import app.hapi.companion.feature.chat.ScriptedTransport
import app.hapi.companion.feature.chat.detailSession
import app.hapi.companion.feature.chat.summary
import app.hapi.companion.feature.home.HomeScreen
import app.hapi.companion.feature.sessions.ApiSessionExportFetcher
import app.hapi.companion.feature.sessions.SessionExportFormatStore
import app.hapi.companion.feature.sessions.SessionExportSupport
import app.hapi.companion.feature.sessions.SessionListViewModel
import app.hapi.companion.testing.JvmClock
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.data.api.HapiApi
import app.hapi.data.auth.AuthEvents
import app.hapi.data.auth.InMemoryCredentialStore
import app.hapi.data.sse.SseEngine
import app.hapi.data.store.LastSeenStore
import app.hapi.data.store.MessageWindowStores
import app.hapi.data.store.StoreSyncTargets
import app.hapi.protocol.chat.SessionExportFormat
import java.io.File
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNotSame
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.After
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/** The list's long press and the chat's overflow both lead to the same export flow, as on the web. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = Application::class, qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class NavigationExportWiringTest {
    @get:Rule val compose = createComposeRule()

    private val context get() = ApplicationProvider.getApplicationContext<Context>()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    // ChatHost reads the pending share seed. No pairing, credential reads or hub startup are needed here.
    private val appGraph = lazy { AppGraph(context) }
    private val chatOpen = mutableStateOf(false)
    private val formatStore = InMemoryFormatStore()
    private val requests = CopyOnWriteArrayList<String>()
    private val saveIntents = CopyOnWriteArrayList<Intent>()
    private var exportClient: OkHttpClient? = null

    @After
    fun close() {
        scope.cancel()
        if (appGraph.isInitialized()) appGraph.value.scope.cancel()
        exportClient?.dispatcher?.executorService?.shutdownNow()
        exportClient?.connectionPool?.evictAll()
    }

    @Test
    fun `all three root destinations pass the active hub export support`() {
        // Both screen parameters default to null, so an omitted root argument still compiles.
        // Guard the three call sites separately from the hermetic Compose interaction tests below.
        val fixtures = File(checkNotNull(System.getProperty("hapi.fixtures.dir")))
        val source = fixtures.parentFile.parentFile.resolve("android/app/src/main/kotlin/app/hapi/companion")
        val nav = source.resolve("Navigation.kt").readText()
        val destinations = Regex("""(?ms)^([ \t]+)(HomeScreen|ChatHost)\(.*?^\1\)""").findAll(nav)
        val exportArgument = Regex("""\bsessionExport\s*=\s*(\w+)\s*\.\s*sessionExportSupport\s*,""")
        val sources = destinations.map { destination ->
            val name = destination.groupValues[2]
            val argument = assertNotNull(exportArgument.find(destination.value), "$name omits its hub's export support")
            name to argument.groupValues[1]
        }.toList()
        assertEquals(
            setOf("HomeScreen" to "hubGraph", "HomeScreen" to "wideHubGraph", "ChatHost" to "hubGraph"),
            sources.toSet(),
        )
        assertEquals(3, sources.size)
        assertTrue(
            Regex("""\bsessionExportFormatStore\s*=\s*sessionExportFormatStore\s*,""")
                .containsMatchIn(source.resolve("di/AppGraph.kt").readText()),
            "AppGraph must give HubGraph the format store",
        )
    }

    @Test
    fun `hubs own distinct export fetchers and share the app format preference`() {
        fun hub(url: String, store: SessionExportFormatStore?) = HubGraph(
            hubUrl = url, credentialStore = InMemoryCredentialStore(), authEvents = AuthEvents { _, _ -> },
            context = context, sessionExportFormatStore = store, nowMs = JvmClock.monotonicMs,
        )
        // No credentials: HubGraph's SSE token provider cannot open a live connection.
        val appStore = appGraph.value.sessionExportFormatStore
        hub(HUB_URL, appStore).use { first ->
            hub("https://other.example.test", appStore).use { other ->
                val firstSupport = assertNotNull(first.sessionExportSupport)
                val otherSupport = assertNotNull(other.sessionExportSupport)
                assertSame(appStore, firstSupport.formatStore)
                assertSame(appStore, otherSupport.formatStore)
                assertIs<ApiSessionExportFetcher>(firstSupport.fetcher)
                assertIs<ApiSessionExportFetcher>(otherSupport.fetcher)
                assertNotSame(firstSupport.fetcher, otherSupport.fetcher)
            }
        }
        hub(HUB_URL, null).use { assertNull(it.sessionExportSupport) }
    }

    @Test
    fun `both menus export the selected session and share the chosen format`() {
        mount(exportSupport())

        openListMenu(LIST_SESSION)
        openExport()
        compose.onNodeWithText(label(R.string.session_export_format_markdown)).performClick()
        save()
        assertDocumentLaunch(1, SessionExportFormat.MARKDOWN)
        compose.onNodeWithText(label(R.string.sessions_cancel)).performClick()

        compose.onNodeWithTag("session-row-$CHAT_SESSION").performClick()
        openChatMenu()
        openExport()
        // The second dialog should pick up Markdown without another format click.
        save()
        assertDocumentLaunch(2, SessionExportFormat.MARKDOWN)
        assertEquals(listOf(exportRequest(LIST_SESSION), exportRequest(CHAT_SESSION)), requests.toList())
    }

    @Test
    fun `export failure stays in the dialog and retry reaches Save without force`() {
        val attempts = AtomicInteger()
        mount(exportSupport { id ->
            if (attempts.getAndIncrement() == 0) 503 to """{"error":"Export temporarily unavailable"}"""
            else 200 to fullExport(id)
        })
        compose.onNodeWithTag("session-row-$CHAT_SESSION").performClick()
        openChatMenu()
        openExport()
        save()

        val error = "Export temporarily unavailable"
        compose.waitUntil(5_000) {
            compose.onAllNodesWithText(error, substring = true).fetchSemanticsNodes().isNotEmpty()
        }
        compose.onNodeWithText(error, substring = true).assertIsDisplayed()
        assertTrue(saveIntents.isEmpty(), "A failed fetch must not launch the document picker")
        save()
        assertDocumentLaunch(1, SessionExportFormat.JSON)
        compose.onNodeWithText(error, substring = true).assertDoesNotExist()
        assertEquals(List(2) { exportRequest(CHAT_SESSION) }, requests.toList())
    }

    @Test
    fun `without export support both menus omit the dead action`() {
        mount(null)
        openListMenu(LIST_SESSION)
        compose.onNodeWithText(label(R.string.sessions_action_export)).assertDoesNotExist()

        // Unmount Home with its menu open; the chat menu must still work, minus Export.
        compose.runOnIdle { chatOpen.value = true }
        openChatMenu()
        compose.onNodeWithText(label(R.string.sessions_action_export)).assertDoesNotExist()
        assertTrue(requests.isEmpty())
        assertTrue(saveIntents.isEmpty())
    }

    private fun mount(support: SessionExportSupport?) {
        val graph = appGraph.value
        val now = System.currentTimeMillis()
        val sessions = FakeSessionStore().apply {
            val chat = summary(now).copy(id = CHAT_SESSION, hasConversationContent = true, activeAt = now)
            summaries.value = listOf(chat, chat.copy(id = LIST_SESSION, updatedAt = now - 1))
            detailToLoad = detailSession().copy(id = CHAT_SESSION)
        }
        val machines = FakeMachineStore()
        val lastSeen = LastSeenStore(scope)
        val list = SessionListViewModel(sessions, machines, lastSeen, scope)
        val api = FakeMessagesApi()
        val windows = MessageWindowStores(api, scope)
        val chat = ChatViewModel(
            sessionId = CHAT_SESSION, api = api, sessionStore = sessions, machineStore = machines,
            lastSeenStore = lastSeen, messageWindows = windows, scope = scope,
            sseEngine = SseEngine(HUB_URL, ScriptedTransport(listOf("ok")), { "synthetic" }, scope, nowMs = JvmClock.monotonicMs),
            syncTargets = StoreSyncTargets(sessions, machines, scope, windows),
        )
        val registryOwner = object : ActivityResultRegistryOwner {
            override val activityResultRegistry = object : ActivityResultRegistry() {
                override fun <I, O> onLaunch(
                    requestCode: Int, contract: ActivityResultContract<I, O>, input: I, options: ActivityOptionsCompat?,
                ) {
                    saveIntents += contract.createIntent(context, input)
                    dispatchResult(requestCode, Activity.RESULT_CANCELED, null)
                }
            }
        }
        compose.setContent {
            CompositionLocalProvider(LocalAppGraph provides graph, LocalActivityResultRegistryOwner provides registryOwner) {
                HapiTheme(darkTheme = false, dynamicColor = false) {
                    Surface(Modifier.fillMaxSize()) {
                        if (chatOpen.value) {
                            ChatHost(
                                viewModel = chat, media = ChatMedia(null, { null }),
                                onBack = {}, onNavigateToSession = {}, dictation = null,
                                onOpenFiles = {}, onOpenFile = { _, _ -> }, onOpenSession = { _, _ -> },
                                onOpenScratchlist = null, onOpenTerminal = null, sessionExport = support,
                            )
                        } else {
                            HomeScreen(
                                viewModel = list, activeHubUrl = HUB_URL, pairedHubs = listOf(HUB_URL),
                                onSwitchHub = {}, onPairAnotherHub = {}, onSignOut = {},
                                onOpenSession = { id, _ -> if (id == CHAT_SESSION) chatOpen.value = true },
                                sessionExport = support,
                            )
                        }
                    }
                }
            }
        }
        compose.waitUntil(5_000) {
            compose.onAllNodesWithTag("session-row-$CHAT_SESSION").fetchSemanticsNodes(atLeastOneRootRequired = false).isNotEmpty()
        }
    }

    private fun label(id: Int) = context.getString(id)

    private fun openListMenu(id: String) {
        compose.onNodeWithTag("session-row-$id").performTouchInput { longClick() }
        compose.onNodeWithText(label(R.string.sessions_action_rename)).assertIsDisplayed()
    }

    private fun openChatMenu() {
        compose.onNodeWithContentDescription(label(R.string.chat_session_actions)).performClick()
        compose.onNodeWithText(label(R.string.sessions_action_rename)).assertIsDisplayed()
    }

    private fun openExport() {
        compose.onNodeWithText(label(R.string.sessions_action_export)).performClick()
        // The menu entry and dialog title are the same words, so check dialog-only copy.
        compose.onNodeWithText(label(R.string.session_export_description)).assertIsDisplayed()
    }

    private fun save() = compose.onNodeWithText(label(R.string.session_export_save)).assertIsEnabled().performClick()

    private fun assertDocumentLaunch(count: Int, format: SessionExportFormat) {
        compose.waitUntil(5_000) { saveIntents.size >= count }
        compose.waitForIdle()
        assertEquals(count, saveIntents.size)
        val intent = saveIntents.last()
        assertEquals(Intent.ACTION_CREATE_DOCUMENT, intent.action)
        assertEquals(format.mimeType, intent.type)
        assertTrue(assertNotNull(intent.getStringExtra(Intent.EXTRA_TITLE)).endsWith(".${format.extension}"))
    }

    /** Exercises the real API and wire decoder without sockets or a paired Hub. */
    private fun exportSupport(answer: (sessionId: String) -> Pair<Int, String> = { 200 to fullExport(it) }): SessionExportSupport {
        val client = OkHttpClient.Builder().addInterceptor { chain ->
            val request = chain.request()
            requests += "${request.method} ${request.url}"
            val (status, body) = answer(request.url.pathSegments[2])
            Response.Builder().request(request).protocol(Protocol.HTTP_1_1).code(status)
                .message("test export").body(body.toResponseBody()).build()
        }.build().also { exportClient = it }
        return SessionExportSupport(ApiSessionExportFetcher(HapiApi(HUB_URL, client)), formatStore)
    }

    private class InMemoryFormatStore : SessionExportFormatStore {
        private var format = SessionExportFormat.JSON
        override suspend fun read() = format
        override suspend fun write(format: SessionExportFormat) { this.format = format }
    }

    private fun fullExport(id: String): String {
        val now = System.currentTimeMillis()
        return """{
            "schemaVersion":2,"exportedAt":$now,
            "session":{"id":"$id","namespace":"test","seq":1,"createdAt":$now,"updatedAt":$now,
                "active":true,"metadataVersion":1,"agentStateVersion":1,"thinking":false,"thinkingAt":0},
            "messages":[],"scratchlist":[]
        }"""
    }

    private fun exportRequest(id: String) = "GET $HUB_URL/api/sessions/$id/export"

    private companion object {
        const val HUB_URL = "https://hub.example.test"
        const val CHAT_SESSION = "chat-session"
        const val LIST_SESSION = "list-session"
    }
}
