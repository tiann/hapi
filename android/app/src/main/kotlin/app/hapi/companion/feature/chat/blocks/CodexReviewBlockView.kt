@file:OptIn(ExperimentalLayoutApi::class)

package app.hapi.companion.feature.chat.blocks

import androidx.compose.foundation.border
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import app.hapi.companion.ui.components.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.R
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.companion.ui.theme.HapiTypography
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.protocol.chat.CodexReview
import app.hapi.protocol.chat.CodexReviewBlock
import app.hapi.protocol.chat.CodexReviewFinding
import kotlin.math.roundToInt

/**
 * Codex `/review` verdict card (web `CodexReviewCard`): a bordered card on the
 * subtle background — a header row with "Codex review" and, when the review
 * has them, badges for the verdict and the confidence; under a divider, the
 * explanation as plain text, "N findings" and every finding as its own white
 * card (priority badge, title, body, location and confidence).
 */
@Composable
fun CodexReviewBlockView(block: CodexReviewBlock, modifier: Modifier = Modifier) {
    val review = block.review
    val tokens = MaterialTheme.hapiTokens
    // `my-1` in a message that is `px-1` wide: 4px above and below the card,
    // and nothing at its sides — the message's own 4px are the row's. (A
    // border takes a pixel of its box, as a CSS border does.)
    val shape = RoundedCornerShape(8.dp)
    Surface(
        shape = shape,
        color = tokens.subtleBg,
        modifier = modifier
            .fillMaxWidth()
            .padding(vertical = 4.dp)
            .border(1.dp, tokens.border, shape)
            .testTag("review-card-${block.id}"),
    ) {
        Box(Modifier.padding(1.dp)) {
        Column {
            ReviewHeader(
                title = stringResource(R.string.chat_review_title),
                verdict = review.overallCorrectness?.takeIf { it.isNotBlank() },
                confidence = formatPercent(review.overallConfidenceScore),
            )
            Column(Modifier.fillMaxWidth().padding(12.dp)) {
                review.overallExplanation?.takeIf { it.isNotBlank() }?.let { explanation ->
                    Text(
                        text = explanation,
                        style = MaterialTheme.typography.bodyMedium.copy(lineHeight = 24.sp),
                        color = MaterialTheme.colorScheme.onSurface,
                    )
                }
                val findingCount = review.findings.size
                if (findingCount > 0) {
                    Text(
                        text = if (findingCount == 1) stringResource(R.string.chat_review_findings_one)
                        else stringResource(R.string.chat_review_findings_many, findingCount),
                        style = HapiTypography.wholeLines(HapiTypography.caption.copy(fontWeight = FontWeight.Medium)),
                        color = MaterialTheme.hapi.hint,
                        modifier = Modifier.padding(top = if (review.overallExplanation.isNullOrBlank()) 0.dp else 12.dp),
                    )
                    Column(Modifier.padding(top = 8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        review.findings.forEach { FindingItem(it) }
                    }
                }
            }
        }
        }
    }
}

/**
 * The header (`flex flex-wrap items-center gap-2 border-b px-3 py-2`): the
 * title takes what the badges leave; when it would not fit beside them it has
 * the row to itself and the badges wrap under it.
 */
@Composable
private fun ReviewHeader(title: String, verdict: String?, confidence: String?) {
    val tokens = MaterialTheme.hapiTokens
    Layout(
        modifier = Modifier.fillMaxWidth(),
        content = {
            Text(
                text = title,
                style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.SemiBold),
                color = MaterialTheme.colorScheme.onSurface,
            )
            verdict?.let { ReviewBadge(it, tokens.bg, MaterialTheme.colorScheme.onSurface, tokens.border) }
            confidence?.let { ReviewBadge(it, tokens.bg, MaterialTheme.hapi.hint, tokens.border) }
        },
    ) { measurables, constraints ->
        val gap = 8.dp.roundToPx()
        val padH = 12.dp.roundToPx()
        val padV = 8.dp.roundToPx()
        val width = constraints.maxWidth - padH * 2
        val title = measurables[0]
        val badges = measurables.drop(1)
        val badgesWidth = badges.sumOf { it.maxIntrinsicWidth(Constraints.Infinity) } + gap * badges.size
        val beside = title.maxIntrinsicWidth(Constraints.Infinity) + badgesWidth <= width
        val loose = Constraints(minWidth = 0, maxWidth = width, minHeight = 0, maxHeight = constraints.maxHeight)
        val titleWidth = if (beside) width - badgesWidth else width
        val titlePlaceable = title.measure(loose.copy(minWidth = titleWidth, maxWidth = titleWidth))
        val badgePlaceables = badges.map { it.measure(loose) }
        val badgesHeight = badgePlaceables.maxOfOrNull { it.height } ?: 0
        val titleHeight = titlePlaceable.height
        // `items-center`: the shorter of the title and the badges sits in the middle of the row.
        val rowHeight = maxOf(titleHeight, badgesHeight)
        val height = padV * 2 + rowHeight + if (beside) 0 else gap + badgesHeight
        layout(constraints.maxWidth, height) {
            titlePlaceable.place(padH, padV + (rowHeight - titleHeight) / 2)
            var x = padH + if (beside) width - badgesWidth + gap else 0
            val underTitle = padV + titleHeight + gap
            for (p in badgePlaceables) {
                p.place(x, if (beside) padV + (rowHeight - p.height) / 2 else underTitle)
                x += p.width + gap
            }
        }
    }
    HorizontalDivider(color = MaterialTheme.hapi.divider, modifier = Modifier.fillMaxWidth())
}

/**
 * `rounded-md border px-1.5 py-0.5 text-[11px] font-medium leading-4`: the
 * border takes a pixel of the box, so 3px and 7px of padding inside it.
 */
@Composable
private fun ReviewBadge(text: String, container: Color, content: Color, border: Color) {
    Text(
        text = text,
        style = MaterialTheme.typography.bodySmall.copy(fontSize = 11.sp),
        color = content,
        maxLines = 1,
        modifier = Modifier
            .clip(RoundedCornerShape(6.dp))
            .background(container)
            .border(1.dp, border, RoundedCornerShape(6.dp))
            .padding(horizontal = 7.dp, vertical = 3.dp),
    )
}

/** One finding: `rounded-lg border bg-[app-bg] p-3`. */
@Composable
private fun FindingItem(finding: CodexReviewFinding) {
    val tokens = MaterialTheme.hapiTokens
    val onSurface = MaterialTheme.colorScheme.onSurface
    val hint = MaterialTheme.hapi.hint
    val shape = RoundedCornerShape(8.dp)
    Surface(
        shape = shape,
        color = tokens.bg,
        modifier = Modifier.fillMaxWidth().border(1.dp, tokens.border, shape).padding(1.dp),
    ) {
        Column(Modifier.padding(12.dp).testTag("review-finding")) {
            Row(verticalAlignment = Alignment.Top, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                finding.priority?.let { priority ->
                    val (container, content, border) = when (priority.roundToInt()) {
                        0, 1 -> Triple(tokens.badgeErrorBg, tokens.badgeErrorText, tokens.badgeErrorBorder)
                        2 -> Triple(tokens.badgeWarningBg, tokens.badgeWarningText, tokens.badgeWarningBorder)
                        else -> Triple(tokens.subtleBg, hint, tokens.border)
                    }
                    ReviewBadge("P${priority.roundToInt()}", container, content, border)
                }
                Text(
                    text = finding.title,
                    style = MaterialTheme.typography.bodyMedium.copy(lineHeight = 24.sp, fontWeight = FontWeight.SemiBold),
                    color = onSurface,
                    modifier = Modifier.weight(1f),
                )
            }
            Text(
                text = finding.body,
                style = MaterialTheme.typography.bodyMedium.copy(lineHeight = 24.sp),
                color = onSurface,
                modifier = Modifier.padding(top = 8.dp),
            )
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(12.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
                modifier = Modifier.padding(top = 8.dp),
            ) {
                // `mt-2 flex flex-wrap gap-x-3 gap-y-1 text-xs leading-5 text-[hint]`: 12/20 lines.
                Text(
                    text = formatLocation(finding) ?: stringResource(R.string.chat_review_location_missing),
                    style = HapiTypography.wholeLines(HapiTypography.code.copy(fontSize = 12.sp, lineHeight = 20.sp)),
                    color = hint,
                )
                formatPercent(finding.confidenceScore)?.let {
                    Text(
                        text = stringResource(R.string.chat_review_confidence, it),
                        style = HapiTypography.wholeLines(HapiTypography.caption.copy(lineHeight = 20.sp)),
                        color = hint,
                    )
                }
            }
        }
    }
}

private fun formatPercent(value: Double?): String? {
    if (value == null || !value.isFinite()) return null
    return "${(value * 100).roundToInt()}%"
}

private fun formatLocation(finding: CodexReviewFinding): String? {
    val filePath = finding.filePath ?: return null
    val start = finding.lineStart?.roundToInt() ?: return filePath
    val end = finding.lineEnd?.roundToInt()
    return if (end != null && end != start) "$filePath:$start-$end" else "$filePath:$start"
}

@Preview(showBackground = true)
@Composable
private fun CodexReviewBlockPreview() {
    HapiTheme {
        Surface {
            CodexReviewBlockView(
                CodexReviewBlock(
                    id = "cr1",
                    localId = null,
                    createdAt = 0,
                    invokedAt = null,
                    review = CodexReview(
                        findings = listOf(
                            CodexReviewFinding(
                                title = "Cursor pair can split",
                                body = "beforeSeq is sent without beforeAt when the snapshot is stale.",
                                priority = 1.0,
                                confidenceScore = 0.9,
                                filePath = "web/src/lib/message-window-store.ts",
                                lineStart = 210.0,
                                lineEnd = 218.0,
                            ),
                        ),
                        overallCorrectness = "patch is incorrect",
                        overallExplanation = "One blocking issue in the pagination cursor handling.",
                        overallConfidenceScore = 0.82,
                    ),
                    meta = null,
                ),
                modifier = Modifier.padding(12.dp),
            )
        }
    }
}
