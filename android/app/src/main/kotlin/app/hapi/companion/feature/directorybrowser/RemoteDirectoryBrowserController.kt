package app.hapi.companion.feature.directorybrowser

import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.MachineDirectoryEntry
import app.hapi.protocol.wire.MachineListDirectoryResponse
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

data class RemoteDirectoryBreadcrumb(
    val label: String,
    val path: String,
)

/**
 * What the directory browser page shows — the web's `/browse` (`WorkspaceBrowser`): the machines and the one being
 * browsed, that machine's workspace roots and the one selected, the folder that is open and the way back to the root,
 * its listing, and whether hidden folders are listed.
 */
data class RemoteDirectoryBrowserState(
    val open: Boolean = false,
    /** The machines (web `machines`), as the machine store has them. */
    val machines: List<Machine> = emptyList(),
    val machinesLoading: Boolean = false,
    /** The machine being browsed (web `machineId`); null when there is none. */
    val machineId: String? = null,
    /** The folder that is open (web `currentPath`); empty until one was listed. */
    val path: String = "",
    /** Web `workspaceRoots`: what the machine reports and nothing else — one that reports none is not browsable. */
    val roots: List<String> = emptyList(),
    /** The root the open folder is under (web `selectedRoot`). */
    val selectedRoot: String? = null,
    val breadcrumbs: List<RemoteDirectoryBreadcrumb> = emptyList(),
    val entries: List<MachineDirectoryEntry> = emptyList(),
    val loading: Boolean = false,
    val error: String? = null,
    val includeHidden: Boolean = false,
) {
    val machine: Machine?
        get() = machineId?.let { id -> machines.firstOrNull { it.id == id } }

    /** Web `workspaceRoots.length === 0` on a machine that is there: browsing is off for it. */
    val hasRoots: Boolean
        get() = roots.isNotEmpty()

    /** Web `atRoot`: the open folder is the selected root, so there is nowhere to go up to. */
    val atRoot: Boolean
        get() = selectedRoot != null && RemoteDirectoryPath.sameFolder(path, selectedRoot)

    /** Web `handleGoUp`: one step up, and never out of the selected root. */
    val canGoUp: Boolean
        get() {
            if (atRoot || selectedRoot == null) return false
            val parent = RemoteDirectoryPath.parent(path) ?: return false
            return RemoteDirectoryPath.isWithinRoot(parent, selectedRoot!!)
        }
}

/** Remote-path operations of the browser. */
object RemoteDirectoryPath {
    /**
     * Where a machine may be browsed from: its workspace roots; with none, its home directory (the app's own
     * fallback, which the web's `/browse` page does not have — [workspaceRoots] is what that page lists).
     */
    fun browseRoots(machine: Machine): List<String> {
        val workspaceRoots = machine.metadata?.workspaceRoots
            ?.filter { it.isNotBlank() }
            ?.distinct()
            .orEmpty()
        if (workspaceRoots.isNotEmpty()) return workspaceRoots
        return listOfNotNull(machine.metadata?.homeDir?.takeIf { it.isNotBlank() })
    }

    /** Web `machine.metadata?.workspaceRoots`, blank ones dropped. */
    fun workspaceRoots(machine: Machine?): List<String> =
        machine?.metadata?.workspaceRoots
            ?.filter { it.isNotBlank() }
            ?.distinct()
            .orEmpty()

    /**
     * Web `getMachineTitle`: the name it was given, its host, or the start of its id.
     */
    fun machineTitle(machine: Machine): String =
        machine.metadata?.displayName?.takeIf { it.isNotBlank() }
            ?: machine.metadata?.host?.takeIf { it.isNotBlank() }
            ?: machine.id.take(8)

    /** Web `getMachineRootsSummary`: nothing, the one root, or the first with how many more there are. */
    fun machineRootsSummary(machine: Machine): String {
        val roots = workspaceRoots(machine)
        if (roots.isEmpty()) return ""
        if (roots.size == 1) return roots[0]
        return "${roots[0]} (+${roots.size - 1})"
    }

    /** Web `buildBreadcrumbs`'s first crumb: the root's last name — `/` and `C:/` are their own. */
    fun rootLabel(root: String): String {
        val slashed = root.trim().replace('\\', '/')
        if (slashed == "/") return "/"
        if (Regex("^[A-Za-z]:/$").matches(slashed)) return slashed.dropLast(1)
        return slashed.trimEnd('/').substringAfterLast('/').ifEmpty { slashed }
    }

    /** Web `normalizePathForComparison`, then equal. */
    fun sameFolder(a: String, b: String): Boolean = normalize(a) == normalize(b)

    private fun normalize(value: String): String {
        val slashed = value.trim().replace('\\', '/')
        if (slashed == "/" || Regex("^[A-Za-z]:/$").matches(slashed)) return slashed
        return slashed.trimEnd('/')
    }

    fun join(parent: String, child: String): String {
        val separator = if (parent.contains('\\') && !parent.contains('/')) "\\" else "/"
        return if (parent.endsWith('/') || parent.endsWith('\\')) parent + child else parent + separator + child
    }

    fun parent(path: String): String? {
        val trimmed = path.trim()
        if (trimmed.isEmpty() || trimmed == "/" || Regex("^[A-Za-z]:[\\\\/]$").matches(trimmed)) return null
        val unc = trimmed.startsWith("\\\\") || trimmed.startsWith("//")
        val withoutTrailing = trimmed.trimEnd('/', '\\')
        if (unc) {
            val components = withoutTrailing.drop(2).split('/', '\\').filter { it.isNotEmpty() }
            if (components.size <= 2) return null
        }
        val index = maxOf(withoutTrailing.lastIndexOf('/'), withoutTrailing.lastIndexOf('\\'))
        if (index < 0) return null
        if (index == 0) return withoutTrailing.substring(0, 1)
        if (index == 2 && Regex("^[A-Za-z]:").containsMatchIn(withoutTrailing)) {
            return withoutTrailing.substring(0, 3)
        }
        return withoutTrailing.substring(0, index)
    }

    /** Lexical UI boundary; the runner remains authoritative and resolves symlinks. */
    fun isWithinRoot(path: String, root: String): Boolean {
        fun normalize(value: String): String {
            val slashed = value.trim().replace('\\', '/')
            val rootLength = if (Regex("^[A-Za-z]:/$").matches(slashed)) 3 else 1
            return if (slashed.length > rootLength) slashed.trimEnd('/') else slashed
        }

        val normalizedPath = normalize(path)
        val normalizedRoot = normalize(root)
        if (normalizedPath.isEmpty() || normalizedRoot.isEmpty()) return false
        val ignoreCase = Regex("^[A-Za-z]:").containsMatchIn(normalizedRoot) || normalizedRoot.startsWith("//")
        val rootPrefix = if (normalizedRoot.endsWith('/')) normalizedRoot else "$normalizedRoot/"
        return normalizedPath.equals(normalizedRoot, ignoreCase) ||
            normalizedPath.startsWith(rootPrefix, ignoreCase)
    }
}

/**
 * The machine the browse page opens on (web `WorkspaceBrowser`'s machine effect): the one it was handed, then the one
 * the new-session form used last (web reads `hapi:lastMachineId` from localStorage, the app its
 * [app.hapi.companion.feature.newsession.NewSessionPrefs.lastMachineId]), then the first machine that can be browsed
 * at all — one that reports no workspace root has nothing to list, so it is not a place to open on while another
 * machine is — and the first machine of any kind only when none can be browsed.
 */
internal fun openingMachine(
    machines: List<Machine>,
    initialMachineId: String?,
    rememberedMachineId: String?,
): Machine? =
    machines.firstOrNull { it.id == initialMachineId }
        ?: machines.firstOrNull { it.id == rememberedMachineId }
        ?: machines.firstOrNull { RemoteDirectoryPath.browseRoots(it).isNotEmpty() }
        ?: machines.firstOrNull()

/**
 * The directory browser page's state, as the web's `WorkspaceBrowser` keeps it: the machine and the root chosen, the
 * folder open and how the listing went. Consumers provide the machine list-directory request and decide what the
 * chosen folder is used for. Navigation is lexically confined to the roots; the runner performs the canonical
 * symlink-aware boundary check.
 */
class RemoteDirectoryBrowserController(
    private val scope: CoroutineScope,
    private val listDirectory: suspend (
        machineId: String,
        path: String,
        includeHidden: Boolean,
    ) -> MachineListDirectoryResponse,
    private val fallbackError: String,
    /**
     * Show-hidden seed, read at every [open] — the persisted preference
     * (web reads `hapi:workspaceBrowserShowHidden` at mount). Default: off.
     */
    private val includeHiddenProvider: () -> Boolean = { false },
    /** Show-hidden toggle notification (persist the new choice; web writes localStorage here). */
    private val onIncludeHiddenChange: (Boolean) -> Unit = {},
) {
    private val mutableState = MutableStateFlow(RemoteDirectoryBrowserState())
    val state: StateFlow<RemoteDirectoryBrowserState> = mutableState.asStateFlow()

    private var loadJob: Job? = null
    private var requestVersion = 0L

    /**
     * Opens the page on [machines] (the web mounts `WorkspaceBrowser` with an `initialMachineId`): that machine when it
     * is among them, else the one the new-session form used last ([rememberedMachineId]), else the first browsable
     * one; its first root is listed.
     */
    fun open(
        machines: List<Machine>,
        initialMachineId: String? = null,
        machinesLoading: Boolean = false,
        rememberedMachineId: String? = null,
    ) {
        close()
        mutableState.value = RemoteDirectoryBrowserState(
            open = true,
            machines = machines,
            machinesLoading = machinesLoading,
            machineId = firstMachine(machines, initialMachineId, rememberedMachineId)?.id,
            includeHidden = includeHiddenProvider(),
        )
        correctRoot()
    }

    fun close() {
        loadJob?.cancel()
        requestVersion += 1
        mutableState.value = RemoteDirectoryBrowserState()
    }

    /** The machine store's list changed while the page is open (the web's `useMachines` hands it new props). */
    fun setMachines(machines: List<Machine>, loading: Boolean = false) {
        val current = mutableState.value
        if (!current.open) return
        if (current.machineId != null && machines.none { it.id == current.machineId }) {
            // The machine being browsed is gone: the first one left, as the web falls back — and that one's first root.
            switchTo(firstMachine(machines, null))
        }
        mutableState.update { it.copy(machines = machines, machinesLoading = loading) }
        correctRoot()
    }

    /** Web `setMachineId`: another machine — its first root, a clean slate. */
    fun selectMachine(machineId: String) {
        val current = mutableState.value
        if (!current.open || machineId == current.machineId) return
        switchTo(current.machines.firstOrNull { it.id == machineId })
    }

    /** Web `setSelectedRoot`: the selected root's own listing follows. */
    fun selectRoot(root: String) {
        val current = mutableState.value
        if (!current.open || root !in current.roots) return
        mutableState.update { it.copy(selectedRoot = root) }
        // The chosen root stays (it is one of them); what follows is the listing of it.
        correctRoot()
    }

    fun navigate(path: String) {
        val current = mutableState.value
        if (!current.open || current.roots.none { RemoteDirectoryPath.isWithinRoot(path, it) }) return
        load(path)
    }

    fun navigateEntry(name: String) {
        navigate(RemoteDirectoryPath.join(mutableState.value.path, name))
    }

    fun navigateUp() {
        val current = mutableState.value
        if (!current.canGoUp) return
        load(RemoteDirectoryPath.parent(current.path) ?: return)
    }

    fun refresh() {
        val path = mutableState.value.path
        if (path.isNotBlank()) load(path)
    }

    fun setIncludeHidden(includeHidden: Boolean) {
        if (!mutableState.value.open) return
        mutableState.update { it.copy(includeHidden = includeHidden) }
        onIncludeHiddenChange(includeHidden)
        refresh()
    }

    private fun firstMachine(
        machines: List<Machine>,
        initialMachineId: String?,
        rememberedMachineId: String? = null,
    ): Machine? = openingMachine(machines, initialMachineId, rememberedMachineId)

    private fun switchTo(machine: Machine?) {
        loadJob?.cancel()
        requestVersion += 1
        mutableState.update {
            it.copy(
                machineId = machine?.id,
                roots = RemoteDirectoryPath.workspaceRoots(machine),
                selectedRoot = null,
                path = "",
                breadcrumbs = emptyList(),
                entries = emptyList(),
                loading = false,
                error = null,
            )
        }
        correctRoot()
    }

    /**
     * The web's effect on the machine's roots: the selected root is one of them or the first of them — none when there
     * are none —, and the selected root is listed whenever the open folder is not under it.
     */
    private fun correctRoot() {
        val current = mutableState.value
        val roots = RemoteDirectoryPath.workspaceRoots(current.machine)
        val selected = current.selectedRoot?.takeIf { roots.contains(it) } ?: roots.firstOrNull()
        if (roots != current.roots || selected != current.selectedRoot) {
            mutableState.update { it.copy(roots = roots, selectedRoot = selected) }
        }
        val root = selected ?: return
        if (current.machineId == null) return
        if (current.path.isNotBlank() && RemoteDirectoryPath.isWithinRoot(current.path, root)) return
        load(root)
    }

    /**
     * Lists [path] (web `loadDirectory`). The folder that is open, its crumbs and its listing change together when the
     * answer comes: until then the page keeps showing what it had, and a failed listing leaves it there with the error
     * said under the bar.
     */
    private fun load(path: String) {
        val current = mutableState.value
        val targetMachineId = current.machineId ?: return
        if (!current.open || current.roots.none { RemoteDirectoryPath.isWithinRoot(path, it) }) return
        loadJob?.cancel()
        val currentRequest = ++requestVersion
        val includeHidden = current.includeHidden
        mutableState.update { it.copy(loading = true, error = null) }
        loadJob = scope.launch {
            val response = try {
                listDirectory(targetMachineId, path, includeHidden)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                if (requestVersion != currentRequest) return@launch
                mutableState.update { it.copy(loading = false, error = error.message ?: fallbackError) }
                return@launch
            }
            if (requestVersion != currentRequest) return@launch
            if (!response.success) {
                mutableState.update { it.copy(loading = false, error = response.error ?: fallbackError) }
                return@launch
            }
            val roots = mutableState.value.roots
            mutableState.update {
                it.copy(
                    loading = false,
                    error = null,
                    path = path,
                    selectedRoot = roots.filter { root -> RemoteDirectoryPath.isWithinRoot(path, root) }.maxByOrNull { root -> root.length },
                    breadcrumbs = breadcrumbs(path, roots),
                    entries = response.entries.orEmpty()
                        .filter { entry -> entry.type == "directory" }
                        .sortedBy { entry -> entry.name.lowercase() },
                )
            }
        }
    }

    private fun breadcrumbs(path: String, roots: List<String>): List<RemoteDirectoryBreadcrumb> {
        val root = roots.filter { RemoteDirectoryPath.isWithinRoot(path, it) }.maxByOrNull { it.length }
            ?: return listOf(RemoteDirectoryBreadcrumb(RemoteDirectoryPath.rootLabel(path), path))
        val result = mutableListOf(RemoteDirectoryBreadcrumb(RemoteDirectoryPath.rootLabel(root), root))
        val relative = path.drop(root.length).trim('/', '\\')
        var cursor = root
        for (segment in relative.split('/', '\\').filter { it.isNotEmpty() }) {
            cursor = RemoteDirectoryPath.join(cursor, segment)
            result += RemoteDirectoryBreadcrumb(segment, cursor)
        }
        return result
    }
}
