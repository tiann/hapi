@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package app.hapi.companion.feature.directorybrowser

import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.MachineDirectoryEntry
import app.hapi.protocol.wire.MachineListDirectoryResponse
import app.hapi.protocol.wire.MachineMetadata
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest

/**
 * The directory browser page's state as the web's `WorkspaceBrowser` keeps it: the machine and root chosen, the
 * folder that is open, what a listing may change and when.
 */
class RemoteDirectoryBrowserControllerTest {
    @Test
    fun `path boundaries support POSIX drive and UNC paths`() {
        assertTrue(RemoteDirectoryPath.isWithinRoot("/workspace/repo", "/workspace"))
        assertFalse(RemoteDirectoryPath.isWithinRoot("/workspace-other/repo", "/workspace"))
        assertTrue(RemoteDirectoryPath.isWithinRoot("/workspace", "/"))
        assertTrue(RemoteDirectoryPath.isWithinRoot("c:\\Work\\Repo", "C:\\work"))
        assertFalse(RemoteDirectoryPath.isWithinRoot("C:\\workspace-other", "C:\\workspace"))
        assertTrue(RemoteDirectoryPath.isWithinRoot("\\\\SERVER\\Share\\Repo", "\\\\server\\share"))
        assertEquals("C:\\", RemoteDirectoryPath.parent("C:\\Users"))
        assertEquals("\\\\server\\share", RemoteDirectoryPath.parent("\\\\server\\share\\repo"))
    }

    /** What the page says of a machine and of a root, as the web works it out. */
    @Test
    fun `a machine is named and its roots summed up as the web does`() {
        val mac = machine("mac", host = "ref-local", name = "Ref Mac", roots = listOf("/data/github/hapi", "/data/github/notes"))
        val laptop = machine("laptop", host = "ref-laptop", roots = listOf("/Users/dev/proj"))
        val box = machine("01234567-abcd", host = "", roots = emptyList())
        assertEquals("Ref Mac", RemoteDirectoryPath.machineTitle(mac))
        assertEquals("ref-laptop", RemoteDirectoryPath.machineTitle(laptop))
        assertEquals("01234567", RemoteDirectoryPath.machineTitle(box))
        assertEquals("/data/github/hapi (+1)", RemoteDirectoryPath.machineRootsSummary(mac))
        assertEquals("/Users/dev/proj", RemoteDirectoryPath.machineRootsSummary(laptop))
        assertEquals("", RemoteDirectoryPath.machineRootsSummary(box))
        assertEquals("hapi", RemoteDirectoryPath.rootLabel("/data/github/hapi"))
        assertEquals("/", RemoteDirectoryPath.rootLabel("/"))
        assertEquals("C:", RemoteDirectoryPath.rootLabel("C:/"))
        assertEquals(listOf("/data/github/hapi", "/data/github/notes"), RemoteDirectoryPath.workspaceRoots(mac))
        assertEquals(emptyList(), RemoteDirectoryPath.workspaceRoots(box))
        assertTrue(RemoteDirectoryPath.sameFolder("/data/github/hapi/", "/data/github/hapi"))
    }

    /** The page opens on the form's machine and lists that machine's first root (web `initialMachineId` and the auto-load). */
    @Test
    fun `the page opens on the given machine and lists its first root`() = runTest {
        val calls = mutableListOf<Triple<String, String, Boolean>>()
        val controller = browser(calls)
        controller.open(MACHINES, initialMachineId = "laptop")
        advanceUntilIdle()
        val state = controller.state.value
        assertTrue(state.open)
        assertEquals("laptop", state.machineId)
        assertEquals(listOf("/Users/dev/proj"), state.roots)
        assertEquals(listOf(Triple("laptop", "/Users/dev/proj", false)), calls)
        assertEquals("/Users/dev/proj", state.path)
        assertEquals("/Users/dev/proj", state.selectedRoot)
        assertEquals(listOf("proj"), state.breadcrumbs.map { it.label })
        assertTrue(state.atRoot)
        assertFalse(state.canGoUp)
    }

    /** Another machine is a clean slate at its own first root; a root is listed; a folder is opened and left (web `handleEntryClick`, `handleGoUp`). */
    @Test
    fun `another machine starts again at its first root and a folder opens and closes`() = runTest {
        val calls = mutableListOf<Triple<String, String, Boolean>>()
        val controller = browser(calls)
        controller.open(MACHINES)
        advanceUntilIdle()
        assertEquals("mac", controller.state.value.machineId)
        assertEquals("/data/github/hapi", controller.state.value.path)
        assertEquals(listOf("/data/github/hapi", "/data/github/notes"), controller.state.value.roots)

        controller.navigate("/workspace-other")
        advanceUntilIdle()
        assertEquals(1, calls.size, "a folder outside the roots is not asked for")

        controller.navigateEntry("web")
        advanceUntilIdle()
        assertEquals("/data/github/hapi/web", controller.state.value.path)
        assertEquals(listOf("hapi", "web"), controller.state.value.breadcrumbs.map { it.label })
        assertFalse(controller.state.value.atRoot)
        assertTrue(controller.state.value.canGoUp)
        assertEquals(listOf("repo", "src"), controller.state.value.entries.map { it.name }, "folders only, by name")

        controller.navigateUp()
        advanceUntilIdle()
        assertEquals("/data/github/hapi", controller.state.value.path)
        assertEquals("/data/github/hapi", calls.last().second)

        controller.selectRoot("/data/github/notes")
        advanceUntilIdle()
        assertEquals("/data/github/notes", controller.state.value.path)
        assertEquals("/data/github/notes", controller.state.value.selectedRoot)
        assertEquals(listOf("notes"), controller.state.value.breadcrumbs.map { it.label })

        controller.selectMachine("laptop")
        advanceUntilIdle()
        assertEquals("laptop", controller.state.value.machineId)
        assertEquals(listOf("/Users/dev/proj"), controller.state.value.roots)
        assertEquals("/Users/dev/proj", controller.state.value.path)
        assertEquals(Triple("laptop", "/Users/dev/proj", false), calls.last())

        controller.selectMachine("laptop")
        advanceUntilIdle()
        assertEquals(5, calls.size, "the machine it is already on changes nothing")

        controller.close()
        assertFalse(controller.state.value.open)
    }

    /**
     * The folder that is open, its crumbs and its listing change together when the answer comes (web `loadDirectory`
     * sets the path with the entries): what is on screen stays until then, a failed listing leaves it there and says
     * why, and the answer to a request that was left is not listened to.
     */
    @Test
    fun `the open folder changes when its listing came and not before`() = runTest {
        val asked = mutableListOf<Pair<String, CompletableDeferred<MachineListDirectoryResponse>>>()
        val controller = RemoteDirectoryBrowserController(
            scope = this,
            listDirectory = { _, path, _ -> CompletableDeferred<MachineListDirectoryResponse>().also { asked += path to it }.await() },
            fallbackError = "Failed to browse directories",
        )
        fun answer(request: Int, entries: List<MachineDirectoryEntry>, error: String? = null) {
            assertTrue(asked[request].second.complete(MachineListDirectoryResponse(success = error == null, entries = entries, error = error)))
        }
        controller.open(MACHINES)
        advanceUntilIdle()
        answer(0, listOf(MachineDirectoryEntry("web", "directory")))
        advanceUntilIdle()
        assertEquals("/data/github/hapi", controller.state.value.path)

        controller.navigateEntry("web")
        advanceUntilIdle()
        assertTrue(controller.state.value.loading)
        assertEquals("/data/github/hapi", controller.state.value.path, "still the folder that is on screen")
        assertEquals(listOf("hapi"), controller.state.value.breadcrumbs.map { it.label })
        assertEquals(listOf("web"), controller.state.value.entries.map { it.name }, "and still its listing")

        answer(1, emptyList(), error = "Not a directory")
        advanceUntilIdle()
        assertFalse(controller.state.value.loading)
        assertEquals("Not a directory", controller.state.value.error)
        assertEquals("/data/github/hapi", controller.state.value.path)
        assertEquals(listOf("web"), controller.state.value.entries.map { it.name })

        // Two requests, the second replacing the first: only the one waited for counts.
        controller.navigateEntry("web")
        advanceUntilIdle()
        assertEquals(3, asked.size, "the request that will be left is on its way")
        controller.navigate("/data/github/hapi")
        advanceUntilIdle()
        assertEquals(listOf("/data/github/hapi", "/data/github/hapi/web", "/data/github/hapi/web", "/data/github/hapi"), asked.map { it.first })
        answer(2, listOf(MachineDirectoryEntry("src", "directory")))
        advanceUntilIdle()
        assertTrue(controller.state.value.loading, "the answer to the request that was left ends nothing")
        answer(3, listOf(MachineDirectoryEntry("web", "directory")))
        advanceUntilIdle()
        assertFalse(controller.state.value.loading)
        assertEquals("/data/github/hapi", controller.state.value.path)
        assertNull(controller.state.value.error)

        controller.navigateEntry("web")
        advanceUntilIdle()
        answer(4, listOf(MachineDirectoryEntry("src", "directory")))
        advanceUntilIdle()
        assertEquals("/data/github/hapi/web", controller.state.value.path)
        assertEquals(listOf("hapi", "web"), controller.state.value.breadcrumbs.map { it.label })
        assertEquals(listOf("src"), controller.state.value.entries.map { it.name })
        controller.close()
    }

    /** Web: a machine that reports no workspace root is not browsable — nothing is asked of it; and no machine means no machine. */
    @Test
    fun `a machine without roots is not browsable and no machine is none`() = runTest {
        val calls = mutableListOf<Triple<String, String, Boolean>>()
        val controller = browser(calls)
        controller.open(MACHINES, initialMachineId = "box")
        advanceUntilIdle()
        assertEquals("box", controller.state.value.machineId)
        assertEquals(emptyList(), controller.state.value.roots)
        assertFalse(controller.state.value.hasRoots)
        assertEquals("", controller.state.value.path)
        assertTrue(calls.isEmpty())

        controller.selectRoot("/somewhere")
        controller.navigateUp()
        controller.setIncludeHidden(true)
        advanceUntilIdle()
        assertTrue(calls.isEmpty(), "nothing to list, nothing to go up to, nothing to list again")

        controller.open(emptyList(), machinesLoading = true)
        advanceUntilIdle()
        assertNull(controller.state.value.machineId)
        assertTrue(controller.state.value.machinesLoading)
        assertTrue(calls.isEmpty())
    }

    /** The machine store's list reaches the open page: the roots of the machine may change, and the machine itself may go. */
    @Test
    fun `the machine list reaches the open page`() = runTest {
        val calls = mutableListOf<Triple<String, String, Boolean>>()
        val controller = browser(calls)
        controller.open(MACHINES)
        advanceUntilIdle()
        controller.navigateEntry("web")
        advanceUntilIdle()
        assertEquals("/data/github/hapi/web", controller.state.value.path)

        // The machine's roots change, the open folder still among them: nothing moves.
        controller.setMachines(MACHINES.map { if (it.id == "mac") it.withRoots(listOf("/data/github", "/data/github/notes")) else it })
        advanceUntilIdle()
        assertEquals(listOf("/data/github", "/data/github/notes"), controller.state.value.roots)
        assertEquals("/data/github", controller.state.value.selectedRoot)
        assertEquals("/data/github/hapi/web", controller.state.value.path)
        assertEquals(2, calls.size)

        // The roots no longer hold the open folder: the first of them is listed.
        controller.setMachines(MACHINES.map { if (it.id == "mac") it.withRoots(listOf("/srv")) else it })
        advanceUntilIdle()
        assertEquals("/srv", controller.state.value.path)
        assertEquals("/srv", controller.state.value.selectedRoot)

        // The machine being browsed is gone: the first one left, at its first root.
        controller.setMachines(MACHINES.filter { it.id != "mac" })
        advanceUntilIdle()
        assertEquals("laptop", controller.state.value.machineId)
        assertEquals("/Users/dev/proj", controller.state.value.path)
        assertEquals(Triple("laptop", "/Users/dev/proj", false), calls.last())

        controller.setMachines(emptyList())
        advanceUntilIdle()
        assertNull(controller.state.value.machineId)
        assertEquals("", controller.state.value.path)
    }

    @Test
    fun `show-hidden seeds from the provider and toggles notify the listener`() = runTest {
        var persisted = true
        val toggles = mutableListOf<Boolean>()
        val requestFlags = mutableListOf<Boolean>()
        val controller = RemoteDirectoryBrowserController(
            scope = this,
            listDirectory = { _, _, includeHidden ->
                requestFlags += includeHidden
                MachineListDirectoryResponse(success = true, entries = emptyList())
            },
            fallbackError = "Failed to browse directories",
            includeHiddenProvider = { persisted },
            onIncludeHiddenChange = { value ->
                persisted = value
                toggles += value
            },
        )

        // Seeded from the persisted value: the very first listing includes hidden.
        controller.open(MACHINES)
        advanceUntilIdle()
        assertTrue(controller.state.value.includeHidden)
        assertEquals(listOf(true), requestFlags)

        // Toggling both notifies the listener (the persistence write hook) and lists the folder again with the new flag.
        controller.setIncludeHidden(false)
        advanceUntilIdle()
        assertEquals(listOf(false), toggles)
        assertFalse(controller.state.value.includeHidden)
        assertEquals(listOf(true, false), requestFlags)

        // The provider value survives a close/reopen cycle.
        controller.close()
        controller.open(MACHINES)
        advanceUntilIdle()
        assertFalse(controller.state.value.includeHidden)
        assertEquals(listOf(true, false, false), requestFlags)
    }

    private fun CoroutineScope.browser(calls: MutableList<Triple<String, String, Boolean>>): RemoteDirectoryBrowserController =
        RemoteDirectoryBrowserController(
            scope = this,
            listDirectory = { machineId, path, includeHidden ->
                calls += Triple(machineId, path, includeHidden)
                MachineListDirectoryResponse(
                    success = true,
                    entries = when (path) {
                        "/data/github/hapi/web" -> listOf(MachineDirectoryEntry("src", "directory"), MachineDirectoryEntry("README.md", "file"), MachineDirectoryEntry("repo", "directory"))
                        else -> listOf(MachineDirectoryEntry("web", "directory"))
                    },
                )
            },
            fallbackError = "Failed to browse directories",
        )

    private fun machine(id: String, host: String = id, name: String? = null, roots: List<String>?): Machine = Machine(
        id = id,
        namespace = "default",
        seq = 1,
        createdAt = 1,
        updatedAt = 1,
        active = true,
        activeAt = 1,
        metadata = MachineMetadata(host = host, platform = "darwin", happyCliVersion = "0.36.7", displayName = name, homeDir = "/home/ref", workspaceRoots = roots),
        metadataVersion = 1,
        runnerState = null,
        runnerStateVersion = 1,
    )

    private fun Machine.withRoots(roots: List<String>): Machine = copy(metadata = metadata?.copy(workspaceRoots = roots))

    /** The web reference's machines (`webref/browse-shoot.cjs`). */
    private val MACHINES = listOf(
        machine("mac", host = "ref-local", name = "Ref Mac", roots = listOf("/data/github/hapi", "/data/github/notes")),
        machine("laptop", host = "ref-laptop", name = "Ref Laptop", roots = listOf("/Users/dev/proj")),
        machine("box", host = "ref-box", name = "Ref Box", roots = emptyList()),
    )
}
