package app.hapi.companion.feature.files

import androidx.compose.ui.graphics.Color
import app.hapi.protocol.git.GitFileChange
import app.hapi.companion.ui.theme.HapiTokenSet
import java.text.SimpleDateFormat
import java.time.ZoneId
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import kotlin.math.roundToLong

// Shared bits of the files feature UI: metadata formatting (web
// `file-metadata.ts`) and the status-badge palette. The folder/git-branch
// glyphs moved to ui/components/HapiGlyphs.kt (single strokeIcon home).

/** `1.2 KB` / `640 B`; null when size is unknown (web `formatFileSize`). */
internal fun formatFileSize(bytes: Long?): String? {
    if (bytes == null || bytes < 0) return null
    if (bytes < 1024) return "$bytes B"
    val units = arrayOf("KB", "MB", "GB", "TB")
    var value = bytes.toDouble()
    var unit = -1
    while (value >= 1024 && unit < units.size - 1) {
        value /= 1024
        unit += 1
    }
    val formatted = if (value >= 10) {
        value.roundToLong().toString()
    } else {
        String.format(Locale.US, "%.1f", value).removeSuffix(".0")
    }
    return "$formatted ${units[unit]}"
}

/**
 * Web `formatModifiedTime`: `Intl.DateTimeFormat(locale, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit',
 * minute: '2-digit' })` — `2026/12/02 00:00` in Chinese, `12/02/2026, 12:00 AM` in English — by the skeleton that names the same fields.
 */
internal fun formatFileModified(epochMs: Long, locale: Locale = Locale.getDefault(), zone: ZoneId = ZoneId.systemDefault()): String {
    val pattern = twoDigitFields(android.text.format.DateFormat.getBestDateTimePattern(locale, "yMMdjm"))
    return SimpleDateFormat(pattern, locale).apply { timeZone = TimeZone.getTimeZone(zone) }.format(Date(epochMs))
}

/**
 * Intl's `2-digit` where the locale's own pattern leaves a field unpadded (`M/d/yyyy, h:mm a` → `MM/dd/yyyy, hh:mm a`):
 * the month, the day, the hour and the minute always take two places, as `12/05/2026, 04:00 AM` does on the web.
 */
internal fun twoDigitFields(pattern: String): String {
    val out = StringBuilder()
    var quoted = false
    var index = 0
    while (index < pattern.length) {
        val c = pattern[index]
        if (c == '\'') {
            quoted = !quoted
            out.append(c)
            index++
            continue
        }
        if (!quoted && c in "MdHKhkm" && (index == 0 || pattern[index - 1] != c) && (index + 1 >= pattern.length || pattern[index + 1] != c)) {
            out.append(c)
        }
        out.append(c)
        index++
    }
    return out.toString()
}

/** The time and the size joined with a middle dot (web `formatFileMetadata`); only the ones there are. */
internal fun formatFileMetadata(size: Long?, modified: Long?, locale: Locale = Locale.getDefault(), zone: ZoneId = ZoneId.systemDefault()): String? {
    val time = modified?.let { formatFileModified(it, locale, zone) }
    val parts = listOfNotNull(time, formatFileSize(size))
    return parts.joinToString(" · ").ifEmpty { null }
}

private fun String?.said(): String? = this?.trim()?.takeIf { it.isNotEmpty() }

/** Web `formatGitStatusError` (`lib/files-i18n.ts`): the hub's generic line alone is the short sentence; anything else is the sentence with it. */
internal fun formatGitStatusError(error: String?, strings: FilesStrings): String {
    val detail = error.said()
    if (detail == null || detail == "Git status unavailable" || detail == "Session unavailable") return strings.gitStatusUnavailable
    return strings.gitStatusUnavailableWithDetail.format(detail)
}

/** Web `formatDirectoryError`. */
internal fun formatDirectoryError(error: String?, strings: FilesStrings): String {
    val detail = error.said()
    if (detail == null || detail == "Failed to list directory" || detail == "Session unavailable") return strings.listDirectoryFailed
    return strings.listDirectoryFailedWithDetail.format(detail)
}

/** Web `formatFileSearchError`. */
internal fun formatFileSearchError(error: String?, strings: FilesStrings): String {
    val detail = error.said()
    if (detail == null || detail == "Failed to search files" || detail == "Session unavailable") return strings.searchFailed
    return strings.searchFailedWithDetail.format(detail)
}

/** Single status letter of the Changes list (web `StatusBadge`). */
internal fun statusLetter(status: GitFileChange): String = when (status) {
    GitFileChange.ADDED -> "A"
    GitFileChange.DELETED -> "D"
    GitFileChange.RENAMED -> "R"
    GitFileChange.UNTRACKED -> "?"
    GitFileChange.CONFLICTED -> "U"
    GitFileChange.MODIFIED -> "M"
}

/** The web's `StatusBadge` colour: one of the theme's git tokens per status (added is the staged colour, the rest the unstaged one). */
internal fun statusColor(status: GitFileChange, tokens: HapiTokenSet): Color = when (status) {
    GitFileChange.ADDED -> tokens.gitStagedColor
    GitFileChange.DELETED, GitFileChange.CONFLICTED -> tokens.gitDeletedColor
    GitFileChange.RENAMED -> tokens.gitRenamedColor
    GitFileChange.UNTRACKED -> tokens.gitUntrackedColor
    GitFileChange.MODIFIED -> tokens.gitUnstagedColor
}
