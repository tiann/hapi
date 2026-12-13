package app.hapi.companion.feature.sessions

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.R
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.protocol.wire.DEFAULT_PR_CHIP_DISPLAY
import app.hapi.protocol.wire.GithubPrExternalRef
import app.hapi.protocol.wire.PrChipDisplayProfile
import app.hapi.protocol.wire.ResolvedPrChipDisplay
import app.hapi.protocol.wire.formatGithubPrChipLabel
import app.hapi.protocol.wire.getPrimaryGithubPrRef
import app.hapi.protocol.wire.mergePrChipDisplayProfile
import app.hapi.protocol.wire.resolveGithubPrChipDisplay

data class LinkedPrMenuInfo(
    val glyph: String,
    val detail: String,
    val href: String,
)

@Composable
private fun localizedPrStatusLabel(label: String?): String? {
    val res = when (label) {
        "merged" -> R.string.sessions_pr_status_merged
        "closed" -> R.string.sessions_pr_status_closed
        "draft" -> R.string.sessions_pr_status_draft
        "checks failed" -> R.string.sessions_pr_status_checks_failed
        "conflicts" -> R.string.sessions_pr_status_conflicts
        "merge blocked" -> R.string.sessions_pr_status_merge_blocked
        "checks running" -> R.string.sessions_pr_status_checks_running
        "unstable" -> R.string.sessions_pr_status_unstable
        "behind base" -> R.string.sessions_pr_status_behind_base
        "ready to merge" -> R.string.sessions_pr_status_ready_to_merge
        "mergeable" -> R.string.sessions_pr_status_mergeable
        "checks passed" -> R.string.sessions_pr_status_checks_passed
        else -> null
    }
    return res?.let { stringResource(it) } ?: label
}

@Composable
fun linkedPrMenuInfo(
    refs: List<GithubPrExternalRef>?,
    profileOverrides: PrChipDisplayProfile?,
    nowMs: Long = System.currentTimeMillis(),
): LinkedPrMenuInfo? {
    val primary = getPrimaryGithubPrRef(refs) ?: return null
    val profile = mergePrChipDisplayProfile(profileOverrides)
    val display = resolveGithubPrChipDisplay(primary, profile, nowMs)
    val glyph = formatGithubPrChipLabel(primary, display)
    val identity = "${primary.repo}#${primary.number}"
    val detail = if (!display.hasSnapshot) {
        identity
    } else {
        val checked = primary.statusCheckedAt?.let { at ->
            " · ${stringResource(R.string.sessions_pr_checked, relativeTimeLabel(nowMs, at))}"
        }.orEmpty()
        val staleNote = if (display.stale) " · ${stringResource(R.string.sessions_pr_stale)}" else ""
        val shown = localizedPrStatusLabel(display.label)
            ?: display.label
            ?: primary.estateCode
            ?: stringResource(R.string.sessions_pr_linked)
        val action = if (!display.stale && !display.action.isNullOrBlank()) " — ${display.action}" else ""
        "$identity · $shown$checked$staleNote$action"
    }
    return LinkedPrMenuInfo(glyph = glyph, detail = detail, href = primary.url)
}

@Composable
private fun prToneColors(tone: String?): Pair<Color, Color> {
    val tokens = MaterialTheme.hapiTokens
    val hint = MaterialTheme.hapi.hint
    val dark = tokens.isDark
    return when (tone) {
        "ok" -> Color(0x6610B981) to if (dark) Color(0xFF6EE7B7) else Color(0xFF047857)
        "needs_work" -> Color(0x80F59E0B) to if (dark) Color(0xFFFDE68A) else Color(0xFF92400E)
        "pending" -> Color(0x660EA5E9) to if (dark) Color(0xFF7DD3FC) else Color(0xFF0369A1)
        "merged" -> Color(0x668B5CF6) to if (dark) Color(0xFFC4B5FD) else Color(0xFF6D28D9)
        "unknown" -> tokens.border to hint
        "muted" -> tokens.border to hint
        else -> tokens.border to tokens.link
    }
}

/**
 * Compact primary GitHub PR chip for session list rows (`SessionPrChip.tsx`).
 */
@Composable
fun SessionPrChip(
    refs: List<GithubPrExternalRef>?,
    modifier: Modifier = Modifier,
    profileOverrides: PrChipDisplayProfile? = null,
    nowMs: Long = System.currentTimeMillis(),
) {
    val primary = getPrimaryGithubPrRef(refs) ?: return
    val profile = profileOverrides?.let(::mergePrChipDisplayProfile) ?: DEFAULT_PR_CHIP_DISPLAY
    val display: ResolvedPrChipDisplay = resolveGithubPrChipDisplay(primary, profile, nowMs)
    val glyph = formatGithubPrChipLabel(primary, display)
    val (borderColor, textColor) = prToneColors(display.tone)
    val localizedStatus = localizedPrStatusLabel(display.label)
    val accessibility = if (!localizedStatus.isNullOrBlank()) {
        stringResource(R.string.sessions_pr_chip_with_status, primary.number, localizedStatus)
    } else {
        stringResource(R.string.sessions_pr_chip, primary.number)
    }
    val uriHandler = LocalUriHandler.current
    val shape = RoundedCornerShape(6.dp)
    val borderMod = if (display.tone == "unknown") {
        Modifier.drawBehind {
            val stroke = 1.dp.toPx()
            val dash = 3.dp.toPx()
            val r = 6.dp.toPx()
            drawRoundRect(
                color = borderColor,
                cornerRadius = CornerRadius(r, r),
                style = Stroke(width = stroke, pathEffect = PathEffect.dashPathEffect(floatArrayOf(dash, dash))),
            )
        }
    } else {
        Modifier.border(1.dp, borderColor, shape)
    }

    Box(
        modifier = modifier
            .defaultMinSize(minWidth = 22.dp)
            .clip(shape)
            .background(MaterialTheme.hapiTokens.subtleBg)
            .then(borderMod)
            .clickable(role = Role.Button) { runCatching { uriHandler.openUri(primary.url) } }
            .padding(horizontal = 4.dp, vertical = 2.dp)
            .semantics(mergeDescendants = true) { contentDescription = accessibility }
            .testTag("session-pr-chip"),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = glyph,
            fontSize = 12.sp,
            lineHeight = 12.sp,
            fontWeight = FontWeight.Medium,
            color = textColor,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

/**
 * Linked PR summary header inside session action menus (`SessionActionMenu.tsx:410-432`).
 */
@Composable
fun LinkedPrMenuSection(
    info: LinkedPrMenuInfo,
    onOpen: () -> Unit,
) {
    val uriHandler = LocalUriHandler.current
    val tokens = MaterialTheme.hapiTokens
    val hint = MaterialTheme.hapi.hint
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .testTag("session-action-menu-linked-pr"),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .clickable(role = Role.Button) {
                    runCatching { uriHandler.openUri(info.href) }
                    onOpen()
                }
                .padding(horizontal = 12.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Text(
                text = stringResource(R.string.sessions_menu_linked_pr).uppercase(),
                fontSize = 10.sp,
                lineHeight = 14.sp,
                fontWeight = FontWeight.SemiBold,
                letterSpacing = 0.5.sp,
                color = hint,
            )
            Row(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.Top,
            ) {
                Text(
                    text = info.glyph,
                    fontSize = 14.sp,
                    lineHeight = 18.sp,
                    fontWeight = FontWeight.Medium,
                    color = tokens.link,
                )
                Text(
                    text = info.detail,
                    fontSize = 14.sp,
                    lineHeight = 18.sp,
                    fontWeight = FontWeight.Medium,
                    color = tokens.link,
                    modifier = Modifier.weight(1f),
                )
            }
        }
        HorizontalDivider(color = tokens.border)
    }
}
