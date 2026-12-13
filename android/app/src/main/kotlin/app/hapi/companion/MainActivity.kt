package app.hapi.companion

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.view.WindowManager
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.appcompat.app.AppCompatDelegate
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.core.os.LocaleListCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import androidx.compose.material3.MaterialTheme
import androidx.compose.ui.graphics.toArgb
import app.hapi.companion.di.AppGraph
import app.hapi.companion.di.LocalAppGraph
import app.hapi.companion.fcm.BadgeNotificationStatus
import app.hapi.companion.fcm.NotificationChannels
import app.hapi.companion.fcm.PushNotifications
import app.hapi.companion.feature.chat.ChatSurfaces
import app.hapi.companion.feature.chat.LocalChatSettings
import app.hapi.companion.feature.chat.LocalChatSurfaceColors
import app.hapi.companion.feature.settings.AppLanguage
import app.hapi.companion.feature.settings.BadgeNotificationAccess
import app.hapi.companion.feature.settings.ChatSettings
import app.hapi.companion.feature.settings.DisplaySettings
import app.hapi.companion.feature.settings.LocalBadgeNotificationAccess
import app.hapi.companion.feature.settings.ThemeMode
import app.hapi.companion.feature.settings.ThemeSettings
import app.hapi.companion.feature.settings.ThemeStartup
import app.hapi.companion.feature.settings.ThemeStartupSnapshot
import app.hapi.companion.feature.share.parseSharedIntent
import app.hapi.companion.push.PushBinding
import app.hapi.companion.ui.components.HapiAppRoot
import app.hapi.companion.ui.markdown.CodeWrapState
import app.hapi.companion.ui.markdown.LocalCodeWrap
import app.hapi.companion.ui.theme.HapiFontScale
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.pairing.BindLink
import java.io.IOException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch

/** The scrims `enableEdgeToEdge()` draws behind the bar icons by default (Android 8–9 only). */
private val LightScrim: Int = android.graphics.Color.argb(0xE6, 0xFF, 0xFF, 0xFF)
private val DarkScrim: Int = android.graphics.Color.argb(0x80, 0x1B, 0x1B, 0x1B)

/**
 * Single-activity entry point (`launchMode="singleTask"`). Hosts the
 * Navigation Compose graph under the persisted theme choice
 * ([AppGraph.themePrefs], B-M4e) and feeds three intent routes — cold start and
 * [onNewIntent] — into [AppGraph] flows the navigation layer consumes:
 *
 *  - `hapicompanion://bind?hub=…&code=…` pairing deep links (parsing stays in
 *    [BindLink]) → [AppGraph.pendingBindLink];
 *  - the **internal** notification-tap route ([PushNotifications.ACTION_OPEN_SESSION]
 *    + session-id extra, B-M4a — explicit intent, deliberately no public URI)
 *    → [AppGraph.pendingOpenSessionId];
 *  - system shares (ACTION_SEND / ACTION_SEND_MULTIPLE) parsed by
 *    [parseSharedIntent] → [AppGraph.receiveShare] → the share inbox.
 *
 * P6c: the first frame already wears the persisted choice, both in the window
 * behind it ([ThemeStartup], a synchronous mirror of the DataStore) and in the
 * composition's initial state, and the Display font scale is applied once for
 * every screen ([HapiFontScale]).
 */
// AppCompatActivity (not ComponentActivity) since B-M5a: the appcompat base
// class is what applies AppCompatDelegate.setApplicationLocales on API < 33
// (per-app language switching); on API 33+ the framework handles it.
class MainActivity : AppCompatActivity() {

    private val appGraph: AppGraph get() = (application as HapiApp).appGraph

    private val badgeNotificationStatus = MutableStateFlow(BadgeNotificationStatus.UNAVAILABLE)
    private var notificationPermissionInFlight = false
    private var autoNotificationPermissionHandled = false
    private var pre33LocaleChangedHere = false

    private val notificationPermissionRequest =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) {
            notificationPermissionInFlight = false
            // An OS denial never changes the user's local app-badge preference.
            refreshBadgeEnvironment()
        }

    /**
     * P6c: the synchronous mirror of the appearance choice ([ThemeStartup]),
     * read before the first composition and refreshed whenever the resolved
     * theme changes.
     */
    private lateinit var appearanceSnapshot: ThemeStartupSnapshot

    /**
     * The appearance the composition starts from: the mirror's, or the
     * follow-the-system default while nothing has been persisted yet.
     */
    private var firstFrameTheme: ThemeSettings = ThemeSettings()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        notificationPermissionInFlight = savedInstanceState?.getBoolean(NOTIFICATION_PERMISSION_IN_FLIGHT) == true
        autoNotificationPermissionHandled = savedInstanceState?.getBoolean(NOTIFICATION_PERMISSION_AUTO_HANDLED) == true
        enableEdgeToEdge()
        // P6c: paint the window the first frame is drawn on from the persisted
        // theme — the DataStore read that used to decide it is asynchronous, so
        // a pinned light / OLED / preset / Material-You choice flashed the
        // system's colors first. Nothing stored yet = the system's own colors.
        appearanceSnapshot = ThemeStartupSnapshot(this)
        firstFrameTheme = ThemeStartup.paintFirstFrame(this, appearanceSnapshot, ThemeStartup.systemDark(this))
        if (Build.VERSION.SDK_INT >= 30) {
            // Compose's imePadding is the single keyboard-inset owner. With the
            // default adjust mode, the AppCompat subdecor ALSO resizes the
            // window for the IME (device-observed: a keyboard-sized gap above
            // the keyboard). ADJUST_NOTHING kills the legacy resize; IME
            // insets are always delivered on 30+ regardless of soft-input
            // mode. On 26–29 the ime() backport requires adjustResize, so
            // those keep the default (and tolerate the legacy behavior).
            @Suppress("DEPRECATION")
            window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_NOTHING)
        }
        if (savedInstanceState == null) {
            // Only a fresh launch consumes the launching intent — after a
            // config change / process restore the same (already-consumed)
            // intent is redelivered and must not resurrect the confirm card
            // (or re-trigger a notification navigation).
            handleBindIntent(intent)
            handleOpenSessionIntent(intent)
            handleShareIntent(intent)
        }
        setContent {
            // P6c: the first frame already wears the persisted choice — the
            // synchronous mirror seeds the state, so the DataStore read only
            // confirms it (a fresh install starts on the system's colors).
            val theme by appGraph.themePrefs.settings.collectAsState(initial = firstFrameTheme)
            val codeWrap by appGraph.codeWrapPrefs.wrap.collectAsState(initial = false)
            val scope = rememberCoroutineScope()
            // P2 Display font scale, app-wide since P6c: the factor rides the
            // composition's font scale (HapiFontScale below), so settings,
            // lists, home and forms follow it exactly as the chat does; the
            // reading tokens stay at their base sizes so nothing is scaled
            // twice.
            val display by appGraph.displayPrefs.settings.collectAsState(initial = DisplaySettings())
            val badgeStatus by badgeNotificationStatus.collectAsState()
            // P2 Chat settings: composer Enter behavior + collapse defaults +
            // surface-color presets (default frame = pre-settings behavior).
            val chatSettings by appGraph.chatPrefs.settings.collectAsState(initial = ChatSettings())
            val darkTheme = when (theme.mode) {
                ThemeMode.SYSTEM -> isSystemInDarkTheme()
                ThemeMode.LIGHT -> false
                ThemeMode.DARK, ThemeMode.OLED -> true
            }
            // The system bars' icons follow the app's theme — as the web's
            // `theme-color` does — not the system's dark mode: the two differ
            // whenever the theme is pinned in Settings. Re-applied whenever the
            // choice changes; the scrims are the library's own defaults.
            LaunchedEffect(darkTheme) {
                enableEdgeToEdge(
                    statusBarStyle = SystemBarStyle.auto(LightScrim, DarkScrim) { darkTheme },
                    navigationBarStyle = SystemBarStyle.auto(LightScrim, DarkScrim) { darkTheme },
                )
            }
            // P6c: the one place the Display font scale is applied — the
            // composition's font scale (never the dp density), so every screen
            // and the theme's own text measurer see the same number.
            HapiFontScale(display.fontScale.factor) {
                HapiTheme(
                    darkTheme = darkTheme,
                    dynamicColor = theme.dynamicColor,
                    oled = theme.mode == ThemeMode.OLED,
                    preset = theme.preset,
                ) {
                    // P6c: keep the cold-start mirror current — this resolved
                    // canvas (custom color overrides included) is what the next
                    // launch paints before its first frame, and what the window
                    // behind this one shows from now on.
                    val windowBackground = MaterialTheme.colorScheme.background
                    LaunchedEffect(theme, windowBackground) {
                        val argb = windowBackground.toArgb()
                        appearanceSnapshot.write(theme, argb)
                        ThemeStartup.paintWindow(this@MainActivity, argb)
                    }
                    // Resolved inside the theme: both surfaces mix their preset
                    // accents onto the live themed neutral (surfaceContainerLow),
                    // re-mixed when the theme or a preference flips.
                    val surfaceBase = MaterialTheme.colorScheme.surfaceContainerLow
                    val chatSurfaceColors = remember(chatSettings, darkTheme, surfaceBase) {
                        ChatSurfaces.resolveAll(chatSettings, surfaceBase, darkTheme)
                    }
                    CompositionLocalProvider(
                        LocalAppGraph provides appGraph,
                        LocalBadgeNotificationAccess provides BadgeNotificationAccess(badgeStatus, ::requestNotificationPermission),
                        // The DataStore flow re-emits after every write, so all
                        // code blocks recompose together (web same-tab broadcast).
                        LocalCodeWrap provides CodeWrapState(codeWrap) { enabled ->
                            scope.launch { appGraph.codeWrapPrefs.setWrap(enabled) }
                        },
                        LocalChatSettings provides chatSettings,
                        LocalChatSurfaceColors provides chatSurfaceColors,
                    ) {
                        // Pages pad themselves past the status and navigation bars
                        // (edge-to-edge); the display cutout is kept clear for all
                        // of them at once here.
                        HapiAppRoot { HapiNavigation() }
                    }
                }
            }
        }
        observeAppLanguage()
        maybeRequestNotificationPermission()
    }

    override fun onResume() {
        super.onResume()
        refreshBadgeEnvironment()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        outState.putBoolean(NOTIFICATION_PERMISSION_IN_FLIGHT, notificationPermissionInFlight)
        outState.putBoolean(NOTIFICATION_PERMISSION_AUTO_HANDLED, autoNotificationPermissionHandled)
        super.onSaveInstanceState(outState)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleBindIntent(intent)
        handleOpenSessionIntent(intent)
        handleShareIntent(intent)
    }

    private fun handleShareIntent(intent: Intent?) {
        val input = intent?.let(::parseSharedIntent) ?: return
        appGraph.receiveShare(input)
        // The inbox owns the handoff now. Do not replay external extras if
        // Android later recreates this activity from its current Intent.
        setIntent(Intent(intent).apply {
            removeExtra(Intent.EXTRA_STREAM)
            removeExtra(Intent.EXTRA_TEXT)
            removeExtra(Intent.EXTRA_HTML_TEXT)
            clipData = null
        })
    }

    private fun handleBindIntent(intent: Intent?) {
        if (intent?.action != Intent.ACTION_VIEW) return
        val data = intent.data ?: return
        val link = BindLink.parse(data.toString())
        if (link != null) {
            appGraph.pendingBindLink.value = link
        } else if (BindLink.SCHEME.equals(data.scheme, ignoreCase = true)) {
            // Ours but malformed (truncated QR, mangled copy/paste).
            appGraph.pairingNotice.value = getString(R.string.pairing_invalid_link)
        }
    }

    /** Notification tap: stash the target session (and hub) and kick off tap-time tail prefetch immediately. */
    private fun handleOpenSessionIntent(intent: Intent?) {
        if (intent?.action != PushNotifications.ACTION_OPEN_SESSION) return
        val sessionId = intent.getStringExtra(PushNotifications.EXTRA_SESSION_ID) ?: return
        val hubUrl = intent.getStringExtra(PushNotifications.EXTRA_HUB_URL)?.takeIf { it.isNotBlank() }
        appGraph.pendingOpenSessionHubUrl.value = hubUrl
        appGraph.pendingOpenSessionId.value = sessionId
        appGraph.prefetchSessionTail(sessionId, hubUrl)
    }

    private fun refreshBadgeEnvironment(language: AppLanguage = appGraph.appLanguage.value) {
        badgeNotificationStatus.value = NotificationChannels.appBadgeStatus(this, language)
        appGraph.refreshBadgeEnvironment()
    }

    private fun observeAppLanguage() {
        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.RESUMED) {
                launch { appGraph.appLanguage.collect(::refreshBadgeEnvironment) }
                launch {
                    appGraph.languagePrefs.pendingApplication.collect { pending ->
                        if (pending == null) return@collect
                        val target = LocaleListCompat.forLanguageTags(pending.language.localeTags)
                        // A locale change can recreate this activity before acknowledgment. The
                        // next activity sees the same generation, and skips applying it again.
                        if (AppCompatDelegate.getApplicationLocales() != target) {
                            if (Build.VERSION.SDK_INT < 33) pre33LocaleChangedHere = true
                            AppCompatDelegate.setApplicationLocales(target)
                        }
                        // On pre-33 AppCompat persists requested locales on the next base-context attach.
                        // Keep the marker if this was the activity which made that in-memory request.
                        if (!pre33LocaleChangedHere && AppCompatDelegate.getApplicationLocales() == target) {
                            try {
                                appGraph.languagePrefs.acknowledgeApplication(pending)
                            } catch (_: IOException) {
                                // Keep the pending generation for another resume or restart.
                            }
                        }
                    }
                }
            }
        }
    }

    /** The same launcher serves opt-in to the local badge and the automatic push prompt. */
    private fun requestNotificationPermission() {
        if (notificationPermissionInFlight || !NotificationChannels.needsNotificationPermission(this)) return
        notificationPermissionInFlight = true
        autoNotificationPermissionHandled = true
        try {
            notificationPermissionRequest.launch(Manifest.permission.POST_NOTIFICATIONS)
        } catch (_: ActivityNotFoundException) {
            notificationPermissionInFlight = false
            refreshBadgeEnvironment()
        }
    }

    /** Prompt automatically only when push can work and a Hub has actually been paired. */
    private fun maybeRequestNotificationPermission() {
        if (Build.VERSION.SDK_INT < 33 || autoNotificationPermissionHandled || !PushBinding.isAvailable(this)) return
        lifecycleScope.launch {
            appGraph.hubRegistry.state.first { it.hubs.isNotEmpty() }
            lifecycle.currentStateFlow.first { it == Lifecycle.State.RESUMED }
            if (!autoNotificationPermissionHandled) {
                autoNotificationPermissionHandled = true
                requestNotificationPermission()
            }
        }
    }

    private companion object {
        const val NOTIFICATION_PERMISSION_IN_FLIGHT = "notificationPermissionInFlight"
        const val NOTIFICATION_PERMISSION_AUTO_HANDLED = "notificationPermissionAutoHandled"
    }
}
