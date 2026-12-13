package app.hapi.data.store

import app.hapi.protocol.wire.HapiJson
import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.MachinesResponse
import java.io.File
import java.nio.file.Files
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.encodeToString
import okhttp3.mockwebserver.MockWebServer

/**
 * The machine id → name cache (web `useMachineLabels`): the store writes back
 * the names of every list it settles on, the cache is what a machine that went
 * offline keeps, and the backup codec is that same JSON map.
 */
class MachineLabelStoreTest {

    private fun machinesJson(vararg machines: Machine): String =
        HapiJson.encodeToString(MachinesResponse(machines.toList()))

    /** A machine with a display name of its own (the fixture's machines are host-named). */
    private fun named(id: String, name: String): Machine = machine(id).let { machine ->
        machine.copy(metadata = machine.metadata?.copy(displayName = name))
    }

    private fun labelFile(): File =
        File(Files.createTempDirectory("machine-labels").toFile(), "hapi_prefs.preferences_pb")

    /** One process: a preferences DataStore over [file] and the store that writes it. */
    private suspend fun withProcess(
        file: File,
        block: suspend (MachineLabelStore) -> Unit,
    ) {
        val job = Job()
        val scope = CoroutineScope(Dispatchers.IO + job)
        try {
            val dataStore = androidx.datastore.preferences.core.PreferenceDataStoreFactory.create(scope = scope) { file }
            block(MachineLabelStore(dataStore, scope))
        } finally {
            job.cancelAndJoin()
        }
    }

    @Test
    fun `refresh writes the names back and a machine that went offline keeps its own`() = runTest {
        val server = MockWebServer()
        server.start()
        try {
            withProcess(labelFile()) { labels ->
                val store = MachineStore(apiFor(server), backgroundScope, labelStore = labels)

                server.enqueueJson(machinesJson(named("m1", "Laptop"), machine("m2")))
                store.refresh()
                // A machine without a display name goes by its host, as on the web.
                assertEquals(mapOf("m1" to "Laptop", "m2" to "m2-host"), labels.labels.first { it.size == 2 })

                // The hub lists online runners only: the row disappears, its name does not.
                server.enqueueJson(machinesJson(machine("m2")))
                store.refresh()
                store.machines.first { list -> list.map { it.id } == listOf("m2") }
                assertEquals("Laptop", labels.labels.first { it["m1"] == "Laptop" }["m1"])
            }
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun `a rename lands in the cache, and the cache survives a cold start`() = runTest {
        val server = MockWebServer()
        server.start()
        val file = labelFile()
        try {
            withProcess(file) { labels ->
                val store = MachineStore(apiFor(server), backgroundScope, labelStore = labels)
                server.enqueueJson(machinesJson(named("m1", "Laptop")))
                store.refresh()
                labels.labels.first { it["m1"] == "Laptop" }

                // A rename arrives as the hub's own row; the cache follows the list.
                store.applyMachineEvent(
                    machineUpdatedEvent("m1", HapiJson.encodeToString(named("m1", "Desk")))
                )
                assertEquals("Desk", labels.labels.first { it["m1"] == "Desk" }["m1"])
            }

            // "Second process": the cache is still there for a machine the hub no longer lists.
            withProcess(file) { labels ->
                val store = MachineStore(apiFor(server), backgroundScope, labelStore = labels)
                assertTrue(store.machines.value.isEmpty())
                assertEquals("Desk", store.machineLabels.first { it.isNotEmpty() }["m1"])
            }
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun `a store without a cache answers an empty map`() = runTest {
        val server = MockWebServer()
        server.start()
        try {
            val store = MachineStore(apiFor(server), backgroundScope)
            server.enqueueJson(machinesJson(named("m1", "Laptop")))
            store.refresh()
            assertEquals(listOf("m1"), store.machines.value.map { it.id })
            assertTrue(store.machineLabels.value.isEmpty())
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun `the stored map is a JSON object of non-empty strings`() = runTest {
        assertEquals(emptyMap(), MachineLabelStore.decode(null))
        assertEquals(emptyMap(), MachineLabelStore.decode(""))
        assertEquals(emptyMap(), MachineLabelStore.decode("not json"))
        assertEquals(emptyMap(), MachineLabelStore.decode("[]"))
        assertEquals(emptyMap(), MachineLabelStore.decode("""{"m1":1,"m2":"","m3":null}"""))
        assertEquals(mapOf("m1" to "Laptop"), MachineLabelStore.decode("""{"m1":"Laptop"}"""))

        val map = mapOf("m1" to "箱 · 主机", "m2" to "Desk")
        assertEquals(map, MachineLabelStore.decode(MachineLabelStore.encode(map)))
        assertEquals(
            MachineLabelStore.encode(map),
            MachineLabelStore.sanitize("""{"m1":"箱 · 主机","m2":"Desk"}"""),
        )
    }

    @Test
    fun `an import without a usable string map or past the bound is no cache`() = runTest {
        assertNull(MachineLabelStore.sanitize(null))
        assertNull(MachineLabelStore.sanitize("{}"))
        assertNull(MachineLabelStore.sanitize("""{"m1":""}"""))
        // 72 KiB of UTF-8 — past the bound the Web-only residual values use.
        assertNull(MachineLabelStore.sanitize("""{"m1":"${"中".repeat(24_000)}"}"""))
    }

    @Test
    fun `live names win over the cache and only own names are merged`() = runTest {
        val cached = mapOf("gone" to "Laptop", "live" to "old name")
        val merged = mergeMachineLabels(
            listOf(
                machine("live").let { it.copy(metadata = it.metadata?.copy(displayName = "new name")) },
                machine("nameless").let { it.copy(metadata = it.metadata?.copy(host = "  ")) },
            ),
            cached,
        )
        // The offline machine keeps its name, the live row replaces it, and a
        // machine with no name of its own never enters the cache (the id prefix
        // stays the reader's fallback).
        assertEquals(mapOf("gone" to "Laptop", "live" to "new name"), merged)
        // No live rows at all: the cache is the answer.
        assertEquals(cached, mergeMachineLabels(emptyList(), cached))
    }
}
