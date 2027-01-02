package app.hapi.companion.ui.markdown

import androidx.compose.runtime.staticCompositionLocalOf

internal val LocalMarkdownRenderCache = staticCompositionLocalOf<MarkdownRenderCache?> { null }

/** Per-chat LRU. Trees are normalized before publication, then read-only.
 * Call document/prepare off the UI thread; cached is a synchronous ready hit. */
internal class MarkdownRenderCache(private val maxCost: Long = 8L * 1024 * 1024) {
    private val entries = LinkedHashMap<String, ParsedMarkdown>(16, 0.75f, true)
    private var cost = 0L

    /** The two latest versions of the text still being written: a row can be one frame behind. */
    private var live = emptyMap<String, ParsedMarkdown>()
    private var previousLive = emptyMap<String, ParsedMarkdown>()

    @Synchronized fun cached(text: String): ParsedMarkdown? = entries[text] ?: live[text] ?: previousLive[text]

    /** Parses unfinished text outside the LRU, so its many versions evict nothing. */
    fun prepareLive(texts: List<String>) {
        if (texts.isEmpty() && live.isEmpty() && previousLive.isEmpty()) return
        val next = texts.associateWith { cached(it) ?: prepareDocument(it) }
        synchronized(this) {
            previousLive = live
            live = next
        }
    }

    fun document(text: String): ParsedMarkdown = cached(text) ?: store(text, prepareDocument(text))

    private fun store(text: String, parsed: ParsedMarkdown): ParsedMarkdown {
        synchronized(this) {
            entries[text]?.let { return it }
            val size = costOf(text)
            if (size <= maxCost) {
                entries[text] = parsed
                cost += size
                while (cost > maxCost || entries.size > 800) {
                    val iterator = entries.iterator()
                    val oldest = iterator.next()
                    cost -= costOf(oldest.key)
                    iterator.remove()
                }
            }
        }
        return parsed
    }

    fun prepare(sources: Set<String>) {
        for (text in sources) {
            if (costOf(text) <= maxCost) store(text, cached(text) ?: prepareDocument(text))
        }
    }

    // Approximate AST + source cost, not a heap-size guarantee.
    private fun costOf(text: String): Long = maxOf(1, text.length.toLong() * 8)
}
