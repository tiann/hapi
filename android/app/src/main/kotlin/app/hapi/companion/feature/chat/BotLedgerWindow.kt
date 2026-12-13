package app.hapi.companion.feature.chat

import android.graphics.Color
import android.os.Build
import android.view.WindowManager
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.displayCutout
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.systemBars
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.VerticalDivider
import androidx.compose.runtime.Composable
import androidx.compose.runtime.SideEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.view.WindowCompat
import app.hapi.companion.ui.theme.hapiTokens

/** Interpret Web's 640px breakpoint using the width the Android chat actually has. */
internal fun botLedgerDockWidth(available: Dp, open: Boolean): Dp =
    if (open && available >= 640.dp) minOf(440.dp, available / 2) else 0.dp

@Composable
internal fun BotLedgerPresentation(
    docked: Boolean,
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
    content: @Composable () -> Unit,
) {
    if (!docked) {
        BotLedgerWindow(onDismiss, content)
        return
    }
    BackHandler(onBack = onDismiss)
    val tokens = MaterialTheme.hapiTokens
    Box(modifier.background(tokens.bg).testTag("bot-ledger-docked")) {
        Box(
            Modifier
                .fillMaxSize()
                .windowInsetsPadding(WindowInsets.systemBars.union(WindowInsets.displayCutout).union(WindowInsets.ime)),
        ) { content() }
        VerticalDivider(Modifier.align(Alignment.CenterStart).fillMaxHeight(), color = tokens.divider)
    }
}

/**
 * A phone-sized modal that paints the entire window, including the system-bar strips.
 * A Compose Dialog owns a different Window from MainActivity: the Activity's edge-to-edge
 * and app-theme icon policy do not carry over automatically. The background extends to the
 * edges, but all controls stay inside the union of the bars, cutout and keyboard.
 */
@Composable
internal fun BotLedgerWindow(
    onDismiss: () -> Unit,
    content: @Composable () -> Unit,
) {
    val tokens = MaterialTheme.hapiTokens
    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(
            dismissOnBackPress = true,
            dismissOnClickOutside = false,
            usePlatformDefaultWidth = false,
            decorFitsSystemWindows = false,
        ),
    ) {
        val view = LocalView.current
        // Only touch this dialog's window. Dismissal restores the Activity (or another
        // modal) without changing its flags, theme, focus or keyboard configuration.
        SideEffect {
            val window = (view.parent as? DialogWindowProvider)?.window ?: return@SideEffect
            @Suppress("DEPRECATION")
            run {
                window.statusBarColor = Color.TRANSPARENT
                window.navigationBarColor = Color.TRANSPARENT
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    window.isStatusBarContrastEnforced = false
                    window.isNavigationBarContrastEnforced = false
                }
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
                } else {
                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
                }
                if (window.attributes.layoutInDisplayCutoutMode != mode) {
                    window.attributes = window.attributes.apply { layoutInDisplayCutoutMode = mode }
                }
            }
            WindowCompat.getInsetsController(window, window.decorView).apply {
                // Dark icons on light surfaces, including when the HAPI theme is pinned
                // differently from the Android theme. For dark/OLED use light icons.
                isAppearanceLightStatusBars = !tokens.isDark
                isAppearanceLightNavigationBars = !tokens.isDark
            }
        }
        Box(Modifier.fillMaxSize().background(tokens.bg).testTag("bot-ledger-window")) {
            Box(
                Modifier
                    .fillMaxSize()
                    .windowInsetsPadding(WindowInsets.systemBars.union(WindowInsets.displayCutout).union(WindowInsets.ime)),
            ) { content() }
        }
    }
}
