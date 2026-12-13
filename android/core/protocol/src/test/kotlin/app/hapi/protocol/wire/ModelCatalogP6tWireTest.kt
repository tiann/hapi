package app.hapi.protocol.wire

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlinx.serialization.json.Json

/**
 * P6t: the two wire facts the model page needed and did not have — a machine's
 * own groups (`ModelCatalogMachineStatus.groups`, `shared/src/modelCatalog.ts`)
 * and the hub's hourly counters of the calls its entry never kept a row for
 * (`ModelCallCounters.lastHour`).
 */
class ModelCatalogP6tWireTest {

    @Test
    fun `a machine's groups decode with what they are for`() {
        val json = """
            {
              "disabled": false,
              "catalog": {"revision": 3, "sources": [], "models": []},
              "machines": [{
                "machineId": "m-home",
                "name": "Home",
                "online": true,
                "capable": true,
                "collectedAt": 1,
                "lastReadError": null,
                "relayConnected": true,
                "claude": {"status": "managed"},
                "dsh": {"status": "routes"},
                "reachability": {},
                "holds": {"claude": "src_1", "dsh": ["src_1", "src_2"]},
                "groups": [
                  {"sourceId": "src_1", "name": "Primary", "agents": ["claude", "dsh"], "dsh": {"fixed": true}, "models": 4},
                  {"sourceId": "src_2", "name": "Backup", "agents": ["dsh"], "dsh": {"routes": ["backup-route"]}, "models": 2},
                  {"name": "own-route", "agents": ["dsh"], "routeModels": [{"id": "gpt-5", "name": "GPT-5"}], "models": 1}
                ]
              }]
            }
        """.trimIndent()

        val status = HapiJson.decodeFromString(ModelCatalogStatusResponse.serializer(), json)
        val groups = status.machines.single().groups
        assertEquals(3, groups?.size)
        assertEquals(listOf("claude", "dsh"), groups?.get(0)?.agents)
        assertEquals(true, groups?.get(0)?.dsh?.fixed)
        assertEquals(4, groups?.get(0)?.models)
        assertEquals(listOf("backup-route"), groups?.get(1)?.dsh?.routes)
        // A dsh route with no catalog gateway: no `sourceId`, and its models as the route lists them.
        assertNull(groups?.get(2)?.sourceId)
        assertEquals("gpt-5", groups?.get(2)?.routeModels?.single()?.id)
        assertEquals("GPT-5", groups?.get(2)?.routeModels?.single()?.name)
    }

    @Test
    fun `a hub that says nothing of groups decodes as no groups at all`() {
        val json = """
            {
              "machines": [{
                "machineId": "m1",
                "name": "Home",
                "online": true,
                "capable": false,
                "collectedAt": null,
                "lastReadError": null,
                "relayConnected": false,
                "claude": {"status": "legacy"},
                "dsh": {"status": "legacy"},
                "reachability": {},
                "holds": {"claude": null, "dsh": []}
              }]
            }
        """.trimIndent()

        val machine = HapiJson.decodeFromString(ModelCatalogStatusResponse.serializer(), json).machines.single()
        // Null, not an empty list: the page groups per machine only when some machine reports groups.
        assertNull(machine.groups)
    }

    @Test
    fun `the entry's counters carry the last hour, and default to none`() {
        val json = """
            {
              "retainedDays": 7,
              "calls": [],
              "refusedWithoutToken": {"total": 12, "lastHour": 3, "byReason": {"no-token": 9, "token-unknown": 3}},
              "rateLimited": {"total": 4, "lastHour": 1, "byScope": {"session": 3, "address": 1}}
            }
        """.trimIndent()

        val response = HapiJson.decodeFromString(ModelCallAuditResponse.serializer(), json)
        assertEquals(3L, response.refusedWithoutToken?.lastHour)
        assertEquals(1L, response.rateLimited?.lastHour)
        assertEquals(12L, response.refusedWithoutToken?.total)

        // A hub from before it counted these leaves the two out, and the page says nothing of them.
        val older = Json.decodeFromString(ModelCallAuditResponse.serializer(), """{"retainedDays":7,"calls":[]}""")
        assertNull(older.refusedWithoutToken)
        assertNull(older.rateLimited)

        // A counter without the hour reads zero rather than falling back to a guessed number.
        assertEquals(0L, ModelCallCounters(total = 7).lastHour)
    }
}
