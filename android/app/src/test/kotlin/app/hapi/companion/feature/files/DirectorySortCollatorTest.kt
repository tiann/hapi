package app.hapi.companion.feature.files

import app.hapi.protocol.wire.DirectoryEntry
import app.hapi.protocol.wire.FileSearchItem
import java.util.Locale
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertNotSame
import kotlin.test.assertSame

/**
 * Names sort in the reader's language, as web `directory-sort.ts` does with
 * `Intl.Collator(locale, { numeric: true, sensitivity: 'base' })`:
 *
 * - **base sensitivity**: case and accents do not split a run of names —
 *   `café`, `CAFE` and `cafe` are the same rung, `Ångström` and `Angstrom` too;
 * - **the language's own order**: Chinese names by reading (`阿` < `白` < `测`,
 *   pinyin) rather than by whatever a Latin locale makes of the same three;
 *   Cyrillic by its alphabet; `Ё` folds onto `Е`; kana in its own order;
 * - **numeric**: `file2` before `file10` in every language, because a digit run
 *   is weighed as a number and never handed to the collator;
 * - **cached**: one `Collator` per (thread, locale), not one per comparison.
 */
class DirectorySortCollatorTest {

    private fun file(name: String) = DirectoryEntry(name = name, type = "file")

    private fun sortNames(names: List<String>, locale: Locale): List<String> =
        DirectorySortLogic.sortEntries(names.map { file(it) }, DirectorySort.DEFAULT, locale).map { it.name }

    // ------------------------------------------------------------ the cache --

    @Test
    fun `one collator is built per locale and thread and then reused`() {
        val china = NameCollators.forLocale(Locale.CHINA)
        assertSame(china, NameCollators.forLocale(Locale.CHINA), "the same language reuses its collator")
        assertNotSame(china, NameCollators.forLocale(Locale.JAPAN), "another language gets its own")
    }

    // ------------------------------------------------- base, not case/accent --

    @Test
    fun `case and accent do not split a name ordering`() {
        // Every spelling is the same rung at PRIMARY strength: the order they came in stands (a stable sort).
        assertEquals(
            listOf("café.txt", "CAFE.txt", "cafe\u0301.txt"),
            sortNames(listOf("café.txt", "CAFE.txt", "cafe\u0301.txt"), Locale.FRANCE),
        )
        assertEquals(0, DirectorySortLogic.naturalNameCompare("café", "cafe", NameCollators.forLocale(Locale.FRANCE)))
        assertEquals(0, DirectorySortLogic.naturalNameCompare("Ångström", "angstrom", NameCollators.forLocale(Locale.ENGLISH)))
        // … while a different letter still separates them.
        assertEquals(listOf("apple", "café"), sortNames(listOf("café", "apple"), Locale.FRANCE))
    }

    @Test
    fun `a precomposed accent equals the combining sequence a filesystem may hand back`() {
        val collator = NameCollators.forLocale(Locale.ENGLISH)
        assertEquals(0, DirectorySortLogic.naturalNameCompare("naïve", "nai\u0308ve", collator))
        assertEquals(0, DirectorySortLogic.naturalNameCompare("Zürich", "Zu\u0308rich", collator))
    }

    // --------------------------------------------------- the language's order --

    @Test
    fun `chinese names sort by reading rather than by code point`() {
        // 阿 (ā) < 白 (bái) < 测 (cè): pinyin order, which is neither the code-point order nor
        // what a Latin locale's collator makes of the same three names.
        assertEquals(listOf("阿.txt", "白.txt", "测.txt"), sortNames(listOf("测.txt", "阿.txt", "白.txt"), Locale.CHINA))
        val latin = sortNames(listOf("测.txt", "阿.txt", "白.txt"), Locale.ENGLISH)
        assertNotEquals(listOf("阿.txt", "白.txt", "测.txt"), latin, "the sort follows the language it is given")
        assertNotEquals("阿.txt", latin.first())
    }

    @Test
    fun `cyrillic sorts by its alphabet and folds its accents`() {
        val russian = Locale.forLanguageTag("ru-RU")
        assertEquals(
            listOf("Анна.txt", "Борис.txt", "Виктор.txt"),
            sortNames(listOf("Виктор.txt", "Анна.txt", "Борис.txt"), russian),
        )
        // Ё is Е with a diaeresis: at base strength the two fall on the same rung.
        assertEquals(0, DirectorySortLogic.naturalNameCompare("Ёлка", "Елка", NameCollators.forLocale(russian)))
    }

    @Test
    fun `japanese kana keeps its own order`() {
        assertEquals(listOf("あ.txt", "い.txt", "う.txt"), sortNames(listOf("う.txt", "あ.txt", "い.txt"), Locale.JAPAN))
    }

    // ------------------------------------------------------------- numeric --

    @Test
    fun `digit runs stay numeric in every language`() {
        for (locale in listOf(Locale.US, Locale.CHINA, Locale.JAPAN, Locale.forLanguageTag("ru-RU"))) {
            assertEquals(
                listOf("file2.txt", "file10.txt", "file99.txt"),
                sortNames(listOf("file10.txt", "file99.txt", "file2.txt"), locale),
                "natural order in $locale",
            )
        }
        // Zero padding is still the same number.
        assertEquals(0, DirectorySortLogic.naturalNameCompare("part007", "part7", NameCollators.forLocale(Locale.US)))
        // A digit run before a letter run keeps digits first (the order every locale's collation shares).
        assertEquals(listOf("a2b", "ab"), sortNames(listOf("ab", "a2b"), Locale.US))
    }

    @Test
    fun `a number inside a chinese name is read as a number too`() {
        assertEquals(listOf("第2章.txt", "第10章.txt"), sortNames(listOf("第10章.txt", "第2章.txt"), Locale.CHINA))
    }

    // ------------------------------------------------- the locale reaches every list --

    @Test
    fun `search results sort in the language they are given`() {
        val items = listOf("白.txt", "阿.txt", "测.txt").map {
            FileSearchItem(fileName = it, filePath = "src", fullPath = "src/$it", fileType = "file")
        }
        assertEquals(
            listOf("阿.txt", "白.txt", "测.txt"),
            DirectorySortLogic.sortSearchItems(items, DirectorySort.DEFAULT, Locale.CHINA).map { it.fileName },
        )
        // The two-argument overload stays (the app's own locale): the same four names, in some order, all of them.
        assertEquals(
            items.map { it.fileName }.sorted(),
            DirectorySortLogic.sortSearchItems(items, DirectorySort.DEFAULT).map { it.fileName }.sorted(),
        )
    }

    @Test
    fun `folders lead, missing sizes sink and ties read by name whatever the language`() {
        val entries = listOf(
            DirectoryEntry(name = "阿.txt", type = "file", size = null),
            DirectoryEntry(name = "测.txt", type = "file", size = 3L),
            DirectoryEntry(name = "白.txt", type = "directory"),
        )
        val sorted = DirectorySortLogic.sortEntries(
            entries,
            DirectorySort(DirectorySortField.SIZE, DirectorySortDirection.ASC),
            Locale.CHINA,
        )
        assertEquals(listOf("白.txt", "测.txt", "阿.txt"), sorted.map { it.name })
    }
}
