package app.hapi.companion.feature.chat.blocks

/**
 * What the CLI output card shows, made out of the raw text the CLI sent —
 * the web's `CliOutputBlock` (`buildCliOutput`, `extractCommandName`,
 * `shouldCollapsePreview`), so both read the same block the same way.
 */
internal object CliOutputContent {
    /** What each tag's section is called (the web's `terminal.*`). */
    data class Labels(
        val commandName: String,
        val commandMessage: String,
        val commandArgs: String,
        val stdout: String,
        val stderr: String,
    )

    private val TAG = Regex("<(local-command-[a-z-]+|command-(?:name|message|args))>([\\s\\S]*?)</\\1>", RegexOption.IGNORE_CASE)
    private val COMMAND_NAME = Regex("<command-name>([\\s\\S]*?)</command-name>", RegexOption.IGNORE_CASE)
    private val BR = Regex("<br\\s*/?>", RegexOption.IGNORE_CASE)
    // The web's `[[()#;?]` is a class with a literal `[` in it; Java reads an unescaped one as a class of its own.
    private val ANSI = Regex("[\u001b\u009b][\\[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]")
    private val ANSI_OSC = Regex("\u001b\\][^\u0007]*(?:\u0007|\u001b\\\\)")
    private val CONTROLS = Regex("[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]")
    private val CRLF = Regex("\\r\\n?")

    private const val PREVIEW_LINE_THRESHOLD = 14
    private const val PREVIEW_CHAR_THRESHOLD = 1600

    /** `stripAnsiAndControls`, then `<br>` as a line break. */
    fun normalize(text: String): String = text
        .replace(CRLF, "\n")
        .replace(ANSI_OSC, "")
        .replace(ANSI, "")
        .replace(CONTROLS, "")
        .replace(BR, "\n")

    /**
     * The card's text: each tagged section as `label:` on its own line over
     * its content, blank text between the tags kept if it says anything,
     * a blank line between sections. Text with no tags is shown as it is.
     */
    fun build(text: String, labels: Labels): String {
        val matches = TAG.findAll(text).toList()
        if (matches.isEmpty()) return normalize(text)

        val sections = mutableListOf<String>()
        var lastIndex = 0
        for (match in matches) {
            val startIndex = match.range.first
            if (startIndex > lastIndex) {
                val before = normalize(text.substring(lastIndex, startIndex))
                if (before.isNotBlank()) sections += before.trimEnd()
            }
            val label = labelOf(match.groupValues[1], labels)
            val content = normalize(match.groupValues[2])
            sections += if (content.isNotEmpty()) "$label:\n$content" else "$label:"
            lastIndex = match.range.last + 1
        }
        if (lastIndex < text.length) {
            val tail = normalize(text.substring(lastIndex))
            if (tail.isNotBlank()) sections += tail.trimEnd()
        }
        return sections.joinToString("\n\n")
    }

    /** The card's title: the command the user ran, its first non-blank line. */
    fun commandName(text: String): String? {
        val match = COMMAND_NAME.find(text) ?: return null
        return normalize(match.groupValues[1])
            .split('\n')
            .firstOrNull { it.isNotBlank() }
            ?.trim()
            ?.ifEmpty { null }
    }

    /** Whether the card is cut to a preview: longer than 14 lines or 1600 characters. */
    fun collapses(content: String): Boolean =
        content.length > PREVIEW_CHAR_THRESHOLD || content.split('\n').size > PREVIEW_LINE_THRESHOLD

    private fun labelOf(tag: String, labels: Labels): String = when (val normalized = tag.lowercase()) {
        "command-name" -> labels.commandName
        "command-message" -> labels.commandMessage
        "command-args" -> labels.commandArgs
        "local-command-stdout" -> labels.stdout
        "local-command-stderr" -> labels.stderr
        // A tag the web does not know: its name, as words.
        else -> normalized.replace('-', ' ')
    }
}
