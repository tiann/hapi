package app.hapi.companion.feature.chat

import app.hapi.protocol.chat.NormalizedAgentContent
import app.hapi.protocol.chat.NormalizedMessage
import app.hapi.protocol.chat.normalizeDecryptedMessage
import app.hapi.protocol.window.WindowMessage
import java.util.Collections

/** Pure window projection with a memo scoped to one pipeline collector. */
internal class ChatWindowNormalization {
    class Result internal constructor(
        val messages: List<NormalizedMessage>,
        val truncatedMessageIdsByBlockKey: Map<String, Set<String>>,
        /** Non-queued rows before deduplication/normalization, for the lifecycle gates. */
        val visibleMessageCount: Int,
    )

    private class Row(
        val source: WindowMessage,
        val message: NormalizedMessage?,
        val truncatedKeys: List<String>,
        var visit: Long = 0L,
    )

    private val rows = HashMap<String, Row>()
    private var visit = 0L
    private var previousMessages: List<WindowMessage>? = null
    private var previousResult: Result? = null

    /**
     * The store replaces the list and affected rows on changes (including status and steer).
     * The projection depends only on those rows, not on the cursor epoch or any sync flags.
     */
    fun normalize(messages: List<WindowMessage>): Result {
        val last = previousResult
        if (last != null && previousMessages === messages) return last

        val prior = last?.messages.orEmpty()
        // Queue changes can replace the store window without touching the transcript. Keep
        // the exact prior list on an ordered match so reducer and grouping also hit their memos.
        var changed: ArrayList<NormalizedMessage>? = null
        var normalizedCount = 0
        val pass = ++visit
        var visitedRows = 0
        var truncatedIndex: HashMap<String, MutableSet<String>>? = null
        var visibleMessageCount = 0
        for (source in messages) {
            // Queued rows belong in the composer, not the thread, and must not claim an id.
            if (source.isQueuedForInvocation) continue
            visibleMessageCount++
            val id = source.id
            val cached = rows[id]
            // The first non-queued occurrence wins, including an unrecognized row.
            if (cached?.visit == pass) continue
            val row = if (cached?.source === source) cached else normalizeRow(source).also { rows[id] = it }
            row.visit = pass
            visitedRows++
            val message = row.message
            if (message != null) {
                if (changed == null && prior.getOrNull(normalizedCount) !== message) {
                    changed = ArrayList<NormalizedMessage>(messages.size).apply {
                        addAll(prior.subList(0, normalizedCount))
                    }
                }
                changed?.add(message)
                normalizedCount++
            }
            if (row.truncatedKeys.isNotEmpty()) {
                val index = truncatedIndex ?: HashMap<String, MutableSet<String>>().also { truncatedIndex = it }
                for (key in row.truncatedKeys) index.getOrPut(key) { LinkedHashSet() }.add(id)
            }
        }
        // A content revision ordinarily has no removals; skip the pruning traversal then.
        if (visitedRows != rows.size) rows.entries.removeAll { it.value.visit != pass }
        val index = truncatedIndex?.let { entries ->
            Collections.unmodifiableMap(entries.mapValues { Collections.unmodifiableSet(it.value) })
        }.orEmpty()
        val normalized = when {
            changed != null -> Collections.unmodifiableList(changed)
            normalizedCount == prior.size -> prior
            // A shorter list must not reference the old backing array with its removed tail.
            else -> Collections.unmodifiableList(ArrayList(prior.subList(0, normalizedCount)))
        }
        val result = Result(normalized, index, visibleMessageCount)
        previousResult = result
        previousMessages = messages
        return result
    }

    private fun normalizeRow(source: WindowMessage): Row {
        // The normalizer only sees the wire, so reattach client-only user delivery state here.
        val bare = normalizeDecryptedMessage(source.wire)
        val message = if (bare is NormalizedMessage.User && (source.status != null || source.steered)) {
            bare.copy(status = source.status?.wire, steered = source.steered)
        } else {
            bare
        }
        return Row(source, message, truncatedKeys(source, message))
    }

    private fun truncatedKeys(source: WindowMessage, message: NormalizedMessage?): List<String> {
        if (source.wire.truncatedContent == null) return emptyList()
        return buildList {
            add(source.id)
            val agent = message as? NormalizedMessage.Agent ?: return@buildList
            agent.content.forEachIndexed { index, part ->
                add("${source.id}:$index")
                when (part) {
                    is NormalizedAgentContent.ToolUse -> add(part.id)
                    is NormalizedAgentContent.ToolResult -> add(part.toolUseId)
                    is NormalizedAgentContent.Reasoning -> part.streamId?.takeIf { it.isNotBlank() }?.let(::add)
                    is NormalizedAgentContent.Text -> part.streamId?.takeIf { it.isNotBlank() }?.let(::add)
                    else -> Unit
                }
            }
        }
    }
}
