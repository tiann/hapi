package app.hapi.companion.feature.files

import app.hapi.protocol.wire.DirectoryEntry
import app.hapi.protocol.wire.FileSearchItem
import java.text.Collator
import java.util.Locale

/**
 * Browse-tree / search sort choice — the Android twin of web
 * `directory-sort.ts`. Web persists `{field, direction}` under the
 * localStorage key `hapi-directory-sort`; Android mirrors it with two keys in
 * the app-wide `hapi_prefs` DataStore ([DirectorySortPrefs]).
 */
enum class DirectorySortField(val storageKey: String) {
    NAME("name"),
    MODIFIED("modified"),
    SIZE("size");

    companion object {
        /** Unknown/corrupt stored values degrade to [NAME] (web validation twin). */
        fun fromStorageKey(raw: String?): DirectorySortField? =
            entries.firstOrNull { it.storageKey == raw }
    }
}

enum class DirectorySortDirection(val storageKey: String) {
    ASC("asc"),
    DESC("desc");

    companion object {
        fun fromStorageKey(raw: String?): DirectorySortDirection? =
            entries.firstOrNull { it.storageKey == raw }
    }
}

data class DirectorySort(
    val field: DirectorySortField = DirectorySortField.NAME,
    val direction: DirectorySortDirection = DirectorySortDirection.ASC,
) {
    companion object {
        /** Web `DEFAULT_DIRECTORY_SORT`: name A→Z. */
        val DEFAULT = DirectorySort()
    }
}

/**
 * The name collator, cached per language — web `new Intl.Collator(locale, {
 * numeric: true, sensitivity: 'base' })` built once per
 * [sortDirectoryEntries] call, kept here because a `Collator` is costly to
 * build and the tree re-sorts on every sort change.
 *
 * The two settings are the web's `sensitivity: 'base'`: [Collator.PRIMARY]
 * weighs letters only, so `cafe` and `Café` land on the same rung (no case, no
 * accent), and [Collator.CANONICAL_DECOMPOSITION] makes a precomposed `é`
 * equal the `e` + combining accent a macOS filesystem may hand back. Java's
 * `Collator` has no numeric mode at all, so digit runs are compared by
 * [DirectorySortLogic] itself (see [DirectorySortLogic.naturalNameCompare]) —
 * the collator only ever sees digit-free chunks.
 *
 * `Collator` is not thread-safe, so one instance lives per (thread, locale):
 * the page sorts on its own scope's threads and the instance is never shared
 * across them.
 */
internal object NameCollators {
    private val perThread = ThreadLocal.withInitial { HashMap<Locale, Collator>() }

    fun forLocale(locale: Locale): Collator =
        checkNotNull(perThread.get()).getOrPut(locale) {
            Collator.getInstance(locale).apply {
                decomposition = Collator.CANONICAL_DECOMPOSITION
                strength = Collator.PRIMARY
            }
        }
}

/**
 * Pure sort logic (web `directory-sort.ts` twin — same file drives the web
 * tests `directory-sort.test.ts`):
 *
 * - directory entries: directories always precede files; under `size` the
 *   directories themselves stay name-ascending (a directory has no meaningful
 *   size);
 * - `modified`/`size` compare numerically with missing values always last,
 *   regardless of direction; ties break by name ascending;
 * - names use the reader's language: web `Intl.Collator(locale, { numeric: true,
 *   sensitivity: 'base' })`. A [java.text.Collator] for [locale] compares the
 *   letters (so `Ä` folds onto `A`, `白` sits where its reading puts it, and
 *   Cyrillic sorts as Cyrillic) while digit runs compare numerically — so
 *   `file2` < `file10` — because Java's collator has no numeric mode.
 */
object DirectorySortLogic {

    /** Web `sortDirectoryEntries` (dirs-first variant for the Browse tree). */
    fun sortEntries(
        entries: List<DirectoryEntry>,
        sort: DirectorySort,
        locale: Locale = Locale.getDefault(),
    ): List<DirectoryEntry> = entries.sortedWith(entriesComparator(sort, locale))

    /** Web `sortFileSearchItems` (flat list — no dirs-first rule). */
    fun sortSearchItems(
        items: List<FileSearchItem>,
        sort: DirectorySort,
        locale: Locale = Locale.getDefault(),
    ): List<FileSearchItem> = items.sortedWith(searchComparator(sort, locale))

    fun entriesComparator(
        sort: DirectorySort,
        locale: Locale = Locale.getDefault(),
    ): Comparator<DirectoryEntry> {
        val names = NameCollators.forLocale(locale)
        return Comparator { left, right ->
            val leftDir = left.type == "directory"
            val rightDir = right.type == "directory"
            when {
                leftDir != rightDir -> if (leftDir) -1 else 1
                // Directories have no meaningful size: keep them alphabetic.
                sort.field == DirectorySortField.SIZE && leftDir ->
                    compareNames(left.name, right.name, DirectorySortDirection.ASC, names)
                else -> entryFieldCompare(
                    left.name, left.modified, left.size,
                    right.name, right.modified, right.size,
                    sort, names,
                )
            }
        }
    }

    fun searchComparator(
        sort: DirectorySort,
        locale: Locale = Locale.getDefault(),
    ): Comparator<FileSearchItem> {
        val names = NameCollators.forLocale(locale)
        return Comparator { left, right ->
            entryFieldCompare(
                left.fileName, left.modified, left.size,
                right.fileName, right.modified, right.size,
                sort, names,
            )
        }
    }

    private fun entryFieldCompare(
        leftName: String,
        leftModified: Long?,
        leftSize: Long?,
        rightName: String,
        rightModified: Long?,
        rightSize: Long?,
        sort: DirectorySort,
        names: Collator,
    ): Int = when (sort.field) {
        DirectorySortField.NAME -> compareNames(leftName, rightName, sort.direction, names)
        DirectorySortField.MODIFIED ->
            compareOptionalNumbers(leftModified, rightModified, sort.direction)
                .takeIf { it != 0 }
                ?: compareNames(leftName, rightName, DirectorySortDirection.ASC, names)
        DirectorySortField.SIZE ->
            compareOptionalNumbers(leftSize, rightSize, sort.direction)
                .takeIf { it != 0 }
                ?: compareNames(leftName, rightName, DirectorySortDirection.ASC, names)
    }

    /** Web `compareOptionalNumbers`: missing values sink regardless of direction. */
    private fun compareOptionalNumbers(
        left: Long?,
        right: Long?,
        direction: DirectorySortDirection,
    ): Int {
        if (left == null && right == null) return 0
        if (left == null) return 1
        if (right == null) return -1
        return if (direction == DirectorySortDirection.ASC) left.compareTo(right) else right.compareTo(left)
    }

    private fun compareNames(
        left: String,
        right: String,
        direction: DirectorySortDirection,
        names: Collator,
    ): Int {
        val result = naturalNameCompare(left, right, names)
        return if (direction == DirectorySortDirection.ASC) result else -result
    }

    /** [naturalNameCompare] in the app's language (web passes `Locale` explicitly). */
    fun naturalNameCompare(left: String, right: String): Int =
        naturalNameCompare(left, right, NameCollators.forLocale(Locale.getDefault()))

    /**
     * Natural, language-aware comparison: alphanumeric runs compare
     * numerically (`file2` < `file10`), the letter chunks around them through
     * [names] (web `numeric: true` + the language's collation).
     *
     * The chunking is what keeps "numeric" faithful: a digit run is only ever
     * weighed against another digit run, so the collator never sees `10` as the
     * letter pair `1`,`0`. A digit run meeting a letter run sorts first, as
     * digits before letters is the collation every locale shares.
     */
    fun naturalNameCompare(left: String, right: String, names: Collator): Int {
        var li = 0
        var ri = 0
        while (li < left.length && ri < right.length) {
            val leftDigit = left[li].isDigit()
            val rightDigit = right[ri].isDigit()
            if (leftDigit && rightDigit) {
                val lEnd = digitRunEnd(left, li)
                val rEnd = digitRunEnd(right, ri)
                val cmp = compareDigitRuns(left.substring(li, lEnd), right.substring(ri, rEnd))
                if (cmp != 0) return cmp
                li = lEnd
                ri = rEnd
            } else if (leftDigit != rightDigit) {
                return if (leftDigit) -1 else 1
            } else {
                val lEnd = nonDigitRunEnd(left, li)
                val rEnd = nonDigitRunEnd(right, ri)
                val cmp = names.compare(left.substring(li, lEnd), right.substring(ri, rEnd))
                if (cmp != 0) return cmp
                li = lEnd
                ri = rEnd
            }
        }
        // Whoever still has characters left sorts after the exhausted prefix.
        return (left.length - li) - (right.length - ri)
    }

    private fun digitRunEnd(s: String, start: Int): Int {
        var i = start
        while (i < s.length && s[i].isDigit()) i++
        return i
    }

    private fun nonDigitRunEnd(s: String, start: Int): Int {
        var i = start
        while (i < s.length && !s[i].isDigit()) i++
        return i
    }

    /** Equal-value runs with different zero padding compare as equal. */
    private fun compareDigitRuns(left: String, right: String): Int {
        val lTrimmed = left.trimStart('0')
        val rTrimmed = right.trimStart('0')
        val byLength = lTrimmed.length.compareTo(rTrimmed.length)
        if (byLength != 0) return byLength
        return lTrimmed.compareTo(rTrimmed)
    }
}
