package app.hapi.companion.feature.chat

import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import app.hapi.protocol.chat.VisibleChatBlock

/** Shared presentation identity of one ordered window, independent of delivery or content revisions. */
internal class TranscriptWindowKeys private constructor(private val ordered: List<String>) {
    val members: Set<String> = ordered.toHashSet()

    operator fun get(index: Int): String = ordered[index]
    fun getOrNull(index: Int): String? = ordered.getOrNull(index)

    internal companion object {
        fun of(owned: List<String>): TranscriptWindowKeys = TranscriptWindowKeys(owned)
    }
}

/** Confined to the consumer of one session. Visible block IDs are immutable; bodies are not cached here. */
internal class TranscriptWindowKeyMemo {
    private var previousRows = emptyList<VisibleChatBlock>()
    private var previous = TranscriptWindowKeys.of(emptyList())

    fun index(rows: List<VisibleChatBlock>): TranscriptWindowKeys {
        if (rows === previousRows) return previous
        val oldRows = previousRows
        val old = previous
        var changed: MutableList<String>? = null
        for (index in rows.indices) {
            val prior = old.getOrNull(index)
            val key = if (prior != null && oldRows[index] === rows[index]) prior else rows[index].transcriptKey
            if (changed == null && prior != key) {
                changed = ArrayList<String>(rows.size).apply { for (i in 0 until index) add(old[i]) }
            }
            changed?.add(key)
        }
        previousRows = rows
        previous = when {
            changed != null -> TranscriptWindowKeys.of(changed)
            rows.size == oldRows.size -> old
            // A shortened suffix still changes membership, even when the ordered prefix is identical.
            else -> TranscriptWindowKeys.of(List(rows.size) { old[it] })
        }
        return previous
    }
}

@Composable
internal fun rememberTranscriptWindowKeys(state: ChatUiState): TranscriptWindowKeys {
    val memo = remember(state.sessionId) { TranscriptWindowKeyMemo() }
    return remember(memo, state.blocks) { memo.index(state.blocks) }
}
