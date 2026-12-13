package app.hapi.protocol.wire

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.serialization.json.long

/**
 * The DSH model list on the wire (`shared/src/apiTypes.ts`
 * `DshModelsResponse`): which gateway a model lives on, whether the machine
 * can reach it and why not, and the model the session is on; and the
 * session's own gateway id in its metadata. The names are made up.
 */
class DshModelsWireTest {

    @Test
    fun `a dsh list from the catalog decodes with the gateway, reachability and reason of each row`() {
        val response = HapiJson.decodeFromString<DshModelsResponse>(
            """{"success":true,"catalogRevision":7,"availableModels":[
                {"modelId":"[\"hapi-11111111\",\"made-up-model\"]","name":"Made-up","sourceId":"src_aaaaaaaa","sourceName":"gw-home","available":true},
                {"modelId":"[\"hapi-22222222\",\"made-up-model\"]","name":"Made-up","sourceId":"src_bbbbbbbb","sourceName":"gw-away",
                 "available":false,"unavailableReason":"machine-offline","isCurrent":true}
            ]}""",
        )
        assertTrue(response.success)
        assertEquals(7L, response.catalogRevision)
        val rows = response.availableModels.orEmpty()
        assertEquals(2, rows.size)

        val home = rows[0]
        assertEquals("src_aaaaaaaa", home.sourceId)
        assertEquals("gw-home", home.sourceName)
        assertEquals(true, home.available)
        assertNull(home.unavailableReason)
        assertNull(home.isCurrent)

        val away = rows[1]
        assertEquals("src_bbbbbbbb", away.sourceId)
        assertEquals("gw-away", away.sourceName)
        assertEquals(false, away.available)
        assertEquals("machine-offline", away.unavailableReason)
        assertEquals(true, away.isCurrent)
    }

    @Test
    fun `a dsh list the runner answered itself decodes without the catalog's fields`() {
        val response = HapiJson.decodeFromString<DshModelsResponse>(
            """{"success":true,"availableModels":[{"modelId":"[\"gw-home\",\"made-up-model\"]","name":"Made-up"}],"currentModelId":"[\"gw-home\",\"made-up-model\"]"}""",
        )
        assertTrue(response.success)
        assertNull(response.catalogRevision)
        val row = response.availableModels!!.single()
        assertEquals("[\"gw-home\",\"made-up-model\"]", row.modelId)
        assertEquals("Made-up", row.name)
        assertNull(row.sourceId)
        assertNull(row.sourceName)
        assertNull(row.available)
        assertNull(row.unavailableReason)
        assertNull(row.isCurrent)
    }

    @Test
    fun `the session metadata keeps the id of the gateway its model is on`() {
        val metadata = HapiJson.decodeFromString<SessionMetadata>(
            """{"path":"/repo","host":"devbox","flavor":"claude","modelSourceId":"src_bbbbbbbb"}""",
        )
        assertEquals("src_bbbbbbbb", metadata.modelSourceId)
        assertNull(
            HapiJson.decodeFromString<SessionMetadata>("""{"path":"/repo","host":"devbox"}""").modelSourceId,
        )
    }
}
