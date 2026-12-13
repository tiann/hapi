package app.hapi.companion.feature.files

import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.snapshotFlow

/**
 * Remembers where each files list was left, so coming back to a list — the wide
 * workspace's third column swapping the browser for the viewer and back, or the
 * page leaving and returning — lands where the reader stopped instead of at the
 * top. The Android twin of the web's `sessionStorage` entry
 * `hapi-dir-scroll-<sessionId>:<activeTab>` (`web/src/routes/sessions/files.tsx`,
 * `SCROLL_KEY_PREFIX`), which the web restores on mount and writes on unmount.
 *
 * Android needs it for one more reason than the web does: the three lists are
 * `rememberLazyListState`s inside the page, so a remount loses them, and the
 * wide files panel does remount the browser every time a file is opened in it.
 *
 * The key carries the hub as well as the session: two hubs can hold a session
 * under the same id, and the web's entry is one per origin. `tab` is the list's
 * own name — `changes`, `directories`, and `search` for the results list, which
 * the web never had a key for (its one scroller was the page's, keyed by the
 * active tab, and a query replaced the list under it).
 *
 * As with [FileViewerScrollMemory], the web's `sessionStorage` dies with the tab
 * while this lives as long as the process, and old entries are dropped once
 * [capacity] lists are remembered, least recently read or written first.
 */
class FilesListScrollMemory(private val capacity: Int = MAX_ENTRIES) {

    private val positions = object : LinkedHashMap<String, FileViewerScrollPosition>(16, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, FileViewerScrollPosition>): Boolean =
            size > capacity
    }

    /** Web key for one list, with the hub in front of the session. */
    fun key(hubUrl: String, sessionId: String, tab: String): String =
        "$KEY_PREFIX${encodeScrollKeyPart(hubUrl)}:${encodeScrollKeyPart(sessionId)}:$tab"

    @Synchronized
    fun read(key: String): FileViewerScrollPosition? = positions[key]

    @Synchronized
    fun write(key: String, position: FileViewerScrollPosition) {
        positions[key] = position
    }

    @Synchronized
    fun clear() {
        positions.clear()
    }

    companion object {
        /** App-wide map, the stand-in for one browsing session's `sessionStorage`. */
        val shared = FilesListScrollMemory()

        internal const val KEY_PREFIX = "hapi-dir-scroll-"
        /** The search results list's key segment (the two tabs keep their storage keys). */
        internal const val SEARCH_TAB = "search"
        internal const val MAX_ENTRIES = 64
    }
}

/**
 * The keys one files page writes: the hub and session it belongs to, once, plus
 * the list each entry is about. Null when the page is a fixture body and keeps
 * no places at all.
 */
class FilesListScrollKeys(
    val memory: FilesListScrollMemory,
    val hubUrl: String,
    val sessionId: String,
) {
    /** The tab's own list (web `hapi-dir-scroll-<sessionId>:<activeTab>`). */
    fun key(tab: FilesTab): String = memory.key(hubUrl, sessionId, tab.storageKey)

    /** The search results list, which stands in for either tab while a query is typed. */
    fun searchKey(): String = memory.key(hubUrl, sessionId, FilesListScrollMemory.SEARCH_TAB)
}

/**
 * A list that starts where it was left and records every stop, so the state can
 * be thrown away with the composition (web mounts the scroller and sets
 * `scrollTop` from the entry; here the state is rebuilt and scrolled).
 *
 * [key] is null for a page that keeps no places: the list then behaves exactly
 * as a plain `rememberLazyListState`.
 */
@Composable
fun rememberFilesListState(keys: FilesListScrollKeys?, key: String?): LazyListState {
    val state = rememberLazyListState()
    if (keys == null || key == null) return state
    LaunchedEffect(key) {
        keys.memory.read(key)?.let { saved -> state.scrollToItem(saved.index, saved.offset) }
        // Every later stop is remembered where it happened (web writes
        // `el.scrollTop` back when the page unmounts or the tab changes).
        snapshotFlow { FileViewerScrollPosition(state.firstVisibleItemIndex, state.firstVisibleItemScrollOffset) }
            .collect { position -> keys.memory.write(key, position) }
    }
    return state
}
