package app.hapi.companion.feature.chat

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.ui.components.HapiButton
import app.hapi.companion.ui.components.HapiButtonSize
import app.hapi.companion.ui.components.HapiButtonVariant
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens

/**
 * The hub's notes on the session's model, under the header's other notices
 * (web `ModelFallbackNotice`): each record its own card, the stale plan first.
 * A card is the app's warning badge grown to a notice — the same ground, hairline
 * and text color — with a title, the body in the hint color, and a small outlined
 * word that closes it for that record.
 */
@Composable
internal fun ModelNotesBanner(
    notes: ModelNotes,
    onClosePlanStale: () -> Unit,
    onCloseFallback: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val context = androidx.compose.ui.platform.LocalContext.current
    Column(
        modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp),
    ) {
        notes.planStale?.let { note ->
            val words = planStaleWords(context, note)
            ModelNoteCard(words, tag = "chat-model-plan-stale-note", onClose = onClosePlanStale)
        }
        notes.fallback?.let { note ->
            val words = fallbackWords(context, note, notes.gateways)
            ModelNoteCard(words, tag = "chat-model-fallback-note", onClose = onCloseFallback)
        }
    }
}

/** One note: 6px corners, a hairline that is part of the padding, 12 around; the warning sign, then the words and the close. */
@Composable
private fun ModelNoteCard(words: ModelNoteWords, tag: String, onClose: () -> Unit, modifier: Modifier = Modifier) {
    val tokens = MaterialTheme.hapiTokens
    val shape = RoundedCornerShape(6.dp)
    Row(
        modifier
            .fillMaxWidth()
            .padding(top = 12.dp)
            .clip(shape)
            .background(tokens.badgeWarningBg)
            .border(1.dp, tokens.badgeWarningBorder, shape)
            .padding(start = 13.dp, end = 13.dp, bottom = 13.dp, top = 13.dp)
            .testTag(tag),
    ) {
        Text(
            text = "\u26A0",
            style = MaterialTheme.typography.bodySmall,
            color = tokens.badgeWarningText,
            modifier = Modifier.padding(top = 2.dp, end = 12.dp),
        )
        Column(Modifier.weight(1f)) {
            Text(
                text = words.title,
                style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.SemiBold),
                color = tokens.badgeWarningText,
            )
            Text(
                text = words.body,
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.hapi.hint,
                modifier = Modifier.padding(top = 2.dp),
            )
            HapiButton(
                label = stringResource(R.string.model_catalog_notice_dismiss),
                onClick = onClose,
                variant = HapiButtonVariant.Outline,
                size = HapiButtonSize.Small,
                modifier = Modifier.padding(top = 8.dp),
            )
        }
    }
}
