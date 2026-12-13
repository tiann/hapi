package app.hapi.companion.feature.files

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/**
 * The web's `hapi-dir-scroll-<sessionId>:<activeTab>` entry
 * (`web/src/routes/sessions/files.tsx`): one place per list, keyed by the session
 * and the tab, with the hub in front of it here so two hubs' sessions of the same
 * id cannot share one.
 */
class FilesListScrollMemoryTest {

    @Test
    fun keyIsTheWebEntryWithTheHubInFront() {
        val memory = FilesListScrollMemory()
        assertEquals(
            "hapi-dir-scroll-https%3A//hub.example%3A8443:sess-1:directories",
            memory.key("https://hub.example:8443", "sess-1", FilesTab.DIRECTORIES.storageKey),
        )
        assertEquals(
            "hapi-dir-scroll-https%3A//hub.example%3A8443:sess-1:changes",
            memory.key("https://hub.example:8443", "sess-1", FilesTab.CHANGES.storageKey),
        )
    }

    @Test
    fun thePageBuildsOneKeyPerList() {
        val memory = FilesListScrollMemory()
        val keys = FilesListScrollKeys(memory, hubUrl = "https://hub.example:8443", sessionId = "sess-1")
        assertEquals(memory.key("https://hub.example:8443", "sess-1", "changes"), keys.key(FilesTab.CHANGES))
        assertEquals(memory.key("https://hub.example:8443", "sess-1", "directories"), keys.key(FilesTab.DIRECTORIES))
        // The search list is its own scroller: a query replaces the list under it
        // rather than scrolling the tab's list, so it keeps its own place.
        assertEquals("hapi-dir-scroll-https%3A//hub.example%3A8443:sess-1:search", keys.searchKey())
        assertEquals(3, setOf(keys.key(FilesTab.CHANGES), keys.key(FilesTab.DIRECTORIES), keys.searchKey()).size)
    }

    @Test
    fun hubsAndSessionsNeverShareAnEntry() {
        val memory = FilesListScrollMemory()
        val keys = setOf(
            memory.key("https://a.example", "sess-1", "changes"),
            memory.key("https://b.example", "sess-1", "changes"),
            memory.key("https://a.example", "sess-2", "changes"),
            memory.key("https://a.example", "sess-1", "directories"),
        )
        assertEquals(4, keys.size)
        assertEquals(
            "hapi-dir-scroll-https%3A//a.example:sess%3A1:changes",
            memory.key("https://a.example", "sess:1", "changes"),
        )
    }

    @Test
    fun eachListRemembersWhereItWasLeft() {
        val memory = FilesListScrollMemory()
        val changes = memory.key("https://hub.example", "sess-1", "changes")
        val browse = memory.key("https://hub.example", "sess-1", "directories")
        assertNull(memory.read(changes))

        memory.write(changes, FileViewerScrollPosition(index = 3, offset = 12))
        memory.write(browse, FileViewerScrollPosition(index = 40, offset = 0))
        assertEquals(FileViewerScrollPosition(3, 12), memory.read(changes))
        assertEquals(FileViewerScrollPosition(40, 0), memory.read(browse))

        memory.clear()
        assertNull(memory.read(changes))
    }

    @Test
    fun theOldestListIsDroppedOnceTheMapIsFull() {
        val memory = FilesListScrollMemory(capacity = 2)
        val first = memory.key("https://hub.example", "sess-1", "changes")
        val second = memory.key("https://hub.example", "sess-2", "changes")
        val third = memory.key("https://hub.example", "sess-3", "changes")

        memory.write(first, FileViewerScrollPosition(1, 0))
        memory.write(second, FileViewerScrollPosition(2, 0))
        // Reading is what a restore does, so a touched entry survives the next write.
        assertEquals(FileViewerScrollPosition(1, 0), memory.read(first))
        memory.write(third, FileViewerScrollPosition(3, 0))

        assertEquals(FileViewerScrollPosition(1, 0), memory.read(first))
        assertNull(memory.read(second), "the list nobody came back to was dropped")
        assertEquals(FileViewerScrollPosition(3, 0), memory.read(third))
    }

    @Test
    fun theDiffEntryIsTheFileEntryPlusItsOwnSegment() {
        val memory = FileViewerScrollMemory()
        assertEquals(
            memory.key("sess-1", "src/Main.kt", staged = false) + ":diff",
            memory.diffKey("sess-1", "src/Main.kt", staged = false),
        )
        // The two sides of a diff keep their own row counts, as their file keys do.
        assertEquals(
            memory.key("sess-1", "src/Main.kt", staged = true) + ":diff",
            memory.diffKey("sess-1", "src/Main.kt", staged = true),
        )
    }
}
