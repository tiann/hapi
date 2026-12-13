package app.hapi.companion.feature.chat

import app.hapi.companion.feature.newsession.FlavorModelOptions
import app.hapi.protocol.catalog.ClaudeModels
import app.hapi.protocol.catalog.Flavors
import app.hapi.protocol.catalog.ModelCatalog

/**
 * The one item the header's second line shows after the agent (web
 * `mobileSecondary` in `SessionHeader.tsx`): which it is, its text before any
 * field label — or, for the three times, the moment itself, formatted when it
 * is drawn.
 */
data class HeaderSecondary(
    val kind: Kind,
    val value: String? = null,
    val at: Long? = null,
) {
    /** In the web's phone order (`MOBILE_SECONDARY_PRIORITY`). */
    enum class Kind {
        PROJECT, MACHINE, LAST_ACTIVE, MODEL, REASONING, FAST_MODE, CREATED_AT, UPDATED_AT, WORKTREE,
    }
}

/** Web `selectMobileSessionHeaderSecondary`: the first item present in the web's order. */
internal fun selectHeaderSecondary(available: List<HeaderSecondary>): HeaderSecondary? =
    HeaderSecondary.Kind.entries.firstNotNullOfOrNull { kind -> available.firstOrNull { it.kind == kind } }

/**
 * The width from which the header stops being the web's phone header and shows
 * its whole metadata row instead of the one item the phone picks
 * (web `SessionHeader`'s `sm:` breakpoint): a tablet, a folded-open device or
 * a landscape phone has the room for it. Below it the phone rule stands.
 */
internal const val HEADER_WIDE_MIN_DP = 600f

/**
 * The header's whole metadata row, in the web's order and one item per kind —
 * what a wide screen shows under the title (the narrow one keeps
 * [selectHeaderSecondary]'s single item).
 */
internal fun selectHeaderSecondaryRow(available: List<HeaderSecondary>): List<HeaderSecondary> =
    HeaderSecondary.Kind.entries.mapNotNull { kind -> available.firstOrNull { it.kind == kind } }

/**
 * What the title's metadata line shows at [widthDp]: the whole row from
 * [HEADER_WIDE_MIN_DP] on, the phone's one item below it. Nothing known is
 * nothing drawn on either.
 */
internal fun headerSecondaryForWidth(available: List<HeaderSecondary>, widthDp: Float): List<HeaderSecondary> =
    if (widthDp >= HEADER_WIDE_MIN_DP) selectHeaderSecondaryRow(available)
    else listOfNotNull(selectHeaderSecondary(available))

/**
 * How far the transcript has to move to keep the row the reader is on where it
 * is when the header's own height changed by [oldHeightPx] → [newHeightPx]
 * (a wide header's wrapping metadata line is taller than the narrow one's).
 *
 * A reader at the tail follows it, so nothing is compensated: the correction
 * would fight the follow. Anyone else keeps their place, so the shrink/growth
 * is taken out of the scroll — never out of the thread's own 12dp of padding,
 * which is the same whatever the header does.
 */
internal fun headerGrowthCompensation(oldHeightPx: Int, newHeightPx: Int, followsTail: Boolean): Float {
    if (followsTail || oldHeightPx <= 0 || newHeightPx <= 0) return 0f
    return (newHeightPx - oldHeightPx).toFloat()
}

/**
 * The thread's own vertical content padding (web `p-3`): 12dp, whatever the
 * header above it measures. The header's height moves the viewport's top, not
 * this inset — a wide header must not eat the first row's breathing room.
 */
internal const val TRANSCRIPT_VERTICAL_PADDING_DP = 12

/**
 * Web `getSessionModelLabel`'s text: the model a stored value names — never
 * what only says where it runs. A dsh session stores its model as dsh's own
 * `(route, model)` pair and a Claude session sits on a catalog value
 * (`src_…:model`) until its process claims it, so the name is taken out first
 * (`sessionModelName`, web `sessionModelLabel.ts`) and only then looked up for
 * a friendly label; the raw encoding is what the header must not show.
 */
internal fun sessionModelLabel(model: String?): String? {
    val explicit = model?.trim().orEmpty()
    if (explicit.isEmpty()) return null
    val name = ModelCatalog.sessionModelName(explicit)
    return FlavorModelOptions.agyModelLabel(name) ?: ClaudeModels.label(name) ?: name
}

/**
 * Web `getReasoningEffortForFlavor`: the flavors that publish `modelReasoningEffort`
 * (Codex, OpenCode, DSH, Hermes) read that, the others with an effort axis read `effort`.
 */
internal fun headerReasoningEffort(flavor: String?, modelReasoningEffort: String?, effort: String?): String? = when (flavor) {
    "codex", "opencode", "dsh", "hermes" -> modelReasoningEffort?.trim()?.takeIf { it.isNotEmpty() }
    else -> effort?.trim()?.takeIf { it.isNotEmpty() && Flavors.supportsEffort(flavor) }
}

/** Web `formatReasoningLabel`: the level in lower case (`default` when unset), "effort" in front while labels are shown. */
internal fun reasoningLabel(effort: String?, showLabels: Boolean): String {
    val value = effort?.trim()?.lowercase().takeUnless { it.isNullOrEmpty() || it == "default" } ?: "default"
    return if (showLabels) "effort $value" else value
}
