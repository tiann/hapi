package app.hapi.protocol.chat

import kotlinx.serialization.json.JsonObject
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.ZonedDateTime
import java.time.chrono.IsoChronology
import java.time.format.DateTimeFormatter
import java.time.format.DateTimeFormatterBuilder
import java.time.format.FormatStyle
import java.util.Locale
import kotlin.math.floor
import kotlin.math.roundToLong

/**
 * Port of `web/src/chat/presentation.ts` — event-row labels and duration/token
 * formatting. Render-only (none of it is in the fixture projection; the
 * README explicitly leaves presentation derivable per platform), so the
 * date/time pieces use java.time defaults instead of the browser's
 * `toLocaleString` while keeping the same structure and rules.
 */

data class EventPresentation(
    val icon: String?,
    val text: String,
)

/** Available-facts compaction presentation, matching web SystemMessage.formatTokenDelta. */
data class CompactionPresentation(val summary: String, val tokenDelta: String?) {
    val hasSummary: Boolean get() = summary.isNotBlank()
    val title: String get() = tokenDelta?.let { "Context compacted · $it" } ?: "Context compacted"
}

fun getCompactionPresentation(event: AgentEvent): CompactionPresentation? {
    if (event.type != "compact-summary") return null
    fun token(key: String): Double? = asNumber(event.raw[key])?.takeIf {
        it.isFinite() && it >= 0 && it <= 9_007_199_254_740_991.0 && floor(it) == it
    }
    fun count(value: Double): String = java.text.NumberFormat.getIntegerInstance().format(value.toLong())
    val before = token("tokensBefore")
    val after = token("tokensAfter")
    val estimated = if (after == null) token("estimatedTokensAfter") else null
    val delta = when {
        before != null && after != null -> "${count(before)} → ${count(after)} tokens"
        before != null && estimated != null -> "${count(before)} → ~${count(estimated)} tokens (estimated after)"
        before != null -> "${count(before)} tokens before"
        after != null -> "${count(after)} tokens after"
        estimated != null -> "~${count(estimated)} tokens after (estimated)"
        else -> null
    }
    return CompactionPresentation(asString(event.raw["summary"]) ?: "", delta)
}

private fun normalizeTimestamp(value: Double): Instant {
    val ms = if (value < 1_000_000_000_000.0) value * 1000 else value
    return Instant.ofEpochMilli(ms.toLong())
}

fun formatUnixTimestamp(value: Double, zone: ZoneId = ZoneId.systemDefault()): String {
    val date = ZonedDateTime.ofInstant(normalizeTimestamp(value), zone)
    return date.format(DateTimeFormatter.ofPattern("yyyy/M/d HH:mm:ss"))
}

/**
 * Web `formatResetTime`: today's time, or the month, day and time, in the
 * format locale — `Intl.DateTimeFormat` with no locale given, which is what
 * the web passes. The month-day form is what its engine makes of
 * `month: 'short', day: 'numeric'`: the locale's written-out date with the
 * year taken out and the month cut short (zh and ja "8月12日", en "Aug 12",
 * ru "12 авг."), a comma where the locale puts one, then the short time.
 */
fun formatResetTime(
    value: Double,
    zone: ZoneId = ZoneId.systemDefault(),
    today: LocalDate = LocalDate.now(zone),
    locale: Locale = Locale.getDefault(Locale.Category.FORMAT),
): String {
    val date = ZonedDateTime.ofInstant(normalizeTimestamp(value), zone)
    val formatter = if (date.toLocalDate() == today) {
        DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT).withLocale(locale)
    } else {
        monthDayTime(locale)
    }
    // The CLDR of Java 20+ sets the day period off with a narrow no-break
    // space; the web's prints an ordinary one.
    return date.format(formatter).replace('\u202f', ' ')
}

/** `month: 'short', day: 'numeric', hour, minute` in [locale]. */
internal fun monthDayTime(locale: Locale): DateTimeFormatter {
    fun datePattern(style: FormatStyle) =
        DateTimeFormatterBuilder.getLocalizedDateTimePattern(style, null, IsoChronology.INSTANCE, locale)
    // The medium date where it names the month ("MMM d, y", "y年M月d日", "d MMM y 'г'."),
    // else the long one (Japanese medium is "y/MM/dd", long is "y年M月d日").
    val written = datePattern(FormatStyle.MEDIUM).takeIf { Regex("M{3}|L{3}").containsMatchIn(it) }
        ?: datePattern(FormatStyle.LONG)
    val monthDay = written
        .replace("MMMM", "MMM").replace("LLLL", "LLL")
        // The separator around the year may be a narrow no-break space (Russian), which `\s` does not match.
        .replace(Regex("[\\s\\u00a0\\u202f,]*y+[\\s\\u00a0\\u202f]*(年|년|'г'\\.?|г\\.?)?"), "")
        .trim { !it.isLetterOrDigit() }
    val time = DateTimeFormatterBuilder.getLocalizedDateTimePattern(null, FormatStyle.SHORT, IsoChronology.INSTANCE, locale)
    // A date that ends in a written unit ("日", "일") is followed by a space;
    // the others by the comma the locale puts between a date and a time.
    val glue = if (monthDay.lastOrNull()?.code?.let { it in 0x2E80..0x9FFF } == true) " " else ", "
    val pattern = monthDay + glue + time
    return runCatching { DateTimeFormatter.ofPattern(pattern, locale) }
        .getOrElse { DateTimeFormatter.ofPattern("MMM d, H:mm", locale) }
}

/** Known types: five_hour → "5-hour", seven_day → "7-day"; else underscores become spaces. */
private fun formatLimitType(limitType: String?): String {
    if (limitType.isNullOrEmpty()) return ""
    if (limitType == "five_hour") return "5-hour"
    if (limitType == "seven_day") return "7-day"
    return limitType.replace("_", " ")
}

fun formatDuration(ms: Double): String {
    val seconds = ms / 1000
    if (seconds < 60) return "%.1fs".format(seconds)
    val mins = floor(seconds / 60).toLong()
    val secs = (seconds % 60).roundToLong()
    return "${mins}m ${secs}s"
}

private fun formatTokenCount(value: Double): String {
    if (value >= 1_000_000) return "%.1fM".format(value / 1_000_000)
    if (value >= 10_000) return "%.1fk".format(value / 1_000)
    if (value >= 1_000) return "${(value / 1_000).roundToLong()}k"
    return formatJsNumber(value)
}

private fun formatGoalStatus(status: String): String = when (status) {
    "active" -> "active"
    "paused" -> "paused"
    "budgetLimited" -> "limited by budget"
    "usageLimited" -> "limited by usage"
    "blocked" -> "blocked"
    "complete" -> "complete"
    else -> status
}

private fun formatThreadGoalEvent(event: AgentEvent): EventPresentation {
    val goal = asObject(event.raw["goal"]) ?: return EventPresentation(icon = null, text = "Goal updated")
    val status = asString(goal["status"]) ?: "updated"
    val tokensUsed = asNumber(goal["tokensUsed"].orNull() ?: goal["tokens_used"])
    val tokenBudget = asNumber(goal["tokenBudget"].orNull() ?: goal["token_budget"])
    val parts = mutableListOf("Goal ${formatGoalStatus(status)}")
    if (tokensUsed != null && tokenBudget != null) {
        parts.add("${formatTokenCount(tokensUsed)} / ${formatTokenCount(tokenBudget)}")
    }
    return EventPresentation(icon = null, text = parts.joinToString(" · "))
}

private fun formatTokenCountEvent(event: AgentEvent): EventPresentation {
    val info: JsonObject? = asObject(event.raw["info"])
    val total = info?.let { asObject(it["total"]) } ?: info
        ?: return EventPresentation(icon = "◷", text = "Context updated")

    val inputTokens = asNumber(total["inputTokens"].orNull() ?: total["input_tokens"])
    val outputTokens = asNumber(total["outputTokens"].orNull() ?: total["output_tokens"])
    val cachedTokens = asNumber(
        total["cachedInputTokens"].orNull() ?: total["cacheReadInputTokens"].orNull() ?: total["cache_read_input_tokens"]
    )
    val reasoningTokens = asNumber(total["reasoningOutputTokens"].orNull() ?: total["reasoning_output_tokens"])
    val contextWindow = asNumber(info?.get("modelContextWindow").orNull() ?: info?.get("model_context_window"))

    val parts = mutableListOf<String>()
    if (inputTokens != null && contextWindow != null) {
        val pct = Math.round(inputTokens / contextWindow * 100)
        parts.add("Context ${formatTokenCount(inputTokens)} / ${formatTokenCount(contextWindow)} ($pct%)")
    } else if (inputTokens != null) {
        parts.add("Context ${formatTokenCount(inputTokens)}")
    } else {
        parts.add("Context updated")
    }

    if (outputTokens != null) parts.add("out ${formatTokenCount(outputTokens)}")
    if (cachedTokens != null && cachedTokens > 0) parts.add("cached ${formatTokenCount(cachedTokens)}")
    if (reasoningTokens != null && reasoningTokens > 0) parts.add("reasoning ${formatTokenCount(reasoningTokens)}")

    return EventPresentation(icon = "◷", text = parts.joinToString(" · "))
}

private fun apiErrorDetail(error: kotlinx.serialization.json.JsonElement?): String? {
    asString(error)?.let { return it.trim().takeIf(String::isNotEmpty) }
    val record = asObject(error) ?: return null
    if (!record.containsKey("message")) return null
    return asString(record["message"])?.trim()?.takeIf(String::isNotEmpty)
}

@Suppress("CyclomaticComplexMethod")
fun getEventPresentation(event: AgentEvent): EventPresentation {
    val raw = event.raw
    when (event.type) {
        "api-error" -> {
            val retryAttempt = asNumber(raw["retryAttempt"]) ?: 0.0
            val maxRetries = asNumber(raw["maxRetries"]) ?: 0.0
            if (maxRetries > 0 && retryAttempt >= maxRetries) {
                return EventPresentation(icon = "⚠️", text = "API error: Max retries reached")
            }
            if (maxRetries > 0) {
                return EventPresentation(
                    icon = "⏳",
                    text = "API error: Retrying (${formatJsNumber(retryAttempt)}/${formatJsNumber(maxRetries)})",
                )
            }
            if (retryAttempt > 0) {
                val detail = apiErrorDetail(raw["error"])
                return EventPresentation(
                    icon = "⏳",
                    text = if (detail != null) "API error: Retrying... $detail" else "API error: Retrying...",
                )
            }
            return EventPresentation(icon = "⚠️", text = "API error")
        }
        "switch" -> {
            val mode = if (asString(raw["mode"]) == "local") "local" else "remote"
            return EventPresentation(icon = "🔄", text = "Switched to $mode")
        }
        "title-changed" -> {
            val title = asString(raw["title"]) ?: ""
            return EventPresentation(icon = null, text = if (title.isNotEmpty()) "Title changed to \"$title\"" else "Title changed")
        }
        "permission-mode-changed" -> {
            val mode = asString(raw["mode"]) ?: "default"
            return EventPresentation(icon = "🔐", text = "Permission mode: $mode")
        }
        "limit-warning" -> {
            val pct = Math.round((asNumber(raw["utilization"]) ?: 0.0) * 100)
            val endsAt = asNumber(raw["endsAt"])
            val typeLabel = formatLimitType(asString(raw["limitType"]))
            val suffix = if (typeLabel.isNotEmpty()) " ($typeLabel)" else ""
            return EventPresentation(
                icon = "⚠️",
                text = if (endsAt != null) "Usage limit $pct%$suffix · resets ${formatResetTime(endsAt)}" else "Usage limit $pct%$suffix",
            )
        }
        "limit-reached" -> {
            val endsAt = asNumber(raw["endsAt"])
            val typeLabel = formatLimitType(asString(raw["limitType"]))
            val suffix = if (typeLabel.isNotEmpty()) " ($typeLabel)" else ""
            return EventPresentation(
                icon = "⏳",
                text = if (endsAt != null) "Usage limit reached$suffix until ${formatUnixTimestamp(endsAt)}" else "Usage limit reached$suffix",
            )
        }
        "error" -> return EventPresentation(icon = "⚠️", text = asString(raw["message"]) ?: "Error")
        "message" -> return EventPresentation(icon = null, text = asString(raw["message"]) ?: "Message")
        "turn-duration" -> {
            val ms = asNumber(raw["durationMs"]) ?: 0.0
            return EventPresentation(icon = "⏱️", text = "Turn: ${formatDuration(ms)}")
        }
        "microcompact" -> {
            val saved = asNumber(raw["tokensSaved"]) ?: 0.0
            val formatted = if (saved >= 1000) "${Math.round(saved / 1000)}K" else formatJsNumber(saved)
            return EventPresentation(icon = "📦", text = "Context compacted (saved $formatted tokens)")
        }
        "compact" -> return EventPresentation(icon = "📦", text = "Conversation compacted")
        "compact-summary" -> return EventPresentation(icon = "📦", text = "Context compacted")
        "recap" -> {
            val text = asString(raw["text"]) ?: ""
            return EventPresentation(icon = "💭", text = "recap: $text")
        }
        "thread-goal-updated" -> return formatThreadGoalEvent(event)
        "thread-goal-cleared" -> return EventPresentation(icon = null, text = "Goal cleared")
        "token-count" -> return formatTokenCountEvent(event)
    }
    return EventPresentation(icon = null, text = raw.toString())
}

fun renderEventLabel(event: AgentEvent): String = getEventPresentation(event).text
