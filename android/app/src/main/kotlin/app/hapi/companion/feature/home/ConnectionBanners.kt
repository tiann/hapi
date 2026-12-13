package app.hapi.companion.feature.home

import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import app.hapi.companion.ui.components.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.data.sse.ConnectionFailure
import app.hapi.data.sse.DisconnectReason

/**
 * The global connection banner (slice C-① + OPT-27): a full-width strip at the
 * top of Home, mirroring the web's fixed-position banners (`OfflineBanner`,
 * `SyncingBanner`, `ReconnectingBanner`).
 */
@Composable
fun GlobalConnectionBanner(chrome: ConnectionChrome, modifier: Modifier = Modifier) {
    val notice by chrome.notice.collectAsState()
    when (val current = notice) {
        null -> Unit
        GlobalConnectionNotice.Offline -> OfflineBanner(modifier)
        GlobalConnectionNotice.Syncing -> SyncingBanner(modifier)
        is GlobalConnectionNotice.Reconnecting -> ReconnectingBanner(current, modifier)
        is GlobalConnectionNotice.AuthRefresh -> AuthRefreshBanner(current, modifier)
    }
}

/**
 * Distinct "Offline" strip shown when the device has no active network
 * interface (`networkRoute.networkId == null`), shared by Home and Chat so
 * airplane mode / true disconnects do not masquerade as an active reconnect.
 */
@Composable
internal fun OfflineBanner(modifier: Modifier = Modifier) {
    BannerSurface(
        color = OfflineSurface,
        contentColor = Color.White,
        // Web `role="status"`: the strip appears by itself, so it is said
        // aloud instead of waiting to be found (polite — the reader finishes
        // what it is on first).
        announcement = LiveRegionMode.Polite,
        modifier = modifier.testTag("offline-banner"),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp)) {
            Text(
                text = stringResource(R.string.connection_offline),
                style = MaterialTheme.typography.labelMedium,
            )
        }
    }
}

/**
 * Amber "Reconnecting…" strip — the web `ReconnectingBanner.tsx` look:
 * spinner + message + dimmed reason label in parentheses.
 */
@Composable
internal fun ReconnectingBanner(notice: GlobalConnectionNotice.Reconnecting, modifier: Modifier = Modifier) {
    BannerSurface(
        color = ConnectionAmber,
        contentColor = Color.White,
        // Web `role="status"`, or `role="alert"` where a failure caused the
        // reconnect: a dropped connection with a reason interrupts.
        announcement = if (notice.failure != null) LiveRegionMode.Assertive else LiveRegionMode.Polite,
        modifier = modifier.testTag("reconnecting-banner"),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp)) {
            CircularProgressIndicator(
                color = Color.White,
                trackColor = Color.Transparent,
                strokeWidth = 2.dp,
                modifier = Modifier.size(14.dp),
            )
            Text(
                text = stringResource(R.string.connection_reconnecting),
                style = MaterialTheme.typography.labelMedium,
                modifier = Modifier.padding(start = 8.dp),
            )
            notice.failure?.let { failure ->
                val label = connectionFailureReasonText(failure)
                Text(
                    text = "($label)",
                    style = MaterialTheme.typography.labelMedium,
                    color = Color.White.copy(alpha = 0.9f),
                    modifier = Modifier.padding(start = 6.dp),
                )
            }
        }
    }
}

/**
 * The sign-in-refresh strip (web `reconnecting.authRefreshFailed`, `App.tsx`'s
 * `auth-refresh` banner): the same amber reconnect look with its own sentence,
 * for the case where the stream is still up and what failed is the token
 * re-exchange behind it. It says it retries by itself, because it does — the
 * engine's loop keeps asking for a token without any tap.
 */
@Composable
internal fun AuthRefreshBanner(notice: GlobalConnectionNotice.AuthRefresh, modifier: Modifier = Modifier) {
    BannerSurface(
        color = ConnectionAmber,
        contentColor = Color.White,
        // Web gives a banner with a reason `role="alert"`; the 401 that needed
        // the re-exchange is one.
        announcement = LiveRegionMode.Assertive,
        modifier = modifier.testTag("auth-refresh-banner"),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp)) {
            CircularProgressIndicator(
                color = Color.White,
                trackColor = Color.Transparent,
                strokeWidth = 2.dp,
                modifier = Modifier.size(14.dp),
            )
            Text(
                text = stringResource(R.string.connection_auth_refresh_failed),
                style = MaterialTheme.typography.labelMedium,
                modifier = Modifier.padding(start = 8.dp),
            )
            // Web labels this one with the status alone (`HTTP ${status}`): the
            // sentence already said what failed.
            notice.failure.httpCode?.let { code ->
                Text(
                    text = "(${stringResource(R.string.connection_reason_http_code, code)})",
                    style = MaterialTheme.typography.labelMedium,
                    color = Color.White.copy(alpha = 0.9f),
                    modifier = Modifier.padding(start = 6.dp),
                )
            }
        }
    }
}

/** Localized short failure reason shared by [ReconnectingBanner] and Chat header. */
@Composable
internal fun connectionFailureReasonText(failure: ConnectionFailure): String {
    val reason = stringResource(reasonLabel(failure.reason))
    return when (val code = failure.httpCode) {
        null -> reason
        else -> "$reason (${stringResource(R.string.connection_reason_http_code, code)})"
    }
}

/** Neutral "Syncing…" strip — the web `SyncingBanner.tsx` look. */
@Composable
internal fun SyncingBanner(modifier: Modifier = Modifier) {
    BannerSurface(
        color = MaterialTheme.colorScheme.surfaceContainerHigh,
        contentColor = MaterialTheme.colorScheme.onSurface,
        // Web `role="status"`: a sync starting (or ending) is announced.
        announcement = LiveRegionMode.Polite,
        modifier = modifier.testTag("syncing-banner"),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp)) {
            CircularProgressIndicator(
                color = MaterialTheme.colorScheme.onSurface,
                trackColor = Color.Transparent,
                strokeWidth = 2.dp,
                modifier = Modifier.size(14.dp),
            )
            Text(
                text = stringResource(R.string.connection_syncing),
                style = MaterialTheme.typography.labelMedium,
                modifier = Modifier.padding(start = 8.dp),
            )
        }
    }
}

@Composable
private fun BannerSurface(
    color: Color,
    contentColor: Color,
    modifier: Modifier = Modifier,
    announcement: LiveRegionMode,
    content: @Composable () -> Unit,
) {
    Surface(
        color = color,
        contentColor = contentColor,
        // Merged so the spinner, the sentence and the reason in parentheses are
        // read as the one message they look like.
        modifier = modifier
            .fillMaxWidth()
            .semantics(mergeDescendants = true) { liveRegion = announcement },
    ) { content() }
}

/** Reason labels mirror the web locale keys (`reconnecting.reason.*`). */
private fun reasonLabel(reason: DisconnectReason): Int =
    when (reason) {
        DisconnectReason.HeartbeatTimeout -> R.string.connection_reason_heartbeat_timeout
        DisconnectReason.VisibilityRecovery -> R.string.connection_reason_visibility_recovery
        DisconnectReason.ConnectTimeout -> R.string.connection_reason_connect_timeout
        DisconnectReason.TransportError -> R.string.connection_reason_transport_error
        DisconnectReason.Closed -> R.string.connection_reason_closed
        DisconnectReason.AuthRefreshFailure -> R.string.connection_reason_auth_refresh
    }

/** Tailwind amber-500 — same anchor the scratchlist mode chrome uses. */
private val ConnectionAmber = Color(0xFFF59E0B)

/** Neutral slate-700 for true offline state (distinct from amber reconnecting). */
private val OfflineSurface = Color(0xFF334155)
