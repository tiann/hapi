package app.hapi.companion.feature.settings

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import app.hapi.companion.ui.components.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.setValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.CollectionInfo
import androidx.compose.ui.semantics.CollectionItemInfo
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.collectionInfo
import androidx.compose.ui.semantics.collectionItemInfo
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.hideFromAccessibility
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.R
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.components.HapiPageHeader
import app.hapi.companion.ui.components.HapiSwitch
import app.hapi.companion.ui.components.HapiTextField
import app.hapi.companion.ui.components.HapiTextFieldSize
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens

/**
 * The web client's settings, as native composables: its page frame
 * (`routes/settings/layout.tsx`), the category index of a phone
 * (`components/settings/SettingsNav.tsx`) and the parts every page is built
 * from (`SettingsPrimitives.tsx`). Sizes are the web's, measured at 412px.
 */

// ------------------------------------------------------------------- frame --

internal val LocalWideSettings = staticCompositionLocalOf { false }

/**
 * One settings page: the [SettingsHeader] over the web's content column —
 * 12px in on the left, 10px on the right, 16px above and below, 20px between
 * its blocks (`max-w-[720px] space-y-5 pl-3 pr-[10px] py-4`).
 *
 * The page's title is its heading wherever the layout puts it: the header's own
 * on a phone ([SettingsHeader] → [HapiPageHeader]), this column's first line in
 * the wide settings hub, which has no per-page header. It is drawn once either
 * way — dropping the `wide` test on this line would print the title twice under
 * the header.
 */
@Composable
internal fun SettingsPage(
    title: String,
    onBack: (() -> Unit)?,
    modifier: Modifier = Modifier,
    description: String? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    val tokens = MaterialTheme.hapiTokens
    val wide = LocalWideSettings.current
    Column(modifier.fillMaxSize().background(tokens.bg).then(if (wide) Modifier else Modifier.navigationBarsPadding())) {
        if (!wide) SettingsHeader(title, onBack)
        Column(
            modifier = Modifier
                .align(Alignment.CenterHorizontally)
                .then(if (wide) Modifier.widthIn(max = 720.dp) else Modifier)
                .fillMaxWidth()
                .weight(1f)
                .testTag("settings-page-scroll")
                .verticalScroll(rememberScrollState())
                .padding(start = 12.dp, end = 10.dp, top = 16.dp, bottom = 16.dp),
            verticalArrangement = Arrangement.spacedBy(20.dp),
        ) {
            if (wide) SettingsPageTitle(title)
            if (description != null) SettingsDescription(description)
            content()
        }
    }
}

/**
 * The wide hub's page title: the web's `text-lg` line, and the page's heading
 * (`markdown-text.tsx`'s `h1` order — a reader can jump to where the page
 * starts). The phone layout's title is a heading too, through [HapiPageHeader],
 * so a page reads the same whichever layout draws it.
 */
@Composable
internal fun SettingsPageTitle(title: String) {
    Text(
        text = title,
        style = MaterialTheme.typography.titleLarge,
        color = MaterialTheme.hapiTokens.fg,
        modifier = Modifier.semantics { heading() },
    )
}

/**
 * The web's settings header — [HapiPageHeader] with the settings pages' own
 * title (18/28 semibold): a 56px row with 12px of padding, a 32px round back
 * button with a 20px chevron in the hint color, the title 8px after it, over a
 * hairline (`border-b`, `p-3`, `gap-2`).
 */
@Composable
internal fun SettingsHeader(title: String, onBack: (() -> Unit)?) =
    HapiPageHeader(title, onBack, tag = "settings-header")

/** The line a page opens with (`text-sm text-[var(--app-hint)]`). */
@Composable
internal fun SettingsDescription(text: String, modifier: Modifier = Modifier) {
    Text(text, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.hapi.hint, modifier = modifier)
}

// -------------------------------------------------------------- the index --

/**
 * The category index of a phone: one line saying what the page is for —
 * 16px above, 12px at the sides, 8px below (`px-3 pb-2 pt-4 text-sm
 * text-[var(--app-hint)]`) — then the categories, each a [SettingsIndexRow],
 * hairlines between them (`divide-y`).
 */
@Composable
internal fun SettingsIndex(
    entries: List<SettingsIndexEntry>,
    modifier: Modifier = Modifier,
) {
    val description = stringResource(R.string.settings_hub_description)
    Column(
        modifier = modifier
            .fillMaxWidth()
            .verticalScroll(rememberScrollState()),
    ) {
        SettingsDescription(description, Modifier.padding(start = 12.dp, end = 12.dp, top = 16.dp, bottom = 8.dp))
        entries.forEachIndexed { index, entry ->
            if (index > 0) SettingsIndexDivider()
            SettingsIndexRow(
                label = entry.label,
                description = entry.description,
                onClick = entry.onClick,
                modifier = entry.route?.let { Modifier.testTag("settings-category:$it") } ?: Modifier,
                selected = entry.selected,
            )
        }
    }
}

/** One category of the index. */
internal data class SettingsIndexEntry(
    val label: String,
    val description: String?,
    val onClick: () -> Unit,
    val route: String? = null,
    val selected: Boolean? = null,
)

/**
 * One category of the index (`SettingsNav`): at least 64px tall, 12px of
 * padding, the name at 16/24 medium and what it is set to at 14/20 in the
 * hint color, a 16px chevron at the end (`min-h-16 … px-3 py-3 gap-3`).
 */
@Composable
internal fun SettingsIndexRow(
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    description: String? = null,
    selected: Boolean? = null,
) {
    val tokens = MaterialTheme.hapiTokens
    Row(
        modifier = modifier
            .fillMaxWidth()
            .then(if (selected == true) Modifier.background(tokens.subtleBg) else Modifier)
            .then(if (selected == null) Modifier.clickable(role = Role.Button, onClick = onClick)
                else Modifier.selectable(selected = selected, role = Role.Tab, onClick = onClick))
            .heightIn(min = 64.dp)
            .padding(12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Column(Modifier.weight(1f)) {
            Text(
                text = label,
                style = MaterialTheme.typography.bodyLarge.copy(fontWeight = FontWeight.Medium),
                color = MaterialTheme.hapiTokens.fg,
            )
            if (description != null) {
                Text(
                    text = description,
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.hapi.hint,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.padding(top = 2.dp),
                )
            }
        }
        Icon(imageVector = HapiIcons.Chevron, contentDescription = null, tint = MaterialTheme.hapi.hint, modifier = Modifier.size(16.dp))
    }
}

/** The hairline between two rows of the index. */
@Composable
internal fun SettingsIndexDivider() {
    HorizontalDivider(thickness = 1.dp, color = MaterialTheme.hapiTokens.divider)
}

// -------------------------------------------------------------- the parts --

/**
 * A block of a page: its title at 16/24 semibold, 8px above a card
 * (`SettingsSection`). With [titleTrailing] the title shares its row with
 * something at the end (`mb-2 flex items-center justify-between gap-2`).
 */
@Composable
internal fun SettingsSection(
    title: String?,
    modifier: Modifier = Modifier,
    description: String? = null,
    titleTrailing: (@Composable () -> Unit)? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    val tokens = MaterialTheme.hapiTokens
    val titleStyle = MaterialTheme.typography.bodyLarge.copy(fontWeight = FontWeight.SemiBold)
    Column(modifier) {
        if (title != null && titleTrailing != null) {
            Row(
                modifier = Modifier.fillMaxWidth().padding(bottom = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(text = title, style = titleStyle, color = tokens.fg, modifier = Modifier.weight(1f))
                titleTrailing()
            }
        } else if (title != null) {
            Text(text = title, style = titleStyle, color = tokens.fg, modifier = Modifier.padding(bottom = 8.dp))
        }
        if (description != null) {
            SettingsDescription(description, Modifier.padding(bottom = 8.dp))
        }
        SettingsCard { content() }
    }
}

/**
 * The card of a section on its own: the canvas with a hairline border, 12px
 * corners and a soft shadow (`rounded-xl border border-[var(--app-border)]
 * bg-[var(--app-bg)] shadow-sm`). The usage page's tiles use the same
 * surface with 8px corners ([radius]). The hairline is part of the web's
 * box — its first row starts a pixel inside it — so it is laid out here too.
 */
@Composable
internal fun SettingsCard(
    modifier: Modifier = Modifier,
    radius: Dp = 12.dp,
    content: @Composable ColumnScope.() -> Unit,
) {
    val tokens = MaterialTheme.hapiTokens
    val shape = RoundedCornerShape(radius)
    Column(
        modifier = modifier
            .fillMaxWidth()
            // `shadow-sm` is lighter than Material's 1dp shadow: this is that shadow at [CARD_SHADOW] strength.
            .shadow(1.dp, shape, clip = false, ambientColor = Color.Black.copy(alpha = CARD_SHADOW), spotColor = Color.Black.copy(alpha = CARD_SHADOW))
            .clip(shape)
            .background(tokens.bg)
            .border(1.dp, tokens.border, shape)
            .padding(1.dp),
    ) { content() }
}

/** How much of Material's 1dp shadow a card casts: what the web's `shadow-sm` measures next to it. */
internal const val CARD_SHADOW = 0.7f

/** The web's small text input, as the machines page names a machine with: [HapiTextField] at its compact size. */
@Composable
internal fun SettingsTextField(
    value: String,
    onValueChange: (String) -> Unit,
    enabled: Boolean,
    placeholder: String,
    label: String,
    tag: String,
    onDone: () -> Unit,
    onEscape: () -> Unit,
    modifier: Modifier = Modifier,
    maxLength: Int = Int.MAX_VALUE,
    autoFocus: Boolean = false,
) = HapiTextField(
    value = value,
    onValueChange = onValueChange,
    enabled = enabled,
    placeholder = placeholder,
    label = label,
    tag = tag,
    onDone = onDone,
    onEscape = onEscape,
    modifier = modifier,
    maxLength = maxLength,
    autoFocus = autoFocus,
    size = HapiTextFieldSize.Compact,
)

/** A line inside a card that carries nothing but a note: 12px at the sides and 16px above and below (`px-3 py-4 text-sm`). */
@Composable
internal fun SettingsEmptyRow(text: String, modifier: Modifier = Modifier) {
    Text(
        text = text,
        style = MaterialTheme.typography.bodyMedium,
        color = MaterialTheme.hapi.hint,
        modifier = modifier.padding(horizontal = 12.dp, vertical = 16.dp),
    )
}

/**
 * The web's small outlined button (`rounded-lg border … px-2.5 py-1 text-xs
 * font-medium`): a hairline, 8px corners, 10px of side padding and 4px above
 * and below its 12/16 medium text; at half strength while disabled.
 */
@Composable
internal fun SettingsSmallButton(
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
) {
    val tokens = MaterialTheme.hapiTokens
    val shape = RoundedCornerShape(8.dp)
    Box(
        modifier = modifier
            .clip(shape)
            .background(tokens.bg)
            .border(1.dp, tokens.border, shape)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .let { if (enabled) it else it.alpha(0.5f) }
            // The border is part of the button's 26px, as in the web's box.
            .padding(1.dp)
            .semantics(mergeDescendants = true) {},
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.bodySmall.copy(fontWeight = FontWeight.Medium),
            color = tokens.fg,
            maxLines = 1,
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp),
        )
    }
}

/**
 * The web's filled button (`rounded-lg bg-[var(--app-button)] px-3 py-2
 * text-sm font-medium text-[var(--app-button-text)]`): 8px corners, 12px of
 * side padding and 8px above and below its 14/20 medium text; at half
 * strength while disabled.
 */
@Composable
internal fun SettingsFilledButton(
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
) {
    val tokens = MaterialTheme.hapiTokens
    val shape = RoundedCornerShape(8.dp)
    Box(
        modifier = modifier
            .clip(shape)
            .background(tokens.button)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .let { if (enabled) it else it.alpha(0.5f) }
            .semantics(mergeDescendants = true) {},
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
            color = tokens.buttonText,
            maxLines = 1,
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
        )
    }
}

/**
 * A share bar: a rounded track in the subtle background, [fraction] of it
 * filled with [color] (`h-1.5 overflow-hidden rounded-full
 * bg-[var(--app-subtle-bg)]` around an `h-full rounded-full` bar).
 */
@Composable
internal fun SettingsMeter(
    fraction: Float,
    height: Dp,
    modifier: Modifier = Modifier,
    color: Color = MaterialTheme.hapiTokens.link,
) {
    Box(
        modifier = modifier
            .fillMaxWidth()
            .height(height)
            .clip(CircleShape)
            .background(MaterialTheme.hapiTokens.subtleBg),
    ) {
        Box(
            Modifier
                .fillMaxWidth(fraction.coerceIn(0f, 1f))
                .fillMaxHeight()
                .background(color, CircleShape),
        )
    }
}

/** The hairline between two rows of a card (`divide-y divide-[var(--app-divider)]`). */
@Composable
internal fun SettingsDivider() {
    HorizontalDivider(thickness = 1.dp, color = MaterialTheme.hapiTokens.divider)
}

/** The label of a row or a field: `text-sm font-medium` in the foreground. */
internal val SettingsLabelStyle: TextStyle
    @Composable get() = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium)

/** A line under a label: `text-xs leading-snug` in the hint color, 2px below it (`mt-0.5`). */
@Composable
internal fun SettingsNote(text: String, modifier: Modifier = Modifier) {
    Text(
        text = text,
        style = MaterialTheme.typography.bodySmall.copy(lineHeight = 16.5.sp),
        color = MaterialTheme.hapi.hint,
        modifier = modifier.padding(top = 2.dp),
    )
}

/** The label of a field, with its note under it; 8px below the two (`SettingsFieldLabel`, `mb-2`). */
@Composable
internal fun SettingsFieldLabel(label: String, description: String?, modifier: Modifier = Modifier) {
    Column(modifier.padding(bottom = 8.dp)) {
        Text(text = label, style = SettingsLabelStyle, color = MaterialTheme.hapiTokens.fg)
        if (description != null) SettingsNote(description)
    }
}

/**
 * One row of a card: at least 48px tall, 12px of padding, 12px between its
 * parts (`min-h-12 … gap-3 px-3 py-3`). [label] leads; [description] sits
 * under it; [value] (at most 45% of the row, one line) and [trailing] end it.
 * A row that does nothing has no ripple; a disabled one is at half strength.
 */
@Composable
internal fun SettingsRow(
    label: String,
    modifier: Modifier = Modifier,
    description: String? = null,
    value: String? = null,
    enabled: Boolean = true,
    onClick: (() -> Unit)? = null,
    trailing: (@Composable () -> Unit)? = null,
) {
    val tokens = MaterialTheme.hapiTokens
    BoxWithConstraints(
        modifier = modifier
            .fillMaxWidth()
            .let { if (onClick != null) it.clickable(enabled = enabled, role = Role.Button, onClick = onClick) else it }
            .let { if (enabled) it else it.alpha(0.5f) },
    ) {
        val rowWidth = maxWidth
        Row(
            modifier = Modifier.heightIn(min = 48.dp).padding(12.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Column(Modifier.weight(1f)) {
                Text(text = label, style = SettingsLabelStyle, color = tokens.fg)
                if (description != null) SettingsNote(description)
            }
            if (value != null) {
                // `max-w-[45%]`: of the row inside its 12px of padding.
                Text(
                    text = value,
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.hapi.hint,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.widthIn(max = (rowWidth - 24.dp) * 0.45f),
                )
            }
            trailing?.invoke()
        }
    }
}

/** A row that opens something (`SettingsLinkRow`): its [value] in the hint color, then a 16px chevron. */
@Composable
internal fun SettingsLinkRow(
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    description: String? = null,
    value: String? = null,
) {
    SettingsRow(
        label = label,
        modifier = modifier,
        description = description,
        value = value,
        onClick = onClick,
        trailing = {
            Icon(imageVector = HapiIcons.Chevron, contentDescription = null, tint = MaterialTheme.hapi.hint, modifier = Modifier.size(16.dp))
        },
    )
}

/**
 * A row with the web's switch at its end (`SettingsSwitch`). The web wraps the
 * checkbox in its `<label>`, so the name and the control are one target and a
 * tap anywhere on the label flips it; here the whole row is that target — one
 * `toggleable` node that merges its descendants, which TalkBack reads as
 * "name (and the note under it), switch, on/off" and activates on a tap. The
 * thumb at the end keeps its look but is hidden from accessibility: the row
 * already says everything it would say.
 */
@Composable
internal fun SettingsSwitchRow(
    label: String,
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit,
    modifier: Modifier = Modifier,
    description: String? = null,
    enabled: Boolean = true,
) {
    SettingsRow(
        label = label,
        modifier = modifier.toggleable(
            value = checked,
            enabled = enabled,
            role = Role.Switch,
            onValueChange = onCheckedChange,
        ),
        description = description,
        enabled = enabled,
        trailing = {
            HapiSwitch(
                checked = checked,
                onCheckedChange = onCheckedChange,
                enabled = enabled,
                modifier = Modifier.semantics { hideFromAccessibility() },
            )
        },
    )
}

/**
 * One option of a [SettingsChoiceGroup]: what it hands back, its label, a
 * line under the label, and — for a color theme — the [ChoiceSwatch] the web
 * paints in front of the name (`ColorThemeOption`).
 */
internal data class SettingsChoice<T>(
    val value: T,
    val label: String,
    val description: String? = null,
    val swatch: ChoiceSwatch? = null,
    /** A 12px round color dot in front of the name (the chat surface colors). */
    val dot: Color? = null,
)

/**
 * The width a four-column group needs before it draws four cells instead of
 * two: the web's `sm` breakpoint (`grid-cols-2 sm:grid-cols-4`, 640px of
 * viewport). It is checked against the group's own width rather than the
 * window's, so the detail pane of a two-pane tablet — a 720px column — decides
 * it the same way the web's column does.
 */
internal val SettingsChoiceWideMinWidth = 640.dp

/**
 * How many cells a row of a [columns]-wide [SettingsChoiceGroup] holds in
 * [availableWidth]: the web draws a four-column group as `grid-cols-2
 * sm:grid-cols-4` — two cells on a phone, four once the column is wide enough
 * — and every other count as stated (`grid-cols-3`, `grid-cols-5`,
 * `grid-cols-6`).
 */
internal fun settingsChoiceColumns(columns: Int, availableWidth: Dp): Int = when {
    columns != 4 -> columns
    availableWidth >= SettingsChoiceWideMinWidth -> 4
    else -> 2
}

/**
 * A one-of-N choice under its label (`SettingsChoiceGroup`): a grid [columns]
 * wide with 8px gaps, its cells at least 38px tall with 8px of padding and a
 * 1px border, the option at 14/20 medium. The chosen one takes the link
 * color for its border and text over the subtle background. Six columns
 * (the font sizes) make do with 12px text and hairline gaps.
 *
 * A four-column group is the web's `grid-cols-2 sm:grid-cols-4`: it reads the
 * width it is given ([BoxWithConstraints]) and draws two cells to a row on a
 * phone, four once the column is 640px wide — see [settingsChoiceColumns].
 * Whatever the count, the cells fill their row equally, a short last row keeps
 * the columns (its empty places are plain spacers — no focus, no semantics),
 * and the cells stay in the options' order.
 *
 * TalkBack: the web's `role="radiogroup" aria-label={label}` is a
 * [selectableGroup] named after [label], its cells radio buttons in one
 * collection — so a cell is read as "chosen, n of m" and the arrow keys walk
 * the grid in reading order while Enter/Space picks. The collection is the
 * options' own list — one row of `options.size`, each cell numbered by its
 * place in reading order — so the width that decides the visual count cannot
 * stale the count a reader announces.
 */
@Composable
internal fun <T> SettingsChoiceGroup(
    label: String,
    options: List<SettingsChoice<T>>,
    selected: T,
    onSelect: (T) -> Unit,
    modifier: Modifier = Modifier,
    description: String? = null,
    columns: Int = 2,
    showLabel: Boolean = true,
) {
    val compact = columns == 6
    Column(modifier.padding(horizontal = if (compact) 4.dp else 12.dp, vertical = 12.dp)) {
        if (showLabel) SettingsFieldLabel(label, description)
        BoxWithConstraints(Modifier.fillMaxWidth()) {
            SettingsChoiceGrid(
                label = label,
                options = options,
                selected = selected,
                onSelect = onSelect,
                columns = settingsChoiceColumns(columns, maxWidth),
                compact = compact,
            )
        }
    }
}

/**
 * The cells of a [SettingsChoiceGroup], [columns] to a row: one [Row] per row
 * of equal-weight cells, a short last row padded out with empty spacers so its
 * cells keep the width the full rows have. The spacers carry neither focus nor
 * semantics, so the last row adds no target nobody can pick.
 */
@Composable
private fun <T> SettingsChoiceGrid(
    label: String,
    options: List<SettingsChoice<T>>,
    selected: T,
    onSelect: (T) -> Unit,
    columns: Int,
    compact: Boolean,
) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .selectableGroup()
            .semantics {
                // The group's name, and the count every cell is read against:
                // one collection of `options.size`, in reading order.
                contentDescription = label
                collectionInfo = CollectionInfo(rowCount = 1, columnCount = options.size)
            },
    ) {
        options.chunked(columns).forEachIndexed { index, row ->
            if (index > 0) Spacer(Modifier.height(if (compact) 1.dp else 8.dp))
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(if (compact) 1.dp else 8.dp)) {
                row.forEachIndexed { column, option ->
                    SettingsChoiceCell(
                        text = option.label,
                        note = option.description,
                        swatch = option.swatch,
                        dot = option.dot,
                        selected = option.value == selected,
                        onClick = { onSelect(option.value) },
                        compact = compact,
                        // The place in the whole grid, in reading order — the
                        // same number however many columns the width allows.
                        index = index * columns + column,
                        modifier = Modifier.weight(1f),
                    )
                }
                // The grid keeps its columns when the last row is short.
                repeat(columns - row.size) { Spacer(Modifier.weight(1f)) }
            }
        }
    }
}

@Composable
private fun SettingsChoiceCell(
    text: String,
    selected: Boolean,
    onClick: () -> Unit,
    compact: Boolean,
    modifier: Modifier = Modifier,
    note: String? = null,
    swatch: ChoiceSwatch? = null,
    dot: Color? = null,
    /** This cell's place in the group, from 0 — what TalkBack numbers it by. */
    index: Int = 0,
) {
    val tokens = MaterialTheme.hapiTokens
    val shape = RoundedCornerShape(8.dp)
    // With a swatch or a dot the cell reads from the left (`text-left`); otherwise it is centered.
    Column(
        modifier = modifier
            .heightIn(min = 38.dp)
            .clip(shape)
            .background(if (selected) tokens.subtleBg else Color.Transparent)
            .border(1.dp, if (selected) tokens.link else tokens.border, shape)
            .selectable(selected = selected, role = Role.RadioButton, onClick = onClick)
            // The border is 1px of the web's cell, inside its padding.
            .padding(1.dp)
            .padding(horizontal = if (compact) 0.dp else 8.dp, vertical = 8.dp)
            .semantics(mergeDescendants = true) {
                // The group counts its cells: "n of m" as the web's radiogroup does.
                collectionItemInfo = CollectionItemInfo(rowIndex = 0, rowSpan = 1, columnIndex = index, columnSpan = 1)
            },
        horizontalAlignment = if (swatch != null || dot != null) Alignment.Start else Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            if (swatch != null) SettingsSwatch(swatch)
            // web `ChatSurfaceColorControl`: `h-3 w-3 shrink-0 rounded-full`.
            if (dot != null) Box(Modifier.size(12.dp).clip(CircleShape).background(dot))
            Text(
                text = text,
                style = if (compact) MaterialTheme.typography.bodySmall else MaterialTheme.typography.bodyMedium,
                fontWeight = FontWeight.Medium,
                color = if (selected) tokens.link else tokens.fg,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                textAlign = TextAlign.Center,
            )
        }
        if (note != null) SettingsNote(note)
    }
}

/**
 * A color theme as the web shows it (`ColorThemeOption`): a 28px square with
 * 6px corners and a hairline, its left half the theme's light canvas and its
 * right half its dark one, the accent as a 4px pill 4px above the bottom edge.
 */
@Composable
private fun SettingsSwatch(swatch: ChoiceSwatch, modifier: Modifier = Modifier) {
    val shape = RoundedCornerShape(6.dp)
    Box(
        modifier = modifier
            .size(28.dp)
            .clip(shape)
            .background(swatch.startColor)
            .border(1.dp, MaterialTheme.hapiTokens.border, shape),
    ) {
        Box(Modifier.align(Alignment.CenterEnd).fillMaxHeight().fillMaxWidth(0.5f).background(swatch.endColor))
        swatch.accentColor?.let { accent ->
            Box(
                Modifier
                    .align(Alignment.BottomCenter)
                    .padding(horizontal = 4.dp, vertical = 4.dp)
                    .fillMaxWidth()
                    .height(4.dp)
                    .clip(CircleShape)
                    .background(accent),
            )
        }
    }
}

/**
 * The web's number control (the session preview limit row): a 36px box with
 * an 8px radius and a hairline — a 32px minus button, the number in a 56px
 * field, a 32px plus button. It is a row's trailing part; a number typed in
 * counts once the field is left, clamped to [min]..[max].
 */
@Composable
internal fun SettingsStepper(
    value: Int,
    onValueChange: (Int) -> Unit,
    min: Int,
    max: Int,
    decreaseLabel: String,
    increaseLabel: String,
    fieldLabel: String,
    modifier: Modifier = Modifier,
) {
    val tokens = MaterialTheme.hapiTokens
    var draft by remember(value) { mutableStateOf(value.toString()) }
    fun commit() {
        val typed = draft.toIntOrNull()
        if (typed != null && typed != value) onValueChange(typed.coerceIn(min, max)) else draft = value.toString()
    }
    Row(
        modifier = modifier
            .height(36.dp)
            .clip(RoundedCornerShape(8.dp))
            .background(tokens.bg)
            .border(1.dp, tokens.border, RoundedCornerShape(8.dp))
            .padding(1.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        SettingsStepButton(HapiIcons.Minus, decreaseLabel, enabled = value > min, onClick = { onValueChange(value - 1) })
        BasicTextField(
            value = draft,
            onValueChange = { typed -> draft = typed.filter { it.isDigit() }.take(6) },
            textStyle = MaterialTheme.typography.bodyMedium.copy(color = tokens.fg, textAlign = TextAlign.Center),
            singleLine = true,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number, imeAction = ImeAction.Done),
            cursorBrush = SolidColor(tokens.link),
            modifier = Modifier
                .width(56.dp)
                .height(32.dp)
                .onFocusChanged { if (!it.isFocused) commit() }
                .semantics { contentDescription = fieldLabel },
            decorationBox = { inner -> Box(contentAlignment = Alignment.Center) { inner() } },
        )
        SettingsStepButton(HapiIcons.Plus, increaseLabel, enabled = value < max, onClick = { onValueChange(value + 1) })
    }
}

@Composable
private fun SettingsStepButton(icon: ImageVector, label: String, enabled: Boolean, onClick: () -> Unit) {
    val tint = MaterialTheme.hapiTokens.fg.let { if (enabled) it else it.copy(alpha = 0.38f) }
    Box(
        modifier = Modifier
            .size(32.dp)
            .clip(CircleShape)
            .clickable(enabled = enabled, onClick = onClick)
            .semantics { contentDescription = label },
        contentAlignment = Alignment.Center,
    ) {
        Icon(imageVector = icon, contentDescription = null, tint = tint, modifier = Modifier.size(16.dp))
    }
}

/**
 * Where a key moves a one-of-N group built out of `<button role="radio">`-like
 * options (the web's `useRovingRadioGroup`): Right/Down to the next, Left/Up to
 * the previous, both wrapping at the ends, Home to the first and End to the
 * last. Every other key — and an empty group — is `null`: the option's own key
 * handling (Enter/Space picking it) is not in the way.
 *
 * Pure, so a JVM test pins the walk without a Compose runtime (P6w).
 */
internal fun settingsRovingTarget(index: Int, count: Int, key: Key): Int? {
    if (count <= 0) return null
    return when (key) {
        Key.DirectionRight, Key.DirectionDown -> (index + 1).mod(count)
        Key.DirectionLeft, Key.DirectionUp -> (index - 1).mod(count)
        Key.MoveHome -> 0
        Key.MoveEnd -> count - 1
        else -> null
    }
}

/**
 * The focus requesters of a roving group of [count] options: one per option, so
 * a move can put the keyboard where the selection went (web: the group's
 * `nodesRef` + `.focus()`), and so the group can hand focus to its chosen
 * option when it is reached from outside.
 */
@Composable
internal fun rememberSettingsRovingFocus(count: Int): List<FocusRequester> =
    remember(count) { List(count) { FocusRequester() } }

/**
 * A key pressed on the [index]-th option of a roving one-of-N group: picks what
 * it moves to and answers which option that is — `null` when the key is not the
 * group's (Enter, Tab, a letter), which the option's own handling keeps.
 *
 * Pure, and the whole of the modifier's decision: [settingsRovingOption] is this
 * plus the focus request, so a JVM test covers the walk *and* the selection
 * following it without a Compose input system.
 */
internal fun settingsRovingMove(index: Int, count: Int, key: Key, onPick: (Int) -> Unit): Int? {
    val target = settingsRovingTarget(index, count, key) ?: return null
    if (target != index) onPick(target)
    return target
}

/**
 * One option of a roving one-of-N group: the [index]-th of [count], a radio
 * button of a [selectableGroup] that answers the arrow keys, Home and End by
 * moving both the selection and the focus (web `getItemProps` + `onKeyDown`).
 *
 * The option is still selected and picked by the plain [selectable] the caller
 * lays down after this, so a tap, a TalkBack action and Enter/Space all work as
 * they did; this adds the roving keyboard behaviour and nothing else.
 */
internal fun Modifier.settingsRovingOption(
    index: Int,
    count: Int,
    focusRequesters: List<FocusRequester>,
    onPick: (Int) -> Unit,
): Modifier = this
    .focusRequester(focusRequesters[index])
    .onKeyEvent { event ->
        if (event.type != KeyEventType.KeyDown) return@onKeyEvent false
        val target = settingsRovingMove(index, count, event.key, onPick) ?: return@onKeyEvent false
        // The focus goes where the selection went, so the next key lands there.
        focusRequesters[target].requestFocus()
        true
    }
