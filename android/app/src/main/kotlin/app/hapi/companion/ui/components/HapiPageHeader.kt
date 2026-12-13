package app.hapi.companion.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.R
import app.hapi.companion.ui.theme.hapiTokens

/** How tall a page's title is set: the settings pages' at 18/28, the create form's at 16/24. */
enum class HapiPageTitleSize { Large, Medium }

/**
 * The web's page header, as a phone shows it over a page's own column
 * (`routes/settings/layout.tsx`; the create form's in `router.tsx`): a 56px
 * row with 12px of padding — a 32px round back button with a 20px chevron in
 * the hint colour, then the title 8px after it — over a hairline (`border-b`,
 * `p-3`, `gap-2`). With no [onBack] there is no button and the title starts
 * at the edge.
 */
@Composable
fun HapiPageHeader(
    title: String,
    onBack: (() -> Unit)?,
    modifier: Modifier = Modifier,
    titleSize: HapiPageTitleSize = HapiPageTitleSize.Large,
    tag: String = "hapi-page-header",
) {
    val tokens = MaterialTheme.hapiTokens
    val backLabel = stringResource(R.string.settings_back)
    Column(
        modifier.fillMaxWidth().background(tokens.bg).statusBarsPadding().testTag(tag),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth().height(56.dp).padding(12.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            if (onBack != null) {
                Box(
                    modifier = Modifier
                        .size(32.dp)
                        .clip(CircleShape)
                        .clickable(onClick = onBack)
                        .semantics(mergeDescendants = true) {
                            contentDescription = backLabel
                            role = Role.Button
                        },
                    contentAlignment = Alignment.Center,
                ) {
                    // web `BackIcon`: the row chevron, turned around.
                    Icon(
                        imageVector = HapiIcons.Chevron,
                        contentDescription = null,
                        tint = tokens.hint,
                        modifier = Modifier.size(20.dp).rotate(180f),
                    )
                }
            }
            Text(
                text = title,
                style = when (titleSize) {
                    HapiPageTitleSize.Large -> MaterialTheme.typography.titleMedium.copy(
                        fontSize = 18.sp,
                        lineHeight = 28.sp,
                        fontWeight = FontWeight.SemiBold,
                    )
                    HapiPageTitleSize.Medium -> MaterialTheme.typography.bodyLarge.copy(fontWeight = FontWeight.SemiBold)
                },
                color = tokens.fg,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                // The header is the page's title (`routes/settings/layout.tsx`'s
                // `h1`), so a reader can jump to where the page starts.
                modifier = Modifier.weight(1f).semantics { heading() },
            )
        }
        HorizontalDivider(thickness = 1.dp, color = tokens.border)
    }
}
