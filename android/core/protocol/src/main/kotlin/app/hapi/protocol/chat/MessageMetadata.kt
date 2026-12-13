package app.hapi.protocol.chat

import java.util.Locale
import kotlin.math.abs
import kotlin.math.floor

/**
 * Metadata shown in a per-message details popup: model, token counters,
 * cost, and round timing. Mirrors the label contract of the message
 * metadata footer: every row is a pre-formatted line; an empty list means
 * the message carries no usage signal at all.
 */
data class MessageMetadataInput(
    val durationMs: Double? = null,
    val usage: UsageData? = null,
    val model: String? = null,
    /** Distinct turn count of the surrounding response group (>= 2 = aggregated). */
    val turnCount: Int? = null,
    val roundSummary: RoundSummary? = null,
)

/**
 * The sentence frames of the metadata popup — one per line the builder can
 * render, in the app's own words (web `MessageMetadata.tsx`). This module is
 * pure Kotlin/JVM and holds no Android resources, so the screen hands in its
 * localized table (`res/values-<locale>/strings_p6j_chat.xml`) and the defaults here
 * are the English every other caller and the protocol's own tests see.
 *
 * Placeholders are positional (`%1$s`) because a translation may reorder them.
 */
data class MessageMetadataLabels(
    /** `Duration: 1.2s` */
    val duration: String = "Duration: %1\$s",
    /** `Model: claude-sonnet-4-6` (one distinct model) / `Models: a, b`. */
    val model: String = "Model: %1\$s",
    val models: String = "Models: %1\$s",
    /** A non-standard service tier, in parentheses after the model id. */
    val modelTierSuffix: String = " (%1\$s)",
    /** `Tier: priority` — said alone only while no model is known. */
    val tier: String = "Tier: %1\$s",
    /** One message's counters: `Tokens: 300 total (100 in / 200 out)`. */
    val messageTokens: String = "Tokens: %1\$s total (%2\$s in / %3\$s out)",
    /** `1 turn` / `9 turns`. */
    val turn: String = "%1\$s turn",
    val turns: String = "%1\$s turns",
    /** A whole round's counters: `Tokens: 100.6k (100.1k in · 500 out)`. */
    val roundTokens: String = "Tokens: %1\$s (%2\$s in · %3\$s out)",
    /** `Cached input: 99.9%` — the share of the input served from cache. */
    val cachedInput: String = "Cached input: %1\$s%%",
    /** `Cost: $0.028`. */
    val cost: String = "Cost: %1\$s",
    /** The round's timing line: `Round: 8.2s · 9 turns · 20.0 tok/s`. */
    val round: String = "Round: %1\$s",
    /** `20.0 tok/s` — output tokens over the generation window. */
    val tokensPerSecond: String = "%1\$s tok/s",
    /** `agy`'s total counters, with the input/output/thinking breakdown or alone. */
    val agyTokens: String = "Tokens: %1\$s",
    val agyTokensBreakdown: String = "Tokens: %1\$s (%2\$s)",
    val agyInput: String = "%1\$s in",
    val agyOutput: String = "%1\$s out",
    val agyThinking: String = "%1\$s thinking",
)

/** Web `' · '` — between the facts of one line. */
internal const val METADATA_PART_SEPARATOR = " · "

/** Web `', '` — between the model ids of one round. */
internal const val METADATA_MODEL_SEPARATOR = ", "

/** Cheap presence check for a details affordance. Format the localized lines only once opened. */
fun hasMessageMetadataLabels(metadata: MessageMetadataInput): Boolean {
    val round = metadata.roundSummary
    if (round == null) return metadata.durationMs?.let { it >= 0 } == true ||
        metadata.model != null || metadata.usage != null || (metadata.turnCount ?: 0) >= 2

    if (round.modelUsage.isNotEmpty() || metadata.model != null) return true
    if (round.provider == "agy") {
        // A cache percentage requires inputTokens, which already emits the breakdown.
        val agy = round.agyUsage
        if (agy != null && (agy.totalTokens != null || agy.inputTokens != null ||
                agy.outputTokens != null || agy.thinkingTokens != null)) return true
    } else if (round.usage != null || round.totalCostUsd?.let { it > 0 } == true) {
        return true
    }
    return round.durationMs?.let { it >= 0 } == true || round.numTurns?.let { it > 0 } == true ||
        tokensPerSecond(round.generationMs, round.generationOutputTokens) != null
}

/**
 * Build the metadata label lines for one message. A round summary, when
 * present, wins entirely over the per-message fields; otherwise the lines
 * describe the single message (or the summed response group when
 * [MessageMetadataInput.turnCount] is at least 2).
 *
 * [labels] carries the sentences: the English defaults unless the screen
 * passes its localized table.
 */
fun buildMessageMetadataLabels(
    metadata: MessageMetadataInput,
    labels: MessageMetadataLabels = MessageMetadataLabels(),
): List<String> {
    val roundSummary = metadata.roundSummary
    if (roundSummary != null) return buildRoundSummaryLabels(roundSummary, metadata.model, labels)

    val parts = mutableListOf<String>()
    val isAggregated = metadata.turnCount != null && metadata.turnCount >= 2

    val durationMs = metadata.durationMs
    if (durationMs != null && durationMs >= 0) {
        parts.add(labels.duration.format(formatMetadataDuration(durationMs)))
    }

    val usage = metadata.usage
    val tier = usage?.serviceTier
    val isStandardTier = tier?.lowercase() == "standard"
    val model = metadata.model
    if (model != null) {
        var label = (if (isAggregated && model.contains(", ")) labels.models else labels.model).format(model)
        if (tier != null && !isStandardTier) label += labels.modelTierSuffix.format(tier)
        parts.add(label)
    } else if (tier != null && !isStandardTier) {
        parts.add(labels.tier.format(tier))
    }

    if (usage != null) {
        parts.add(
            labels.messageTokens.format(
                formatGroupedNumber(usage.inputTokens + usage.outputTokens),
                formatGroupedNumber(usage.inputTokens),
                formatGroupedNumber(usage.outputTokens),
            )
        )
    }

    val turnCount = metadata.turnCount
    if (turnCount != null && turnCount >= 2) {
        parts.add(turnLabel(turnCount.toDouble(), labels))
    }

    return parts
}

/** Labels for a whole agent round (cost/tokens/timing across its turns). */
internal fun buildRoundSummaryLabels(
    summary: RoundSummary,
    fallbackModel: String?,
    labels: MessageMetadataLabels = MessageMetadataLabels(),
): List<String> {
    val parts = mutableListOf<String>()
    val models = summary.modelUsage.keys.toList()
    val model: String? = if (models.isNotEmpty()) models.joinToString(METADATA_MODEL_SEPARATOR) else fallbackModel
    if (model != null) {
        parts.add((if (models.size > 1) labels.models else labels.model).format(model))
    }

    // agy reports its own counters, cache reads apart from the input (web
    // `buildAgyRoundLabels`): the rest of the round's labels do not apply.
    if (summary.provider == "agy") return parts + buildAgyRoundLabels(summary, labels)

    val usage = getRoundUsage(summary)
    if (usage != null) {
        val input = usage.inputTokens + (usage.cacheCreationInputTokens ?: 0.0) + (usage.cacheReadInputTokens ?: 0.0)
        val total = input + usage.outputTokens
        parts.add(
            labels.roundTokens.format(
                formatCompactTokenCount(total),
                formatCompactTokenCount(input),
                formatCompactTokenCount(usage.outputTokens),
            )
        )

        val economics = mutableListOf<String>()
        val cacheRead = usage.cacheReadInputTokens ?: 0.0
        if (input > 0 && cacheRead > 0) {
            economics.add(labels.cachedInput.format(formatPercentage((cacheRead / input) * 100)))
        }
        val costUsd = summary.totalCostUsd
        if (costUsd != null && costUsd > 0) {
            economics.add(labels.cost.format(formatUsd(costUsd)))
        }
        if (economics.isNotEmpty()) {
            parts.add(economics.joinToString(METADATA_PART_SEPARATOR))
        }
    } else {
        val costUsd = summary.totalCostUsd
        if (costUsd != null && costUsd > 0) {
            parts.add(labels.cost.format(formatUsd(costUsd)))
        }
    }

    val round = roundLine(summary, labels)
    if (round != null) parts.add(round)
    return parts
}

/**
 * `agy`'s own counters (web `buildAgyRoundLabels`): the token total with its
 * input/output/thinking breakdown, the cached-input share (agy's input
 * excludes cache reads), then the same round timing line as every provider.
 */
private fun buildAgyRoundLabels(summary: RoundSummary, labels: MessageMetadataLabels): List<String> {
    val parts = mutableListOf<String>()
    val usage = summary.agyUsage
    if (usage != null) {
        val breakdown = listOfNotNull(
            usage.inputTokens?.let { labels.agyInput.format(formatCompactTokenCount(it)) },
            usage.outputTokens?.let { labels.agyOutput.format(formatCompactTokenCount(it)) },
            usage.thinkingTokens?.let { labels.agyThinking.format(formatCompactTokenCount(it)) },
        ).joinToString(METADATA_PART_SEPARATOR)
        val total = usage.totalTokens?.let(::formatCompactTokenCount)
        if (total != null) {
            parts.add(
                if (breakdown.isNotEmpty()) labels.agyTokensBreakdown.format(total, breakdown)
                else labels.agyTokens.format(total)
            )
        } else if (breakdown.isNotEmpty()) {
            // Web `buildAgyRoundLabels` labels the breakdown as the total it stands for.
            parts.add(labels.agyTokens.format(breakdown))
        }

        val input = usage.inputTokens
        val cached = usage.cacheReadTokens
        if (input != null && cached != null && cached > 0 && isSafeInteger(input + cached)) {
            parts.add(labels.cachedInput.format(formatPercentage(cached / (input + cached) * 100)))
        }
    }

    val round = roundLine(summary, labels)
    if (round != null) parts.add(round)
    return parts
}

/** `Round: 8.2s · 9 turns · 20.0 tok/s` — whatever of it the round has, else null. */
private fun roundLine(summary: RoundSummary, labels: MessageMetadataLabels): String? {
    val round = mutableListOf<String>()
    val durationMs = summary.durationMs
    if (durationMs != null && durationMs >= 0) {
        round.add(formatMetadataDuration(durationMs))
    }
    val numTurns = summary.numTurns
    if (numTurns != null && numTurns > 0) {
        round.add(turnLabel(numTurns, labels))
    }
    formatTokensPerSecond(summary.generationMs, summary.generationOutputTokens, labels)?.let(round::add)
    if (round.isEmpty()) return null
    return labels.round.format(round.joinToString(METADATA_PART_SEPARATOR))
}

/** Web `formatTokensPerSecond`: output tokens over the generation window, one decimal. */
internal fun formatTokensPerSecond(
    generationMs: Double?,
    generationOutputTokens: Double?,
    labels: MessageMetadataLabels = MessageMetadataLabels(),
): String? {
    val rate = tokensPerSecond(generationMs, generationOutputTokens) ?: return null
    // Web `toFixed(1)`: always one decimal, even on a whole rate ("20.0 tok/s").
    return labels.tokensPerSecond.format(String.format(Locale.US, "%.1f", rate))
}

private fun tokensPerSecond(generationMs: Double?, generationOutputTokens: Double?): Double? {
    if (generationMs == null || !isSafeInteger(generationMs) || generationMs <= 0) return null
    if (generationOutputTokens == null || !isSafeInteger(generationOutputTokens) || generationOutputTokens <= 0) return null
    return (generationOutputTokens / (generationMs / 1_000.0)).takeIf { it.isFinite() }
}

private fun turnLabel(numTurns: Double, labels: MessageMetadataLabels): String =
    (if (numTurns == 1.0) labels.turn else labels.turns).format(formatJsNumber(numTurns))

/** JS `Number.isSafeInteger`. */
private fun isSafeInteger(value: Double): Boolean =
    value.isFinite() && value == floor(value) && abs(value) <= 9.007199254740991E15

/** Sum the per-model counters, falling back to the round-level usage. */
private fun getRoundUsage(summary: RoundSummary): UsageData? {
    val entries = summary.modelUsage.values.toList()
    val hasModelToken = entries.any { usage ->
        usage.inputTokens != null || usage.outputTokens != null ||
            usage.cacheReadInputTokens != null || usage.cacheCreationInputTokens != null
    }
    if (!hasModelToken) return summary.usage

    var inputTokens = 0.0
    var outputTokens = 0.0
    var cacheCreation: Double? = null
    var cacheRead: Double? = null
    for (usage in entries) {
        inputTokens += usage.inputTokens ?: 0.0
        outputTokens += usage.outputTokens ?: 0.0
        cacheCreation = (cacheCreation ?: 0.0) + (usage.cacheCreationInputTokens ?: 0.0)
        cacheRead = (cacheRead ?: 0.0) + (usage.cacheReadInputTokens ?: 0.0)
    }
    return UsageData(
        inputTokens = inputTokens,
        outputTokens = outputTokens,
        cacheCreationInputTokens = cacheCreation,
        cacheReadInputTokens = cacheRead,
    )
}

/**
 * Token counter with compact suffix: plain below 1k, one decimal `k`/`m`
 * above. One-decimal steps keep 1.0k readable as "1k".
 */
internal fun formatCompactTokenCount(value: Double): String {
    if (value < 1_000) return formatGroupedNumber(jsRound(value))
    val divisor = if (value >= 1_000_000) 1_000_000.0 else 1_000.0
    val suffix = if (divisor == 1_000_000.0) "m" else "k"
    return formatJsNumber(jsRound((value / divisor) * 10) / 10.0) + suffix
}

internal fun formatPercentage(value: Double): String = formatJsNumber(jsRound(value * 10) / 10.0)

internal fun formatUsd(value: Double): String {
    if (value < 0.0001) return "<$0.0001"
    return if (value >= 0.01) {
        "$" + String.format(Locale.US, "%.3f", value)
    } else {
        "$" + String.format(Locale.US, "%.4f", value)
    }
}

/**
 * Duration with sub-minute precision in seconds, whole m/h/s segments
 * above. Always uses the dot decimal separator.
 */
internal fun formatMetadataDuration(ms: Double): String {
    val seconds = ms / 1000
    if (seconds < 60) return String.format(Locale.US, "%.1fs", seconds)

    val totalSeconds = jsRound(seconds)
    val hours = (totalSeconds / 3_600).toLong()
    val minutes = ((totalSeconds % 3_600) / 60).toLong()
    val remainingSeconds = (totalSeconds % 60).toLong()
    val parts = mutableListOf<String>()
    if (hours > 0) parts.add("${hours}h")
    if (minutes > 0) parts.add("${minutes}m")
    if (remainingSeconds > 0) parts.add("${remainingSeconds}s")
    return parts.joinToString(" ")
}

/** Integer with en-US grouping (`1,234`), matching `toLocaleString()`. */
internal fun formatGroupedNumber(value: Double): String = String.format(Locale.US, "%,d", jsRound(value).toLong())

/** JS `Math.round` — halfway cases round toward +infinity. */
private fun jsRound(value: Double): Double = Math.round(value).toDouble()
