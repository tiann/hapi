@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package app.hapi.companion.feature.directorybrowser

import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.MachineDirectoryEntry
import app.hapi.protocol.wire.MachineListDirectoryResponse
import app.hapi.protocol.wire.MachineMetadata
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest

/**
 * The browse page opens on the machine the new-session form used last (web
 * `WorkspaceBrowser.tsx:198-209`: `hapi:lastMachineId` → [app.hapi.companion.feature.newsession.NewSessionPrefs.lastMachineId]
 * here), and on the first machine when that name is gone — a remembered id that no
 * machine answers to is not an error, it is simply not a machine that is here.
 */
class RemoteDirectoryBrowserRememberedMachineTest {

    @Test
    fun `the remembered machine wins over the first one`() {
        assertEquals("laptop", openingMachine(MACHINES, initialMachineId = null, rememberedMachineId = "laptop")?.id)
    }

    @Test
    fun `an explicit machine outranks the remembered one`() {
        assertEquals("mac", openingMachine(MACHINES, initialMachineId = "mac", rememberedMachineId = "laptop")?.id)
    }

    @Test
    fun `a remembered machine that is gone falls back to the first browsable one`() {
        // "box" reports no workspace root, so it cannot be browsed; the stale id still falls back past it.
        assertEquals("mac", openingMachine(MACHINES, initialMachineId = null, rememberedMachineId = "gone")?.id)
        // With nothing remembered either, the same first browsable machine.
        assertEquals("mac", openingMachine(MACHINES, initialMachineId = null, rememberedMachineId = null)?.id)
    }

    @Test
    fun `a remembered rootless machine is opened as remembered, and no machine is none`() {
        // The remembered machine IS here: it opens even though it has nothing to list (the page says so).
        assertEquals("box", openingMachine(MACHINES, initialMachineId = null, rememberedMachineId = "box")?.id)
        // Only rootless machines left: the first of them, so the page can still say it has no roots.
        assertEquals("box", openingMachine(listOf(MACHINES.last()), initialMachineId = null, rememberedMachineId = null)?.id)
        assertNull(openingMachine(emptyList(), initialMachineId = null, rememberedMachineId = "mac"))
    }

    @Test
    fun `the page itself opens on the remembered machine and lists its first root`() = runTest {
        val calls = mutableListOf<Triple<String, String, Boolean>>()
        val controller = RemoteDirectoryBrowserController(
            scope = this,
            listDirectory = { machineId, path, includeHidden ->
                calls += Triple(machineId, path, includeHidden)
                MachineListDirectoryResponse(success = true, entries = listOf(MachineDirectoryEntry("repo", "directory")))
            },
            fallbackError = "Failed to browse directories",
        )
        controller.open(MACHINES, rememberedMachineId = "laptop")
        advanceUntilIdle()
        assertEquals("laptop", controller.state.value.machineId)
        assertEquals(listOf("/work/proj"), controller.state.value.roots)
        assertEquals(listOf(Triple("laptop", "/work/proj", false)), calls)

        // A remembered id the machine list no longer holds: the first browsable machine, its first root.
        controller.open(MACHINES, rememberedMachineId = "unplugged")
        advanceUntilIdle()
        assertEquals("mac", controller.state.value.machineId)
        assertEquals("/data/github/hapi", controller.state.value.path)
        assertEquals(Triple("mac", "/data/github/hapi", false), calls.last())
        controller.close()
    }

    private fun machine(id: String, host: String = id, roots: List<String>?): Machine = Machine(
        id = id,
        namespace = "default",
        seq = 1,
        createdAt = 1,
        updatedAt = 1,
        active = true,
        activeAt = 1,
        metadata = MachineMetadata(host = host, platform = "darwin", happyCliVersion = "0.36.7", displayName = null, homeDir = "/srv/ref", workspaceRoots = roots),
        metadataVersion = 1,
        runnerState = null,
        runnerStateVersion = 1,
    )

    /** The web reference's machines: two browsable, one that reports no workspace root at all. */
    private val MACHINES = listOf(
        machine("mac", host = "ref-local", roots = listOf("/data/github/hapi", "/data/github/notes")),
        machine("laptop", host = "ref-laptop", roots = listOf("/work/proj")),
        machine("box", host = "ref-box", roots = emptyList()),
    )
}
