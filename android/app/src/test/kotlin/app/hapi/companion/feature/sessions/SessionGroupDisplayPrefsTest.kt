package app.hapi.companion.feature.sessions

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.runTest

/**
 * A group's pin and renamed name (web `lib/groupSettings.ts`): what the
 * client stores, what it reads back, and how a bad payload degrades.
 */
class SessionGroupDisplayPrefsTest {

    @Test
    fun `a renamed group and a pinned one survive the round trip`() {
        val settings = GroupDisplaySettings(
            names = mapOf("m::/repo/app" to "Maru", "m::/repo/quiet" to "  padded  "),
            pinned = setOf("m::/repo/app"),
        )
        val decoded = SessionGroupDisplayPrefs.decode(SessionGroupDisplayPrefs.encode(settings))
        // Names are trimmed on the way in, as the web trims them.
        assertEquals(mapOf("m::/repo/app" to "Maru", "m::/repo/quiet" to "padded"), decoded.names)
        assertEquals(setOf("m::/repo/app"), decoded.pinned)
    }

    @Test
    fun `an empty setting is not stored`() {
        assertEquals("{}", SessionGroupDisplayPrefs.encode(GroupDisplaySettings()))
        val cleared = GroupDisplaySettings(names = mapOf("k" to "   "), pinned = emptySet())
        assertEquals("{}", SessionGroupDisplayPrefs.encode(cleared))
    }

    @Test
    fun `nothing readable reads as no settings`() {
        assertEquals(GroupDisplaySettings(), SessionGroupDisplayPrefs.decode(null))
        assertEquals(GroupDisplaySettings(), SessionGroupDisplayPrefs.decode("not json"))
        assertEquals(GroupDisplaySettings(), SessionGroupDisplayPrefs.decode("[]"))
        assertEquals(GroupDisplaySettings(), SessionGroupDisplayPrefs.decode("""{"k":"Maru"}"""))
        // A name that is not a string, and a pin that is not true, are ignored.
        assertEquals(GroupDisplaySettings(), SessionGroupDisplayPrefs.decode("""{"k":{"name":3,"pinned":"yes"}}"""))
    }

    @Test
    fun `the in-memory store names pins and clears per hub`() = runTest {
        val prefs = InMemorySessionGroupDisplayPrefs()
        assertTrue(prefs.settings("hub-a").first() == GroupDisplaySettings())

        prefs.setName("hub-a", "k", "Maru")
        prefs.setPinned("hub-a", "k", true)
        assertEquals(GroupDisplaySettings(names = mapOf("k" to "Maru"), pinned = setOf("k")), prefs.settings("hub-a").first())
        // Another hub hears nothing of it — the key is hub-scoped.
        assertEquals(GroupDisplaySettings(), prefs.settings("hub-b").first())

        prefs.setName("hub-a", "k", null)
        prefs.setPinned("hub-a", "k", false)
        assertEquals(GroupDisplaySettings(), prefs.settings("hub-a").first())
    }
}
