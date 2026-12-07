package app.hapi.data.auth

import app.cash.turbine.test
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.test.runTest

class HubRegistryTest {

    @Test
    fun `add normalizes activates and preserves order`() = runTest {
        val registry = HubRegistry(InMemoryHubRegistryStorage())

        registry.state.test {
            assertEquals(HubRegistryState(), awaitItem())

            assertEquals("https://hub.one", registry.addHub("HTTPS://Hub.One/some/path?x=1"))
            assertEquals(
                HubRegistryState(hubs = listOf("https://hub.one"), activeHubUrl = "https://hub.one"),
                awaitItem(),
            )

            assertEquals("https://hub.two:8443", registry.addHub("https://hub.two:8443/", makeActive = false))
            with(awaitItem()) {
                assertEquals(listOf("https://hub.one", "https://hub.two:8443"), hubs)
                assertEquals("https://hub.one", activeHubUrl)
            }

            // Re-adding an existing hub with makeActive just re-activates it.
            assertEquals("https://hub.two:8443", registry.addHub("https://hub.two:8443"))
            with(awaitItem()) {
                assertEquals(listOf("https://hub.one", "https://hub.two:8443"), hubs)
                assertEquals("https://hub.two:8443", activeHubUrl)
            }
        }
    }

    @Test
    fun `invalid urls are rejected`() = runTest {
        val registry = HubRegistry(InMemoryHubRegistryStorage())
        assertNull(registry.addHub("not a url"))
        assertNull(registry.addHub("http://x"))
        assertNull(registry.addHub("ftp://x"))
        assertEquals(HubRegistryState(), registry.state.value)
    }

    @Test
    fun `removing the active hub falls back to the first remaining`() = runTest {
        val registry = HubRegistry(InMemoryHubRegistryStorage())
        registry.addHub("https://a.example")
        registry.addHub("https://b.example")
        assertEquals("https://b.example", registry.activeHubUrl)

        assertTrue(registry.removeHub("https://b.example/ignored/path"))
        assertEquals(listOf("https://a.example"), registry.state.value.hubs)
        assertEquals("https://a.example", registry.activeHubUrl)

        assertTrue(registry.removeHub("https://a.example"))
        assertEquals(HubRegistryState(), registry.state.value)
        assertFalse(registry.removeHub("https://a.example"))
    }

    @Test
    fun `setActiveHub only accepts known hubs`() = runTest {
        val registry = HubRegistry(InMemoryHubRegistryStorage())
        registry.addHub("https://a.example")
        registry.addHub("https://b.example")

        assertTrue(registry.setActiveHub("https://a.example"))
        assertEquals("https://a.example", registry.activeHubUrl)
        assertFalse(registry.setActiveHub("https://unknown.example"))
        assertEquals("https://a.example", registry.activeHubUrl)
    }

    @Test
    fun `state round-trips through storage`() = runTest {
        val storage = InMemoryHubRegistryStorage()
        val first = HubRegistry(storage)
        first.addHub("https://a.example")
        first.addHub("https://b.example", makeActive = false)

        val second = HubRegistry(storage)
        second.load()
        assertEquals(first.state.value, second.state.value)
        assertEquals(listOf("https://a.example", "https://b.example"), second.state.value.hubs)
        assertEquals("https://a.example", second.activeHubUrl)
    }

    @Test
    fun `corrupt or inconsistent snapshots are sanitized`() = runTest {
        val corrupt = HubRegistry(InMemoryHubRegistryStorage("not json"))
        corrupt.load()
        assertEquals(HubRegistryState(), corrupt.state.value)

        // Active hub missing from the roster: falls back to the first entry.
        val inconsistent = HubRegistry(
            InMemoryHubRegistryStorage("""{"hubs":["https://a.example"],"activeHubUrl":"https://gone.example"}""")
        )
        inconsistent.load()
        assertEquals("https://a.example", inconsistent.activeHubUrl)

        // Upgrades drop legacy cleartext hubs and normalize the remaining HTTPS origins.
        val legacy = HubRegistry(
            InMemoryHubRegistryStorage(
                """{"hubs":["http://old.example","HTTPS://Keep.Example/path"],"activeHubUrl":"http://old.example"}"""
            )
        )
        legacy.load()
        assertEquals(
            HubRegistryState(hubs = listOf("https://keep.example"), activeHubUrl = "https://keep.example"),
            legacy.state.value,
        )
    }

    @Test
    fun `HubProfile fallbackUrls persist round-trip and stay backward compatible with legacy JSON`() = runTest {
        // Legacy JSON without fallbackUrlsByHub loads cleanly with empty fallbacks.
        val legacyStorage = InMemoryHubRegistryStorage(
            """{"hubs":["https://hub.example.com"],"activeHubUrl":"https://hub.example.com"}"""
        )
        val registry = HubRegistry(legacyStorage)
        registry.load()
        assertEquals(
            listOf(HubProfile(id = "https://hub.example.com", primaryUrl = "https://hub.example.com", fallbackUrls = emptyList())),
            registry.state.value.profiles,
        )

        // Parse comma-separated input (including bare host:port without scheme) and persist.
        val parsed = HubRegistry.parseFallbackUrlsInput(
            "backup1.example.com:8443, https://backup2.example.com/, http://insecure.drop, backup1.example.com:8443"
        )
        assertEquals(
            listOf("https://backup1.example.com:8443", "https://backup2.example.com"),
            parsed,
        )

        val stored = registry.setFallbackUrls(
            "https://hub.example.com",
            listOf("https://hub.example.com") + parsed,
        )
        assertEquals(listOf("https://backup1.example.com:8443", "https://backup2.example.com"), stored)
        // Primary identity & activeHubUrl are preserved.
        assertEquals("https://hub.example.com", registry.activeHubUrl)
        assertEquals(
            HubProfile(
                id = "https://hub.example.com",
                primaryUrl = "https://hub.example.com",
                fallbackUrls = listOf("https://backup1.example.com:8443", "https://backup2.example.com"),
            ),
            registry.state.value.activeProfile,
        )

        // Reloading from storage restores the exact fallbackUrls.
        val reloaded = HubRegistry(legacyStorage)
        reloaded.load()
        assertEquals(registry.state.value, reloaded.state.value)
        assertEquals(stored, reloaded.state.value.fallbackUrlsFor("https://hub.example.com"))
    }

    @Test
    fun `fallbackUrls exclude other paired hub origins to prevent cross-hub aliasing`() = runTest {
        val registry = HubRegistry(InMemoryHubRegistryStorage())
        registry.addHub("https://hub-a.example.com")
        registry.addHub("https://hub-b.example.com", makeActive = false)

        // Hub B's primary URL cannot be registered as a fallback for Hub A.
        val stored = registry.setFallbackUrls(
            "https://hub-a.example.com",
            listOf("https://hub-b.example.com", "https://backup-a.example.com"),
        )
        assertEquals(listOf("https://backup-a.example.com"), stored)

        // Pairing a URL that was previously a fallback of Hub A strips it from Hub A's fallbacks.
        registry.addHub("https://backup-a.example.com", makeActive = false)
        assertEquals(emptyList(), registry.state.value.fallbackUrlsFor("https://hub-a.example.com"))
    }
}
