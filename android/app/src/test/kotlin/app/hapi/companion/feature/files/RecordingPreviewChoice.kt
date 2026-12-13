package app.hapi.companion.feature.files

import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow

/**
 * In-memory [FilePreviewChoice] twin of `MarkdownPreviewPrefs`: the stored
 * Source flag (re-emitted on every write, like the DataStore flow) plus the
 * write log the persistence tests assert against. [store] simulates a value
 * landing from another viewer/tab.
 */
internal class RecordingPreviewChoice(storedSource: Boolean = false) : FilePreviewChoice {

    private val state = MutableStateFlow(storedSource)

    override val source: Flow<Boolean> = state

    /** Every [setSource] value, in order. */
    val writes = mutableListOf<Boolean>()

    fun store(source: Boolean) {
        state.value = source
    }

    override suspend fun setSource(source: Boolean) {
        writes += source
        state.value = source
    }
}