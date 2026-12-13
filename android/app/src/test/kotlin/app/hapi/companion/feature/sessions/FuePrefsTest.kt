package app.hapi.companion.feature.sessions

import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.runTest
import org.junit.Rule
import org.junit.rules.TemporaryFolder

/**
 * First-sighting acknowledgements (web `use-fue.ts`): unseen until the operator
 * acknowledges the explainer, then acknowledged for good; the two features keep
 * their own state; the Web's own localStorage keys are the storage keys, so a
 * backup written by either client is the other's. `DataStoreFuePrefs` runs
 * against a real temp-file Preferences DataStore, cold start included
 * (CodeWrapPrefsTest pattern).
 */
class FuePrefsTest {

    @get:Rule
    val tmp = TemporaryFolder()

    private fun newScope(): CoroutineScope = CoroutineScope(Dispatchers.IO + SupervisorJob())

    private fun storeFile(name: String): File = File(tmp.root, "$name.preferences_pb")

    @Test
    fun `the storage keys are the web's own localStorage keys`() {
        assertEquals("hapi.fue.v1.session-list-view-menu", FueFeature.SESSION_LIST_VIEW_MENU.storageKey)
        assertEquals("hapi.fue.v1.session-list-search-scope", FueFeature.SESSION_LIST_SEARCH_SCOPE.storageKey)
        assertEquals(FueFeature.SESSION_LIST_VIEW_MENU, FueFeature.fromStorageKey("hapi.fue.v1.session-list-view-menu"))
        assertEquals(null, FueFeature.fromStorageKey("hapi.fue.v1.something-else"))
    }

    @Test
    fun `the composer and rename features carry the web's keys`() {
        // P6l: the four features web `useFue` introduces in the composer and the
        // rename dialog, under the same `hapi.fue.v1.*` keys.
        assertEquals("hapi.fue.v1.rich-composer-mentions", FueFeature.RICH_COMPOSER_MENTIONS.storageKey)
        assertEquals("hapi.fue.v1.scratchlist-toggle", FueFeature.SCRATCHLIST_TOGGLE.storageKey)
        assertEquals("hapi.fue.v1.composer-terminal-to-agent", FueFeature.COMPOSER_TERMINAL_TO_AGENT.storageKey)
        assertEquals("hapi.fue.v1.session-title-lock", FueFeature.SESSION_TITLE_LOCK.storageKey)
        for (feature in FueFeature.entries) {
            assertEquals(feature, FueFeature.fromStorageKey(feature.storageKey))
            assertTrue(feature.storageKey.startsWith("hapi.fue.v1."), "${feature.name} is not under the web prefix")
        }
        // Six features, six distinct keys.
        assertEquals(FueFeature.entries.size, FueFeature.entries.map { it.storageKey }.toSet().size)
    }

    @Test
    fun `each new feature is acknowledged on its own`() = runTest {
        val prefs = InMemoryFuePrefs()
        val composerFeatures = listOf(
            FueFeature.RICH_COMPOSER_MENTIONS,
            FueFeature.SCRATCHLIST_TOGGLE,
            FueFeature.COMPOSER_TERMINAL_TO_AGENT,
            FueFeature.SESSION_TITLE_LOCK,
        )
        for (feature in composerFeatures) {
            assertEquals(FueStatus.UNSEEN, feature.status(prefs.acknowledged.first(), engaging = null))
        }
        prefs.acknowledge(FueFeature.SCRATCHLIST_TOGGLE)
        assertEquals(setOf(FueFeature.SCRATCHLIST_TOGGLE), prefs.acknowledged.first())
        assertEquals(
            FueStatus.ACKNOWLEDGED,
            FueFeature.SCRATCHLIST_TOGGLE.status(prefs.acknowledged.first(), engaging = FueFeature.SCRATCHLIST_TOGGLE),
        )
        assertEquals(
            FueStatus.UNSEEN,
            FueFeature.SESSION_TITLE_LOCK.status(prefs.acknowledged.first(), engaging = null),
        )
    }

    @Test
    fun `nothing is acknowledged at first`() = runTest {
        val scope = newScope()
        try {
            val prefs = DataStoreFuePrefs(PreferenceDataStoreFactory.create(scope = scope) { storeFile("fresh") })
            assertEquals(emptySet(), prefs.acknowledged.first())
            for (feature in FueFeature.entries) {
                assertEquals(FueStatus.UNSEEN, feature.status(prefs.acknowledged.first(), engaging = null))
            }
        } finally {
            scope.coroutineContext[Job]?.cancelAndJoin()
        }
    }

    @Test
    fun `an acknowledgement survives a cold start and leaves the other feature alone`() = runTest {
        val file = storeFile("fue")

        val firstScope = newScope()
        try {
            val prefs = DataStoreFuePrefs(PreferenceDataStoreFactory.create(scope = firstScope) { file })
            prefs.acknowledge(FueFeature.SESSION_LIST_VIEW_MENU)
            assertEquals(setOf(FueFeature.SESSION_LIST_VIEW_MENU), prefs.acknowledged.first())
            assertEquals(
                FueStatus.ACKNOWLEDGED,
                FueFeature.SESSION_LIST_VIEW_MENU.status(prefs.acknowledged.first(), engaging = FueFeature.SESSION_LIST_VIEW_MENU),
            )
            assertEquals(FueStatus.UNSEEN, FueFeature.SESSION_LIST_SEARCH_SCOPE.status(prefs.acknowledged.first(), engaging = null))
        } finally {
            firstScope.coroutineContext[Job]?.cancelAndJoin()
        }

        val secondScope = newScope()
        try {
            val reopened = DataStoreFuePrefs(PreferenceDataStoreFactory.create(scope = secondScope) { file })
            assertEquals(setOf(FueFeature.SESSION_LIST_VIEW_MENU), reopened.acknowledged.first())
            reopened.acknowledge(FueFeature.SESSION_LIST_SEARCH_SCOPE)
            assertEquals(
                setOf(FueFeature.SESSION_LIST_VIEW_MENU, FueFeature.SESSION_LIST_SEARCH_SCOPE),
                reopened.acknowledged.first(),
            )
        } finally {
            secondScope.coroutineContext[Job]?.cancelAndJoin()
        }
    }

    @Test
    fun `the state machine follows the web's unseen, engaging, acknowledged`() {
        val feature = FueFeature.SESSION_LIST_VIEW_MENU
        assertEquals(FueStatus.UNSEEN, feature.status(acknowledged = emptySet(), engaging = null))
        // Engaging is the moment the operator first uses the affordance: the dot
        // settles and the explainer shows, but nothing is written yet.
        assertEquals(FueStatus.ENGAGING, feature.status(acknowledged = emptySet(), engaging = feature))
        // Acknowledged wins over a stale engagement (the web's `dismiss` sets the
        // terminal state and writes the key in one go).
        assertEquals(FueStatus.ACKNOWLEDGED, feature.status(acknowledged = setOf(feature), engaging = feature))
        // Another feature's engagement says nothing about this one.
        assertEquals(
            FueStatus.UNSEEN,
            feature.status(acknowledged = emptySet(), engaging = FueFeature.SESSION_LIST_SEARCH_SCOPE),
        )
    }

    @Test
    fun `the in-memory store drives the same states`() = runTest {
        val prefs = InMemoryFuePrefs()
        assertTrue(prefs.acknowledged.first().isEmpty())
        prefs.acknowledge(FueFeature.SESSION_LIST_SEARCH_SCOPE)
        assertEquals(setOf(FueFeature.SESSION_LIST_SEARCH_SCOPE), prefs.acknowledged.first())
    }
}
