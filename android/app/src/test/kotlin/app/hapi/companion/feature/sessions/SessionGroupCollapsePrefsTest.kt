package app.hapi.companion.feature.sessions

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.runTest

/**
 * Pure encode/decode rules for the group-collapse blob (web
 * `collapseOverrides` Map twin) plus the in-memory fake's write-through —
 * the DataStore-backed behavior mirrors `DirectoryExpandPrefsTest`'s
 * round-trip via the same Preferences mechanics, so the pure layer is the
 * drift risk this file pins.
 */
class SessionGroupCollapsePrefsTest {

    @Test
    fun `encode emits a json object of group keys to booleans and decode restores it`() {
        val overrides = mapOf(
            "m1::/repo/app" to true,
            "m2::/repo/lib" to false,
        )
        assertEquals(
            """{"m1::/repo/app":true,"m2::/repo/lib":false}""",
            SessionGroupCollapsePrefs.encode(overrides),
        )
        assertEquals(overrides, SessionGroupCollapsePrefs.decode(SessionGroupCollapsePrefs.encode(overrides)))
    }

    @Test
    fun `decode degrades corrupt payloads to the empty map`() {
        assertEquals(emptyMap(), SessionGroupCollapsePrefs.decode(null))
        assertEquals(emptyMap(), SessionGroupCollapsePrefs.decode("not json at all"))
        assertEquals(emptyMap(), SessionGroupCollapsePrefs.decode("""["m1::/repo/app"]"""))
        assertEquals(emptyMap(), SessionGroupCollapsePrefs.decode("42"))
        // Non-boolean values drop out; boolean ones survive.
        assertEquals(
            mapOf("m1::/repo/app" to true),
            SessionGroupCollapsePrefs.decode("""{"m1::/repo/app":true,"bogus":"yes","nada":null}"""),
        )
    }

    @Test
    fun `in-memory fake writes overrides through and keeps explicit false`() = runTest {
        val prefs = InMemorySessionGroupCollapsePrefs()
        assertTrue(prefs.overrides("hub-a").first().isEmpty())

        prefs.setOverride("hub-a", "m1::/repo/app", true)
        prefs.setOverride("hub-a", "m2::/repo/lib", false)
        assertEquals(
            mapOf("m1::/repo/app" to true, "m2::/repo/lib" to false),
            prefs.overrides("hub-a").first(),
        )
        // Explicit false is a recorded choice, not a return to the default.
        prefs.setOverride("hub-a", "m1::/repo/app", false)
        assertEquals(
            mapOf("m1::/repo/app" to false, "m2::/repo/lib" to false),
            prefs.overrides("hub-a").first(),
        )
    }

    @Test
    fun `the section folds are their own keys and survive a round trip`() = runTest {
        val prefs = InMemorySessionGroupCollapsePrefs()
        assertTrue(prefs.sections("hub-a").first().isEmpty(), "a fresh account starts with both sections open")

        prefs.setSectionCollapsed("hub-a", SessionSectionFold.PINNED, true)
        prefs.setSectionCollapsed("hub-a", SessionSectionFold.IN_PROGRESS, false)
        assertEquals(
            mapOf("pinned" to true, "in-progress" to false),
            prefs.sections("hub-a").first(),
        )
        // Folding a section is not folding a group: the two blobs never share a
        // key, so a directory named "pinned" cannot shadow the section.
        assertTrue(prefs.overrides("hub-a").first().isEmpty())

        prefs.setOverride("hub-a", "m1::/repo/app", true)
        assertEquals(mapOf("m1::/repo/app" to true), prefs.overrides("hub-a").first())
        assertEquals(
            mapOf("pinned" to true, "in-progress" to false),
            prefs.sections("hub-a").first(),
            "a group write leaves the section folds alone",
        )

        // Unfolding is recorded too, so the next launch does not re-fold it.
        prefs.setSectionCollapsed("hub-a", SessionSectionFold.PINNED, false)
        assertEquals(mapOf("pinned" to false, "in-progress" to false), prefs.sections("hub-a").first())
    }

    @Test
    fun `section folds encode and decode with the same json rules as the groups`() {
        val folds = mapOf(SessionSectionFold.PINNED.storedKey to true)
        assertEquals("""{"pinned":true}""", SessionGroupCollapsePrefs.encode(folds))
        assertEquals(folds, SessionGroupCollapsePrefs.decode(SessionGroupCollapsePrefs.encode(folds)))
        assertEquals(emptyMap(), SessionGroupCollapsePrefs.decode("not json at all"))

        // Every foldable section has a key that can never be a group key
        // (`machineId::directory`): no "::" in it, and no two folds share one.
        val keys = SessionSectionFold.entries.map { it.storedKey }
        assertEquals(keys.size, keys.toSet().size)
        assertTrue(keys.none { "::" in it })
        assertEquals(SessionSectionKind.PINNED, SessionSectionFold.PINNED.kind)
        assertEquals(SessionSectionKind.IN_PROGRESS, SessionSectionFold.IN_PROGRESS.kind)
        kotlin.test.assertNull(SessionSectionFold.of(SessionSectionKind.DIRECTORY))
    }
}
