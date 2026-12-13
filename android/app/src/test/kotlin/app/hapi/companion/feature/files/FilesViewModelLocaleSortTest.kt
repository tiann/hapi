@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package app.hapi.companion.feature.files

import app.hapi.protocol.wire.DirectoryEntry
import app.hapi.protocol.wire.FileSearchItem
import app.hapi.protocol.wire.FileSearchResponse
import app.hapi.protocol.wire.ListDirectoryResponse
import java.util.Locale
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest

/**
 * The page's language reaches both lists: the Browse tree and the search results sort through the
 * `Collator` of [FilesViewModel]'s `localeProvider` (web hands `useTranslation().locale` to
 * `sortDirectoryEntries` / `sortFileSearchItems`), so the same three names come out in the reader's
 * order — and another language is another order.
 */
class FilesViewModelLocaleSortTest {

    /** The three names of the sort tests: 阿 (ā) < 白 (bái) < 测 (cè) in Chinese readings. */
    private val names = listOf("测.txt", "阿.txt", "白.txt")

    private val chineseOrder = listOf("阿.txt", "白.txt", "测.txt")

    private fun TestScope.viewModel(locale: Locale, gateway: FakeFilesGateway = tree()): FilesViewModel =
        FilesViewModel(
            sessionId = "s1",
            gateway = gateway,
            scope = CoroutineScope(SupervisorJob() + StandardTestDispatcher(testScheduler)),
            localeProvider = { locale },
            // No debounce: the test drives the search itself.
            searchDebounceMs = 0,
        )

    /** A root listing and a search result of the same three names. */
    private fun tree(): FakeFilesGateway = FakeFilesGateway().apply {
        directories[null] = ListDirectoryResponse(
            success = true,
            entries = names.map { DirectoryEntry(name = it, type = "file") },
        )
        searchResult = FileSearchResponse(
            success = true,
            files = names.map { FileSearchItem(fileName = it, filePath = "src", fullPath = "src/$it", fileType = "file") },
        )
    }

    private fun rowNames(viewModel: FilesViewModel): List<String> =
        viewModel.browse.value.rows.map {
            when (it) {
                is BrowseRow.Dir -> it.name
                is BrowseRow.File -> it.name
                is BrowseRow.Loading -> "loading:${it.parentPath}"
                is BrowseRow.Error -> "error:${it.parentPath}"
                is BrowseRow.Empty -> "empty:${it.parentPath}"
            }
        }

    @Test
    fun `the browse tree sorts in the language the view model was given`() = runTest {
        val chinese = viewModel(Locale.CHINA).also { it.start() }
        advanceUntilIdle()
        // The session's own folder is the root row; its files follow in reading order.
        assertEquals(listOf("s1") + chineseOrder, rowNames(chinese))

        val latin = viewModel(Locale.ENGLISH).also { it.start() }
        advanceUntilIdle()
        assertNotEquals(listOf("s1") + chineseOrder, rowNames(latin), "another language is another order")
    }

    @Test
    fun `search results sort in the same language`() = runTest {
        val model = viewModel(Locale.CHINA)
        model.start()
        advanceUntilIdle()
        model.setSearchQuery("txt")
        advanceUntilIdle()
        advanceUntilIdle()
        assertEquals(chineseOrder, model.search.value.results.map { it.fileName })
    }

    @Test
    fun `a sort change re-sorts both lists with the same language`() = runTest {
        val model = viewModel(Locale.CHINA)
        model.start()
        advanceUntilIdle()
        model.setSearchQuery("txt")
        advanceUntilIdle()
        advanceUntilIdle()

        model.setSort(DirectorySort(DirectorySortField.NAME, DirectorySortDirection.DESC))
        advanceUntilIdle()
        assertEquals(chineseOrder.reversed(), model.search.value.results.map { it.fileName })
        // The tree follows the same sort, in the same language: the root row stays first (it is the page's own row).
        assertEquals(listOf("s1") + chineseOrder.reversed(), rowNames(model))
    }
}
