package app.hapi.protocol.chat

import app.hapi.protocol.wire.SessionExport
import kotlinx.serialization.json.JsonNull

/**
 * Port of `web/src/lib/sessionExport/markdown.ts` — the readable Markdown
 * outlet of a session export, built on the same normalize/presentation
 * pipeline the transcript uses. Reasoning blocks are always included; the
 * sidechain is always dropped; tool input/results are single-line and
 * truncated (160/240) exactly like the web twin.
 */

/** `getSessionTitle` (markdown.ts variant): truthy name → summary → path tail → id[:8]. */
private fun getSessionTitle(export: SessionExport): String {
    val metadata = export.session.metadata ?: return export.session.id.take(8)
    if (!metadata.name.isNullOrEmpty()) return metadata.name
    val summary = metadata.summary?.text
    if (!summary.isNullOrEmpty()) return summary
    if (metadata.path.isNotEmpty()) {
        val parts = metadata.path.split('/').filter { it.isNotEmpty() }
        return parts.lastOrNull() ?: metadata.path
    }
    return export.session.id.take(8)
}

/** Port of web `formatDisplayLinkMarkdown` — explicit link + angle-bracket dest. */
internal fun formatDisplayLinkMarkdown(href: String, title: String?): String {
    // Fold title newlines to spaces so a blank line cannot split the MD link.
    val foldedTitle = title?.replace(Regex("\\s+"), " ")?.trim()?.takeIf { it.isNotEmpty() }
    val labelRaw = foldedTitle ?: href
    // Escape Markdown / entity-significant punctuation so the label stays
    // literal text (match web formatDisplayLinkMarkdown).
    val label = labelRaw
        .replace("\\", "\\\\")
        .replace("[", "\\[")
        .replace("]", "\\]")
        .replace("<", "\\<")
        .replace(">", "\\>")
        .replace("&", "\\&")
        .replace("*", "\\*")
        .replace("_", "\\_")
        .replace("`", "\\`")
        .replace("~", "\\~")
    // Keep raw spaces, existing %escapes, and IPv6 host brackets; percent-encode
    // literal <>; escape & so CommonMark entity decode matches card href.
    val destination = href
        .replace("&", "&amp;")
        .replace("<", "%3C")
        .replace(">", "%3E")
    return "[$label](<$destination>)"
}

private fun escapeYamlString(value: String): String = value
    .replace("\\", "\\\\")
    .replace("\"", "\\\"")
    .replace("\r", "\\r")
    .replace("\n", "\\n")

private fun formatFrontMatter(export: SessionExport, title: String): String {
    val metadata = export.session.metadata
    val lines = mutableListOf(
        "---",
        "title: \"${escapeYamlString(title)}\"",
        "sessionId: \"${escapeYamlString(export.session.id)}\"",
        "exportedAt: \"${formatExportTimestamp(export.exportedAt)}\"",
        "messageCount: ${export.messages.size}",
        "scratchlistCount: ${export.scratchlist.size}",
    )
    // The web's `if (metadata?.path)` is a truthiness check: `""` is omitted
    // like an absent field. `path`/`host` are non-null `String`s here (zod
    // `z.string()` allows the empty string), so the check is spelled out.
    metadata?.path?.takeIf { it.isNotEmpty() }?.let { lines.add("path: \"${escapeYamlString(it)}\"") }
    metadata?.host?.takeIf { it.isNotEmpty() }?.let { lines.add("host: \"${escapeYamlString(it)}\"") }
    metadata?.flavor?.takeIf { it.isNotEmpty() }?.let { lines.add("agent: \"${escapeYamlString(it)}\"") }
    lines.add("---")
    return lines.joinToString("\n")
}

private fun writeScratchlistSection(export: SessionExport, out: Appendable): Boolean {
    if (export.scratchlist.isEmpty()) return false
    out.append("\n\n## Scratchlist")
    for (entry in export.scratchlist) {
        val timestamp = formatExportTimestamp(entry.createdAt)
        out.append("\n\n### Note\n\n_Time: ")
        out.append(timestamp)
        out.append("_\n\n")
        out.append(entry.text)
        if (entry.attachments.isNotEmpty()) {
            out.append("\n\n")
            entry.attachments.forEachIndexed { index, attachment ->
                if (index > 0) out.append('\n')
                out.append("- Attachment: ")
                out.append(attachment.filename)
                out.append(" (")
                out.append(attachment.mimeType)
                out.append(", ")
                out.append(attachment.size.toString())
                out.append(" bytes)")
            }
        }
    }
    return true
}

private fun truncateExportText(value: String, maxLength: Int): String =
    if (value.length <= maxLength) value else value.take(maxLength - 1) + "…"

/**
 * JS `/\s+/` equivalent (the `Mentions.sanitizeSessionReferenceTitle` class):
 * ECMAScript's `\s` is every WhiteSpace / LineTerminator code point (NBSP,
 * U+3000, U+2028/2029, U+FEFF, U+2000–200A, …), while `java.util.regex`'s
 * `\s` depends on the engine — ASCII-only on the JVM (Robolectric, CI) and
 * ICU's `[\t\n\f\r\p{Z}]` on a device, which differs from both. The explicit
 * class folds the same bytes as the web on every runtime.
 */
private val WHITESPACE_RUN =
    Regex("[\\t\\n\\u000B\\u000C\\r \\u00A0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000\\uFEFF]+")

private fun collapseWhitespace(value: String): String = WHITESPACE_RUN.replace(value, " ")

private fun formatToolInput(input: kotlinx.serialization.json.JsonElement?): String {
    // TS `input == null` folds absent and explicit null; both render as no suffix.
    if (input == null || input is JsonNull) return ""
    val text = safeStringify(input).trim()
    return if (text.isNotEmpty()) " — ${truncateExportText(collapseWhitespace(text), 160)}" else ""
}

private fun formatAgentContentBlock(block: NormalizedAgentContent): String? = when (block) {
    is NormalizedAgentContent.Text -> block.text
    is NormalizedAgentContent.Reasoning -> "> Reasoning: ${block.text}"
    is NormalizedAgentContent.ToolUse -> "- Tool: ${block.name}${formatToolInput(block.input)}"
    is NormalizedAgentContent.ToolResult -> {
        val label = if (block.isError) "Tool error" else "Tool result"
        val content = safeStringify(block.content).trim()
        if (content.isNotEmpty()) "- $label: ${truncateExportText(collapseWhitespace(content), 240)}" else "- $label"
    }
    is NormalizedAgentContent.GeneratedImage -> "- Generated image: ${block.fileName}"
    is NormalizedAgentContent.CodexReviewContent ->
        "- Codex review: ${block.review.overallCorrectness ?: "review"} (${block.review.findings.size} findings)"
    is NormalizedAgentContent.Summary -> "> Summary: ${block.summary}"
    is NormalizedAgentContent.DisplayLinks -> {
        // Match web/src/lib/sessionExport/markdown.ts: explicit links so spaces stay clickable.
        if (block.urls.isEmpty()) {
            null
        } else {
            block.urls.joinToString("\n") { item ->
                "- Link: ${formatDisplayLinkMarkdown(item.href, item.title)}"
            }
        }
    }
    is NormalizedAgentContent.Sidechain -> null
}

private fun formatNormalizedMessage(message: NormalizedMessage): String? {
    val timestamp = formatExportTimestamp(message.createdAt)
    if (message is NormalizedMessage.User) {
        val attachments = message.attachments?.takeIf { it.isNotEmpty() }?.let { list ->
            "\n\n" + list.joinToString("\n") { attachment ->
                "- Attachment: ${attachment.filename} (${attachment.mimeType}, ${formatJsNumber(attachment.size)} bytes)"
            }
        } ?: ""
        return "## User\n\n_Time: ${timestamp}_\n\n${message.text}${attachments}"
    }
    if (message is NormalizedMessage.Event) {
        return "## Event\n\n_Time: ${timestamp}_\n\n${renderEventLabel(message.event)}"
    }
    val parts = (message as NormalizedMessage.Agent).content
        .mapNotNull(::formatAgentContentBlock)
        .filter { it.trim().isNotEmpty() }
    if (parts.isEmpty()) return null
    return "## Assistant\n\n_Time: ${timestamp}_\n\n${parts.joinToString("\n\n")}"
}

/**
 * Streams the Markdown export directly into [out] (e.g. a
 * [java.io.BufferedWriter] over a staging file), formatting one message at a
 * time instead of collecting every section into a giant intermediate list and
 * joined [String].
 */
fun writeSessionMarkdown(export: SessionExport, out: Appendable) {
    val title = getSessionTitle(export)
    out.append(formatFrontMatter(export, title))
    out.append("\n\n# ")
    out.append(title)
    out.append("\n\nSession: `")
    out.append(export.session.id)
    out.append("`\n\nExported: ")
    out.append(formatExportTimestamp(export.exportedAt))
    writeScratchlistSection(export, out)
    for (message in export.messages) {
        val normalized = normalizeDecryptedMessage(message) ?: continue
        val formatted = formatNormalizedMessage(normalized) ?: continue
        out.append("\n\n")
        out.append(formatted)
    }
    out.append('\n')
}

/** `serializeSessionMarkdown` — the whole document, sections joined by blank lines. */
fun serializeSessionMarkdown(export: SessionExport): String = buildString {
    writeSessionMarkdown(export, this)
}
