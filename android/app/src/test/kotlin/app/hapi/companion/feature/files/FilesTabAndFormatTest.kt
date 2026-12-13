package app.hapi.companion.feature.files

import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import androidx.datastore.preferences.core.edit
import androidx.compose.ui.graphics.Color
import java.io.File
import java.time.ZoneOffset
import java.util.Locale
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.runTest
import org.junit.Rule
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** The files page's tab, remembered as the web remembers it (`hapi-files-tab`): round-trips and starts at 变更 on anything else. */
class FilesTabPrefsTest {

    @get:Rule
    val tmp = TemporaryFolder()

    private fun newScope(): CoroutineScope = CoroutineScope(Dispatchers.IO + SupervisorJob())

    private fun storeFile(name: String): File = File(tmp.root, "$name.preferences_pb")

    @Test
    fun `the tab round-trips and survives a cold start`() = runTest {
        val file = storeFile("tab")
        val firstScope = newScope()
        try {
            val prefs = FilesTabPrefs(PreferenceDataStoreFactory.create(scope = firstScope) { file })
            assertEquals(FilesTab.CHANGES, prefs.tab.first(), "never picked: the web's default")
            prefs.setTab(FilesTab.DIRECTORIES)
            assertEquals(FilesTab.DIRECTORIES, prefs.tab.first())
        } finally {
            firstScope.coroutineContext[Job]?.cancelAndJoin()
        }
        val secondScope = newScope()
        try {
            val prefs = FilesTabPrefs(PreferenceDataStoreFactory.create(scope = secondScope) { file })
            assertEquals(FilesTab.DIRECTORIES, prefs.tab.first())
            prefs.setTab(FilesTab.CHANGES)
            assertEquals(FilesTab.CHANGES, prefs.tab.first())
        } finally {
            secondScope.coroutineContext[Job]?.cancelAndJoin()
        }
    }

    @Test
    fun `an unknown stored value is the default`() = runTest {
        val scope = newScope()
        try {
            val dataStore = PreferenceDataStoreFactory.create(scope = scope) { storeFile("junk") }
            dataStore.edit { it[FilesTabPrefs.TAB_KEY] = "pictures" }
            assertEquals(FilesTab.CHANGES, FilesTabPrefs(dataStore).tab.first())
        } finally {
            scope.coroutineContext[Job]?.cancelAndJoin()
        }
    }
}

/**
 * What a file's line under its name says and what color its glyph takes, as the web's own
 * `lib/file-metadata.ts` and `components/FileIcon.tsx` have it.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class FilesUiFormatTest {
    private val secondOfDecember2026 = 1796169600000L // 2026-12-02 00:00:00 UTC

    @Test
    fun `the time is what Intl writes for year, two-digit month and day, two-digit hour and minute`() {
        // `Intl.DateTimeFormat('en', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })`
        assertEquals("12/02/2026, 12:00 AM", formatFileModified(secondOfDecember2026, Locale.US, ZoneOffset.UTC))
        // … and 'zh-CN': `2026/12/02 00:00`, as the web's own shots of the files page read.
        assertEquals("2026/12/02 00:00", formatFileModified(secondOfDecember2026, Locale.SIMPLIFIED_CHINESE, ZoneOffset.UTC))
        // Two-digit fields stay two-digit on the ninth.
        val tenth = 1796889900000L // 2026-12-10 08:05:00 UTC
        assertEquals(
            "12/10/2026, 08:05 AM",
            formatFileModified(tenth, Locale.US, ZoneOffset.UTC),
            twoDigitFields(android.text.format.DateFormat.getBestDateTimePattern(Locale.US, "yMMdjm")),
        )
    }

    @Test
    fun `the line joins what there is with a middle dot`() {
        assertEquals("2026/12/02 00:00 · 1.8 KB", formatFileMetadata(1840, secondOfDecember2026, Locale.SIMPLIFIED_CHINESE, ZoneOffset.UTC))
        assertEquals("1.8 KB", formatFileMetadata(1840, null, Locale.SIMPLIFIED_CHINESE, ZoneOffset.UTC))
        assertEquals("2026/12/02 00:00", formatFileMetadata(null, secondOfDecember2026, Locale.SIMPLIFIED_CHINESE, ZoneOffset.UTC))
        assertNull(formatFileMetadata(null, null))
    }

    @Test
    fun `the file glyph takes its extension's color and the hint color otherwise`() {
        val hint = Color(0xFF6B7280)
        assertEquals(Color(0xFF3178C6), fileExtensionColor("files.tsx", hint))
        assertEquals(Color(0xFFF59E0B), fileExtensionColor("package.json", hint))
        assertEquals(Color(0xFF64748B), fileExtensionColor("README.MD", hint), "the extension is matched without case")
        assertEquals(Color(0xFFF59E0B), fileExtensionColor(".json", hint), "a name that is only an extension")
        assertEquals(hint, fileExtensionColor("yarn.lock", hint))
        assertEquals(hint, fileExtensionColor("Makefile", hint))
        assertEquals(hint, fileExtensionColor(" archive.tar.gz ", hint), "only the last extension counts")
    }
}
