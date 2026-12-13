package app.hapi.protocol.wire

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Decoding of `GET /api/hub-settings` and encoding of the PUT patch — the
 * owner-only switches behind Settings → General. Upstream carries only the
 * two sessionSummary fields; `autoTitlePerTurn` / `disablePeerTools` are
 * fork extensions (unmerged upstream), so an upstream response omits them
 * and the client must decode it with both null (UI hides those sections).
 */
class HubSettingsDecodingTest {

    @Test
    fun `decodes the fork shape with all four switches`() {
        val settings = HapiJson.decodeFromString(
            HubSettings.serializer(),
            """
            {
              "sessionSummaryContract": true,
              "sessionSummaryInChat": false,
              "autoTitlePerTurn": true,
              "disablePeerTools": false
            }
            """,
        )
        assertTrue(settings.sessionSummaryContract)
        assertFalse(settings.sessionSummaryInChat)
        assertEquals(true, settings.autoTitlePerTurn)
        assertEquals(false, settings.disablePeerTools)
    }

    /** ★ `peerSpawnDefaults` (Settings → General; batch 44): the create form opens on them, as the web's does. */
    @Test
    fun `decodes the peer spawn defaults`() {
        val settings = HapiJson.decodeFromString(
            HubSettings.serializer(),
            """
            {
              "sessionSummaryContract": false,
              "sessionSummaryInChat": false,
              "peerSpawnDefaults": {"agent": "claude", "permissionMode": "yolo", "models": {"claude": "sonnet"}}
            }
            """,
        )
        val defaults = settings.peerSpawnDefaults
        assertTrue(defaults != null)
        assertEquals("claude", defaults!!.agent)
        assertEquals("yolo", defaults.permissionMode)
        assertEquals(mapOf("claude" to "sonnet"), defaults.models)
    }

    @Test
    fun `a hub without peer spawn defaults decodes them null`() {
        val settings = HapiJson.decodeFromString(
            HubSettings.serializer(),
            """{"sessionSummaryContract": false, "sessionSummaryInChat": true}""",
        )
        assertNull(settings.peerSpawnDefaults)
    }

    @Test
    fun `upstream shape decodes with the fork extensions null`() {
        val settings = HapiJson.decodeFromString(
            HubSettings.serializer(),
            """{"sessionSummaryContract": false, "sessionSummaryInChat": true}""",
        )
        assertFalse(settings.sessionSummaryContract)
        assertTrue(settings.sessionSummaryInChat)
        assertNull(settings.autoTitlePerTurn)
        assertNull(settings.disablePeerTools)
    }

    @Test
    fun `unknown keys from a newer hub are ignored`() {
        val settings = HapiJson.decodeFromString(
            HubSettings.serializer(),
            """
            {
              "sessionSummaryContract": false,
              "sessionSummaryInChat": false,
              "autoTitlePerTurn": false,
              "disablePeerTools": true,
              "someFutureSwitch": true
            }
            """,
        )
        assertEquals(false, settings.autoTitlePerTurn)
        assertEquals(true, settings.disablePeerTools)
    }

    @Test
    fun `PUT patch omits unset fields`() {
        // `explicitNulls = false`: a single-field patch serializes to exactly
        // that field, satisfying the hub's "at least one field" refine.
        val json = HapiJson.encodeToString(
            UpdateHubSettingsRequest.serializer(),
            UpdateHubSettingsRequest(autoTitlePerTurn = true),
        )
        assertEquals("""{"autoTitlePerTurn":true}""", json)
    }

    @Test
    fun `empty PATCH serializes to an empty object`() {
        val json = HapiJson.encodeToString(
            UpdateHubSettingsRequest.serializer(),
            UpdateHubSettingsRequest(),
        )
        assertEquals("{}", json)
    }

    // ---------------------------------------------------- batch 53: the rest of the page's switches --

    /** A hub that predates these omits them: null, and the page hides that part. */
    @Test
    fun `decodes bots-only peer tools, the input-translation default and the telemetry level`() {
        val settings = HapiJson.decodeFromString(
            HubSettings.serializer(),
            """
            {
              "sessionSummaryContract": false,
              "sessionSummaryInChat": false,
              "peerToolsBotsOnly": true,
              "translateInputByDefault": true,
              "telemetryLevel": 1,
              "telemetryLevelSource": "env"
            }
            """,
        )
        assertEquals(true, settings.peerToolsBotsOnly)
        assertEquals(true, settings.translateInputByDefault)
        assertEquals(1, settings.telemetryLevel)
        assertEquals("env", settings.telemetryLevelSource)
        val older = HapiJson.decodeFromString(
            HubSettings.serializer(),
            """{"sessionSummaryContract": true, "sessionSummaryInChat": true}""",
        )
        assertNull(older.peerToolsBotsOnly)
        assertNull(older.translateInputByDefault)
        assertNull(older.telemetryLevel)
        assertNull(older.telemetryLevelSource)
    }

    @Test
    fun `a change carries only what it names - telemetry off included`() {
        assertEquals(
            """{"telemetryLevel":0}""",
            HapiJson.encodeToString(UpdateHubSettingsRequest.serializer(), UpdateHubSettingsRequest(telemetryLevel = 0)),
        )
        assertEquals(
            """{"peerToolsBotsOnly":true}""",
            HapiJson.encodeToString(UpdateHubSettingsRequest.serializer(), UpdateHubSettingsRequest(peerToolsBotsOnly = true)),
        )
        assertEquals(
            """{"translateInputByDefault":false}""",
            HapiJson.encodeToString(UpdateHubSettingsRequest.serializer(), UpdateHubSettingsRequest(translateInputByDefault = false)),
        )
    }

    @Test
    fun `quota auto refresh preserves explicit false and distinguishes an older hub`() {
        fun decode(extra: String = ""): HubSettings = HapiJson.decodeFromString(
            HubSettings.serializer(),
            """{"sessionSummaryContract":false,"sessionSummaryInChat":false$extra}""",
        )
        assertEquals(true, decode(""", "agentQuotaAutoRefresh":true""").agentQuotaAutoRefresh)
        assertEquals(false, decode(""", "agentQuotaAutoRefresh":false""").agentQuotaAutoRefresh)
        assertNull(decode().agentQuotaAutoRefresh)
    }

    @Test
    fun `quota auto refresh off is serialized as the only field in its patch`() {
        assertEquals(
            """{"agentQuotaAutoRefresh":false}""",
            HapiJson.encodeToString(
                UpdateHubSettingsRequest.serializer(),
                UpdateHubSettingsRequest(agentQuotaAutoRefresh = false),
            ),
        )
    }

    @Test
    fun `the features carry the GitHub PR awareness, and a change to it goes alone`() {
        val features = HapiJson.decodeFromString(
            FeaturesResponse.serializer(),
            """{"githubPrAwareness": {"enabled": true, "source": "env"}, "prChipDisplay": {"mode": "compact"}}""",
        )
        assertEquals(GithubPrAwarenessFeature(enabled = true, source = "env"), features.githubPrAwareness)
        val without = HapiJson.decodeFromString(FeaturesResponse.serializer(), """{"inputTranslation": {"available": false}}""")
        assertNull(without.githubPrAwareness)
        assertEquals(
            """{"githubPrAwareness":false}""",
            HapiJson.encodeToString(UpdateFeaturesRequest.serializer(), UpdateFeaturesRequest(githubPrAwareness = false)),
        )
    }

    // ------------------------------------------------ batch 54: the spawn defaults on the page --

    @Test
    fun `a change to the spawn defaults carries the three together, and only what is set`() {
        assertEquals(
            """{"peerSpawnDefaults":{"agent":"claude","permissionMode":"yolo","models":{"claude":"sonnet"}}}""",
            HapiJson.encodeToString(
                UpdateHubSettingsRequest.serializer(),
                UpdateHubSettingsRequest(peerSpawnDefaults = PeerSpawnDefaults(agent = "claude", permissionMode = "yolo", models = mapOf("claude" to "sonnet"))),
            ),
        )
        assertEquals(
            """{"peerSpawnDefaults":{"models":{"codex":""}}}""",
            HapiJson.encodeToString(
                UpdateHubSettingsRequest.serializer(),
                UpdateHubSettingsRequest(peerSpawnDefaults = PeerSpawnDefaults(models = mapOf("codex" to ""))),
            ),
        )
    }
}
