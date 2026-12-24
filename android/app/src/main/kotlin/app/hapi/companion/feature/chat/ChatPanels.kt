package app.hapi.companion.feature.chat

import androidx.compose.runtime.Composable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import app.hapi.protocol.chat.SessionStatusData
import app.hapi.protocol.chat.TeamRosterModel

/** Scroll cap for the expanded body of a chat panel: half the screen, never more than 24rem. */
internal val PanelBodyMaxHeight = 384.dp

/**
 * Most the expanded body of one chat panel may take from the transcript.
 * ChatScreen measures the panels before its weighted transcript, so panels
 * each capped at half the screen on their own could take the whole chat
 * height between them (both expanded on a 640dp screen left the transcript
 * nothing). They share one budget instead — half the screen, at most
 * [PanelBodyMaxHeight] — split evenly between the panels that are expanded;
 * a single expanded panel keeps all of it.
 */
@Composable
internal fun panelBodyMaxHeight(expandedPanels: Int): Dp {
    val halfScreen = LocalConfiguration.current.screenHeightDp.dp * 0.5f
    return minOf(halfScreen, PanelBodyMaxHeight) / expandedPanels.coerceAtLeast(1)
}

/**
 * Whether one collapsible chat panel is expanded. Held above the panel (by
 * [ChatPanels]) so that the panels can count their expanded bodies against
 * one shared budget; on its own, a panel remembers its own.
 */
@Stable
internal class PanelExpandState(initialExpanded: Boolean = false) {
    var expanded by mutableStateOf(initialExpanded)

    companion object {
        val Saver: Saver<PanelExpandState, Boolean> = Saver(
            save = { it.expanded },
            restore = { PanelExpandState(it) },
        )
    }
}

/**
 * The collapsible panels above the transcript — the live session status and
 * the subagent team roster — each mounted only while the session has
 * something to show in it. The expanded bodies share [panelBodyMaxHeight].
 */
@Composable
internal fun ChatPanels(status: SessionStatusData?, roster: TeamRosterModel?) {
    val statusState = rememberSaveable(saver = PanelExpandState.Saver) { PanelExpandState() }
    val rosterState = rememberSaveable(saver = PanelExpandState.Saver) { PanelExpandState() }
    val expandedPanels = listOfNotNull(status?.let { statusState }, roster?.let { rosterState }).count { it.expanded }
    val bodyMaxHeight = panelBodyMaxHeight(expandedPanels)
    // Collapsed by default. The status summary is null when the session has
    // no goal, todos, subagents or background terminals; the roster is null
    // while the session carries no team state.
    status?.let { SessionStatusPanel(status = it, state = statusState, bodyMaxHeight = bodyMaxHeight) }
    roster?.let { TeamRosterPanel(roster = it, state = rosterState, bodyMaxHeight = bodyMaxHeight) }
}
