package app.hapi.companion.feature.directorybrowser

import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.R
import app.hapi.companion.ui.components.HapiBareSelect
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.components.HapiPageHeader
import app.hapi.companion.ui.components.HapiPageTitleSize
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.HapiPalette
import app.hapi.companion.ui.theme.HapiTypography
import app.hapi.companion.ui.theme.hapiTokens

/**
 * The directory browser page — the web's `/browse` (`BrowsePage` with `WorkspaceBrowser` in `router.tsx`), the page
 * the create form's Browse button opens; until 2026-12-05 the app had a Material bottom sheet here.
 *
 * Under the page header (back and "浏览"): a bar with 12px at the sides and 8 above and under and a hairline under
 * it — the machine, a 16px screen glyph beside a bare select whose row says the machine's name and its roots
 * ("Ref Mac — /data/github/hapi (+1)"), 14/20; with more than one root, 8px under it the root, a bare select at 12/16
 * in the hint colour; and once a folder is open, 8px under that the way back: a 20px button with the 16px chevron
 * (at the root it is at 30%), the crumbs at 12/16 — the root's last name, a `/`, each folder; the open one in the
 * foreground and medium, the others in the hint colour —, and at the end "显示隐藏项" (a 14px checkbox, filled with
 * the link colour when on) and the 14px refresh, both resting while a listing is on its way. A listing that failed
 * is said under the bar, 14/20 in red with 12px at the sides and 8 above and under.
 *
 * The list takes what is left: the open folder's folders, each a 36px row 8px in from the sides — a 16px folder in
 * the link colour, or the orange git glyph for a repository with a small orange "git" pill at the end —, the name
 * at 14/20. Nothing listed yet says it centred with 32 above and under, as "no subdirectories" does.
 *
 * With a folder open, the last 49px are the footer under a hairline: the open folder's path at 12/16 in the hint
 * colour, and the button that takes it back to the form — the web's `px-4 py-1.5 text-sm rounded-lg`: 32 tall, 8px
 * corners.
 *
 * Two pages instead of the list: with no machine, its sentence centred; with a machine that reports no workspace
 * root, what the web says of it — the title, the hint, the runner's command in a box on the subtle ground, and the
 * foot of it — 12 apart, centred, 24 in from each side.
 */
@Composable
fun DirectoryBrowserPage(
    state: RemoteDirectoryBrowserState,
    onBack: () -> Unit,
    onMachineSelected: (String) -> Unit,
    onRootSelected: (String) -> Unit,
    onNavigate: (String) -> Unit,
    onNavigateEntry: (String) -> Unit,
    onNavigateUp: () -> Unit,
    onRefresh: () -> Unit,
    onIncludeHiddenChange: (Boolean) -> Unit,
    onStart: () -> Unit,
    modifier: Modifier = Modifier,
) {
    BackHandler(onBack = onBack)
    val tokens = MaterialTheme.hapiTokens
    // A page of its own (on the web another route): the field of the form that had the focus is left alone and the
    // keyboard with it — kept up, it stood over the end of the list and the footer.
    val focusManager = LocalFocusManager.current
    val keyboard = LocalSoftwareKeyboardController.current
    LaunchedEffect(Unit) {
        focusManager.clearFocus(force = true)
        keyboard?.hide()
    }
    Column(modifier.fillMaxSize().background(tokens.bg).navigationBarsPadding()) {
        HapiPageHeader(title = stringResource(R.string.browse_title), onBack = onBack, titleSize = HapiPageTitleSize.Medium, tag = "browse-header")
        Column(Modifier.fillMaxWidth().weight(1f)) {
            Bar(state, onMachineSelected, onRootSelected, onNavigate, onNavigateUp, onRefresh, onIncludeHiddenChange)
            state.error?.let { error ->
                Text(
                    text = error,
                    style = MaterialTheme.typography.bodyMedium,
                    color = HapiPalette.red600,
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp).testTag("browse-error"),
                )
            }
            Box(Modifier.fillMaxWidth().weight(1f)) {
                when {
                    state.machines.isEmpty() && !state.machinesLoading -> Centred {
                        Text(
                            text = stringResource(R.string.browse_no_machines_connected),
                            style = MaterialTheme.typography.bodyMedium,
                            color = tokens.hint,
                            textAlign = TextAlign.Center,
                            modifier = Modifier.testTag("browse-no-machines"),
                        )
                    }
                    state.machine != null && !state.hasRoots -> NoRoots()
                    else -> Listing(state, onNavigateEntry)
                }
            }
            if (state.path.isNotBlank()) {
                Footer(state, onStart)
            }
        }
    }
}

/** The bar over the list (`px-3 py-2 border-b`): the machine, the root when there are several, and the way back. */
@Composable
private fun Bar(
    state: RemoteDirectoryBrowserState,
    onMachineSelected: (String) -> Unit,
    onRootSelected: (String) -> Unit,
    onNavigate: (String) -> Unit,
    onNavigateUp: () -> Unit,
    onRefresh: () -> Unit,
    onIncludeHiddenChange: (Boolean) -> Unit,
) {
    val tokens = MaterialTheme.hapiTokens
    Column(
        Modifier
            .testTag("browse-bar")
            .fillMaxWidth()
            .drawBehind {
                // The hairline has a pixel of its own under the padding, as a CSS border does.
                val y = size.height - 1.dp.toPx()
                drawLine(tokens.border, Offset(0f, y), Offset(size.width, y), strokeWidth = 1.dp.toPx())
            }
            .padding(start = 12.dp, end = 12.dp, top = 8.dp, bottom = 9.dp),
    ) {
        // `flex items-center gap-2`: the glyph and the select, 24 tall together (the select's own line is 20).
        Row(Modifier.fillMaxWidth().height(24.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Icon(imageVector = BrowseIcons.Monitor, contentDescription = null, tint = tokens.hint, modifier = Modifier.size(16.dp))
            if (state.machines.isNotEmpty()) {
                HapiBareSelect(
                    selected = state.machineId.orEmpty(),
                    options = state.machines.map { machine ->
                        val title = RemoteDirectoryPath.machineTitle(machine)
                        val summary = RemoteDirectoryPath.machineRootsSummary(machine)
                        machine.id to if (summary.isEmpty()) title else "$title — $summary"
                    },
                    onSelect = onMachineSelected,
                    enabled = !state.machinesLoading,
                    height = 20.dp,
                    style = MaterialTheme.typography.bodyMedium,
                    // Chrome's select sits 1px under the middle of its 24px row (measured: the row at 65, the select at 68).
                    modifier = Modifier.weight(1f).offset(y = 1.dp),
                    tag = "browse-machine",
                )
            } else {
                Text(
                    text = stringResource(if (state.machinesLoading) R.string.new_session_machines_loading else R.string.new_session_no_machines),
                    style = MaterialTheme.typography.bodyMedium,
                    color = tokens.fg,
                    modifier = Modifier.weight(1f).testTag("browse-machine"),
                )
            }
        }
        if (state.roots.size > 1) {
            Spacer(Modifier.height(8.dp))
            Row(Modifier.fillMaxWidth().height(24.dp), verticalAlignment = Alignment.CenterVertically) {
                HapiBareSelect(
                    selected = state.selectedRoot.orEmpty(),
                    options = state.roots.map { it to it },
                    onSelect = onRootSelected,
                    height = 16.dp,
                    style = MaterialTheme.typography.bodySmall,
                    color = tokens.hint,
                    // And 2px under the middle of its row, at 12px (measured: the row at 97, the select at 103).
                    modifier = Modifier.weight(1f).offset(y = 2.dp),
                    tag = "browse-root",
                )
            }
        }
        if (state.path.isNotBlank()) {
            Spacer(Modifier.height(8.dp))
            WayBack(state, onNavigate, onNavigateUp, onRefresh, onIncludeHiddenChange)
        }
    }
}

/** `mt-2 flex items-center gap-1 text-xs overflow-x-auto`: back up, the crumbs, and at the end the two small controls. */
@Composable
private fun WayBack(
    state: RemoteDirectoryBrowserState,
    onNavigate: (String) -> Unit,
    onNavigateUp: () -> Unit,
    onRefresh: () -> Unit,
    onIncludeHiddenChange: (Boolean) -> Unit,
) {
    val tokens = MaterialTheme.hapiTokens
    val crumbStyle = MaterialTheme.typography.bodySmall
    val open = state.breadcrumbs.lastIndex
    Row(Modifier.fillMaxWidth().height(20.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
        // `shrink-0 p-0.5 rounded … disabled:opacity-30`
        Box(
            Modifier
                .size(20.dp)
                .clip(RoundedCornerShape(4.dp))
                .clickable(enabled = !state.atRoot, role = Role.Button, onClick = onNavigateUp)
                .testTag("browse-go-up"),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                imageVector = BrowseIcons.ChevronLeft,
                contentDescription = stringResource(R.string.browse_go_up),
                tint = tokens.hint,
                modifier = Modifier.size(16.dp).alpha(if (state.atRoot) 0.3f else 1f),
            )
        }
        // The crumbs take the room that is left and scroll when they are longer; the two controls keep their place.
        Row(
            Modifier.weight(1f).horizontalScroll(rememberScrollState()),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            state.breadcrumbs.forEachIndexed { index, crumb ->
                if (index > 0) Text(text = "/", style = crumbStyle, color = tokens.hint, maxLines = 1)
                Text(
                    text = crumb.label,
                    // The web's `<button>` has no padding; the 16px line is what is measured.
                    style = crumbStyle.copy(fontWeight = if (index == open) FontWeight.Medium else FontWeight.Normal),
                    color = if (index == open) tokens.fg else tokens.hint,
                    maxLines = 1,
                    modifier = Modifier
                        .clickable(enabled = index != open, role = Role.Button) { onNavigate(crumb.path) }
                        .testTag("browse-crumb-$index"),
                )
            }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
            // `flex items-center gap-1.5 rounded px-1.5 py-0.5 text-xs text-[var(--app-hint)]`
            Row(
                // The tag comes first: what is measured is the whole button, its padding included.
                Modifier
                    .testTag("browse-hidden")
                    .height(20.dp)
                    .clip(RoundedCornerShape(4.dp))
                    .toggleable(value = state.includeHidden, enabled = !state.loading, role = Role.Checkbox, onValueChange = onIncludeHiddenChange)
                    .padding(horizontal = 6.dp, vertical = 2.dp),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(
                    imageVector = if (state.includeHidden) BrowseIcons.CheckboxChecked else BrowseIcons.CheckboxBlank,
                    contentDescription = null,
                    tint = if (state.includeHidden) tokens.link else tokens.hint,
                    modifier = Modifier.size(14.dp),
                )
                Text(text = stringResource(R.string.browse_show_hidden), style = crumbStyle, color = tokens.hint, maxLines = 1)
            }
            RefreshButton(loading = state.loading, onClick = onRefresh)
        }
    }
}

/**
 * `shrink-0 p-0.5 rounded`: 18 around the 14px icon, which turns while a listing is on its way (`animate-spin`, on the web a
 * class that comes and goes). The turning is composed only while it is needed: an endless animation that is always running
 * keeps the page redrawing and never lets it come to rest (uiautomator could not read the page at all).
 */
@Composable
private fun RefreshButton(loading: Boolean, onClick: () -> Unit) {
    val tokens = MaterialTheme.hapiTokens
    Box(
        Modifier
            .testTag("browse-refresh")
            .size(18.dp)
            .clip(RoundedCornerShape(4.dp))
            .clickable(enabled = !loading, role = Role.Button, onClick = onClick)
            .padding(2.dp),
        contentAlignment = Alignment.Center,
    ) {
        val icon = @Composable { turning: Float ->
            Icon(
                imageVector = BrowseIcons.Refresh,
                contentDescription = stringResource(R.string.directory_browser_refresh),
                tint = tokens.hint,
                modifier = Modifier.size(14.dp).graphicsLayer { rotationZ = turning },
            )
        }
        if (loading) {
            // The web's `animate-spin`: a turn a second.
            val turning = rememberInfiniteTransition(label = "browse-refresh")
            val angle by turning.animateFloat(
                initialValue = 0f,
                targetValue = 360f,
                animationSpec = infiniteRepeatable(tween(durationMillis = 1000, easing = LinearEasing)),
                label = "angle",
            )
            icon(angle)
        } else {
            icon(0f)
        }
    }
}

/** The folders of the open folder (`flex-1 app-scroll-y`), or what there is none of. */
@Composable
private fun Listing(state: RemoteDirectoryBrowserState, onNavigateEntry: (String) -> Unit) {
    val tokens = MaterialTheme.hapiTokens
    Box(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).testTag("browse-list")) {
        when {
            state.loading && state.entries.isEmpty() -> Centred {
                Text(text = stringResource(R.string.new_session_machines_loading), style = MaterialTheme.typography.bodyMedium, color = tokens.hint, textAlign = TextAlign.Center)
            }
            state.entries.isEmpty() -> Centred {
                Text(
                    text = stringResource(R.string.browse_empty),
                    style = MaterialTheme.typography.bodyMedium,
                    color = tokens.hint,
                    textAlign = TextAlign.Center,
                    modifier = Modifier.testTag("browse-empty"),
                )
            }
            else -> Column(Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 4.dp)) {
                state.entries.forEach { entry ->
                    FolderRow(entry.name, entry.isGitRepo == true, onNavigateEntry)
                }
            }
        }
    }
}

/** One folder (`flex items-center gap-2 px-2 py-2 rounded-lg`): the 16px glyph, the name, and for a repository the "git" pill. */
@Composable
private fun FolderRow(name: String, gitRepo: Boolean, onNavigateEntry: (String) -> Unit) {
    val tokens = MaterialTheme.hapiTokens
    Row(
        Modifier
            .testTag("browse-entry")
            .fillMaxWidth()
            .height(36.dp)
            .clip(RoundedCornerShape(8.dp))
            .clickable(role = Role.Button) { onNavigateEntry(name) }
            .padding(8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Icon(
            imageVector = if (gitRepo) BrowseIcons.Git else HapiIcons.Folder,
            contentDescription = null,
            tint = if (gitRepo) GitBadgeColor else tokens.link,
            modifier = Modifier.size(16.dp),
        )
        Text(text = name, style = MaterialTheme.typography.bodyMedium, color = tokens.fg, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
        if (gitRepo) {
            // `text-[10px] px-1.5 py-0.5 rounded bg-orange-500/10 text-orange-500 font-medium`
            Text(
                text = "git",
                style = HapiTypography.wholeLines(TextStyle(fontSize = 10.sp, lineHeight = 15.sp, letterSpacing = 0.sp, fontWeight = FontWeight.Medium)),
                color = GitBadgeColor,
                maxLines = 1,
                modifier = Modifier
                    .testTag("browse-git")
                    .clip(RoundedCornerShape(4.dp))
                    .background(GitBadgeColor.copy(alpha = 0.10f))
                    .padding(horizontal = 6.dp, vertical = 2.dp),
            )
        }
    }
}

/** `px-3 py-2 border-t`: the open folder's path and the button that takes it back to the form. */
@Composable
private fun Footer(state: RemoteDirectoryBrowserState, onStart: () -> Unit) {
    val tokens = MaterialTheme.hapiTokens
    val shape = RoundedCornerShape(8.dp)
    Column(
        Modifier
            .testTag("browse-footer")
            .fillMaxWidth()
            .drawBehind { drawLine(tokens.border, Offset(0f, 0f), Offset(size.width, 0f), strokeWidth = 1.dp.toPx()) }
            // The hairline has the first pixel; the 8px of the web's padding start under it.
            .padding(start = 12.dp, end = 12.dp, top = 9.dp, bottom = 8.dp),
    ) {
        Row(Modifier.fillMaxWidth().height(32.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(
                text = state.path,
                style = MaterialTheme.typography.bodySmall,
                color = tokens.hint,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f).testTag("browse-path"),
            )
            // `px-4 py-1.5 text-sm rounded-lg bg-[var(--app-button)] font-medium` (it is disabled only without a machine or a
            // folder, and then the footer is not drawn at all).
            Box(
                Modifier
                    .testTag("browse-start")
                    .height(32.dp)
                    .clip(shape)
                    .background(tokens.button, shape)
                    .clickable(role = Role.Button, onClick = onStart)
                    .padding(horizontal = 16.dp, vertical = 6.dp),
                contentAlignment = Alignment.Center,
            ) {
                Text(text = stringResource(R.string.browse_start_session), style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium), color = tokens.buttonText, maxLines = 1)
            }
        }
    }
}

/** `flex-1 flex flex-col items-center justify-center gap-3 px-6 text-center`: what the web says of a machine without roots. */
@Composable
private fun NoRoots() {
    val tokens = MaterialTheme.hapiTokens
    Column(
        Modifier.testTag("browse-no-root").fillMaxSize().padding(horizontal = 24.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp, Alignment.CenterVertically),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Text(
            text = stringResource(R.string.browse_no_root_title),
            style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
            color = tokens.fg,
            textAlign = TextAlign.Center,
        )
        Text(text = stringResource(R.string.browse_no_root_hint), style = MaterialTheme.typography.bodyMedium, color = tokens.hint, textAlign = TextAlign.Center)
        Text(
            text = "hapi runner start --workspace-root /path/a --workspace-root /path/b",
            style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
            color = tokens.fg,
            textAlign = TextAlign.Center,
            modifier = Modifier
                .clip(RoundedCornerShape(4.dp))
                .background(tokens.subtleBg)
                .padding(horizontal = 12.dp, vertical = 6.dp),
        )
        // The web's `mt-2` comes on top of the 12px between the parts: 20 above this line.
        Spacer(Modifier.height(8.dp))
        Text(text = stringResource(R.string.browse_no_root_footer), style = MaterialTheme.typography.bodySmall, color = tokens.hint, textAlign = TextAlign.Center)
    }
}

/** A line centred in what is left of the page, with 32 above and under it (`py-8`). */
@Composable
private fun Centred(content: @Composable () -> Unit) {
    Box(Modifier.fillMaxSize().padding(vertical = 32.dp), contentAlignment = Alignment.Center) { content() }
}
