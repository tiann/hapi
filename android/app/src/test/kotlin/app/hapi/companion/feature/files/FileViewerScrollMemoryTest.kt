package app.hapi.companion.feature.files

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/**
 * The web's `hapi-file-scroll-…` `sessionStorage` entry
 * (`web/src/routes/sessions/file.tsx`): one position per file, keyed by session,
 * path and diff side, living as long as the session and dropped when the tab
 * closes — here, the process.
 */
class FileViewerScrollMemoryTest {

    @Test
    fun keyMatchesTheWebEntryShape() {
        val memory = FileViewerScrollMemory()
        assertEquals(
            "hapi-file-scroll-sess-1:src/routes%3Asessions/file.tsx:staged",
            memory.key("sess-1", "src/routes:sessions/file.tsx", staged = true),
        )
        assertEquals(
            "hapi-file-scroll-sess-1:README.md:unstaged",
            memory.key("sess-1", "README.md", staged = false),
        )
        // An unknown side is the unstaged side, as an absent web `staged` is.
        assertEquals(memory.key("sess-1", "README.md", staged = false), memory.key("sess-1", "README.md", staged = null))
    }

    @Test
    fun pathsThatWouldSplitTheKeyStayDistinct() {
        val memory = FileViewerScrollMemory()
        val keys = setOf(
            memory.key("sess-1", "a:b", staged = true),
            memory.key("sess-1", "a", staged = true),
            memory.key("sess-1", "a%3Ab", staged = true),
            memory.key("sess-2", "a:b", staged = true),
        )
        assertEquals(4, keys.size)
    }

    @Test
    fun eachFileRemembersItsOwnPosition() {
        val memory = FileViewerScrollMemory()
        val readme = memory.key("sess-1", "README.md", staged = false)
        val source = memory.key("sess-1", "main.kt", staged = false)
        assertNull(memory.read(readme))

        memory.write(readme, FileViewerScrollPosition(index = 7, offset = 42))
        memory.write(source, FileViewerScrollPosition(index = 0, offset = 0))

        assertEquals(FileViewerScrollPosition(7, 42), memory.read(readme))
        assertEquals(FileViewerScrollPosition(0, 0), memory.read(source))
    }

    @Test
    fun theStagedAndUnstagedSidesKeepSeparatePositions() {
        val memory = FileViewerScrollMemory()
        memory.write(memory.key("sess-1", "main.kt", staged = true), FileViewerScrollPosition(3, 0))
        assertNull(memory.read(memory.key("sess-1", "main.kt", staged = false)))
    }

    @Test
    fun theMapForgetsTheLeastRecentlyReadFile() {
        val memory = FileViewerScrollMemory(capacity = 2)
        memory.write("a", FileViewerScrollPosition(1, 0))
        memory.write("b", FileViewerScrollPosition(2, 0))
        // Reading `a` makes `b` the coldest entry, so `c` evicts it.
        memory.read("a")
        memory.write("c", FileViewerScrollPosition(3, 0))

        assertEquals(FileViewerScrollPosition(1, 0), memory.read("a"))
        assertEquals(FileViewerScrollPosition(3, 0), memory.read("c"))
        assertNull(memory.read("b"))
    }
}