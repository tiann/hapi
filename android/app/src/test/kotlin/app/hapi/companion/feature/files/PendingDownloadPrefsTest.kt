package app.hapi.companion.feature.files

import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import java.io.File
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

class PendingDownloadPrefsTest {

    @get:Rule
    val tmp = TemporaryFolder()

    private fun newScope(): CoroutineScope = CoroutineScope(Dispatchers.IO + SupervisorJob())

    private fun storeFile(name: String): File = File(tmp.root, "$name.preferences_pb")

    @Test
    fun `encode emits a json object and decode restores it`() {
        val request = PendingDownloadRequest("src/main.kt", "main.kt")
        assertEquals("""{"path":"src/main.kt","fileName":"main.kt"}""", PendingDownloadPrefs.encode(request))
        assertEquals(request, PendingDownloadPrefs.decode(PendingDownloadPrefs.encode(request)))
    }

    @Test
    fun `picker-launched marker round-trips and older payloads decode as not launched`() {
        val launched = PendingDownloadRequest("src/main.kt", "main.kt", pickerLaunched = true)
        assertEquals(
            """{"path":"src/main.kt","fileName":"main.kt","pickerLaunched":true}""",
            PendingDownloadPrefs.encode(launched),
        )
        assertEquals(launched, PendingDownloadPrefs.decode(PendingDownloadPrefs.encode(launched)))
        // Pre-marker payloads (written before this field existed) stay valid.
        assertEquals(false, PendingDownloadPrefs.decode("""{"path":"a","fileName":"a"}""")?.pickerLaunched)
        // A non-boolean marker degrades to "not launched" rather than failing.
        assertEquals(false, PendingDownloadPrefs.decode("""{"path":"a","fileName":"a","pickerLaunched":"yes"}""")?.pickerLaunched)
    }

    @Test
    fun `decode degrades corrupt payloads to no pending download`() {
        assertNull(PendingDownloadPrefs.decode(null))
        assertNull(PendingDownloadPrefs.decode("not json at all"))
        assertNull(PendingDownloadPrefs.decode("""["src/main.kt","main.kt"]"""))
        assertNull(PendingDownloadPrefs.decode("""{"path":"src/main.kt"}"""))
        assertNull(PendingDownloadPrefs.decode("""{"fileName":"main.kt"}"""))
        assertNull(PendingDownloadPrefs.decode("""{"path":"","fileName":"main.kt"}"""))
        assertNull(PendingDownloadPrefs.decode("""{"path":7,"fileName":"main.kt"}"""))
        assertNull(PendingDownloadPrefs.decode("42"))
    }

    @Test
    fun `request round-trips per owner, clears, and survives a cold start`() = runTest {
        val file = storeFile("pending_download")

        val firstScope = newScope()
        try {
            val prefs = PendingDownloadPrefs(PreferenceDataStoreFactory.create(scope = firstScope) { file })
            val filesOwner = "files:https://a.example:s1"
            val viewerOwner = "viewer:https://a.example:s1:src/app.ts"

            assertNull(prefs.pendingDownload(filesOwner).first())
            prefs.setPendingDownload(filesOwner, PendingDownloadRequest("notes.md", "notes.md"))
            prefs.setPendingDownload(viewerOwner, PendingDownloadRequest("src/app.ts", "app.ts"))
            assertEquals(PendingDownloadRequest("notes.md", "notes.md"), prefs.pendingDownload(filesOwner).first())
            assertEquals(PendingDownloadRequest("src/app.ts", "app.ts"), prefs.pendingDownload(viewerOwner).first())

            prefs.setPendingDownload(filesOwner, null)
            assertNull(prefs.pendingDownload(filesOwner).first())
            assertEquals(PendingDownloadRequest("src/app.ts", "app.ts"), prefs.pendingDownload(viewerOwner).first())
        } finally {
            firstScope.coroutineContext[Job]?.cancelAndJoin()
        }

        val secondScope = newScope()
        try {
            val prefs = PendingDownloadPrefs(PreferenceDataStoreFactory.create(scope = secondScope) { file })
            assertEquals(
                PendingDownloadRequest("src/app.ts", "app.ts"),
                prefs.pendingDownload("viewer:https://a.example:s1:src/app.ts").first(),
            )
        } finally {
            secondScope.coroutineContext[Job]?.cancelAndJoin()
        }
    }
}
