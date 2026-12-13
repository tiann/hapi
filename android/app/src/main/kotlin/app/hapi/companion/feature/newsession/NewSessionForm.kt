package app.hapi.companion.feature.newsession

import app.hapi.protocol.catalog.AgentFlavor
import app.hapi.protocol.catalog.PermissionMode
import app.hapi.protocol.catalog.PermissionModes
import app.hapi.protocol.wire.CodexModelSummary
import app.hapi.protocol.wire.LocalImportFlavor
import app.hapi.protocol.wire.LocalImportRequest
import app.hapi.protocol.wire.LocalSessionItem
import app.hapi.protocol.wire.PeerSpawnDefaults
import app.hapi.protocol.wire.SpawnSessionRequest
import kotlinx.serialization.Serializable

/**
 * New-session form model + the pure mapping/validation logic around it.
 * Everything here is Android-free so JVM tests can assert the exact spawn
 * body against `SpawnSessionRequestSchema`. Web reference:
 * `web/src/components/NewSession/index.tsx` (`handleCreate`).
 */
@Serializable
data class NewSessionForm(
    val machineId: String? = null,
    val directory: String = "",
    /** Flavor id from [AgentFlavor.CREATABLE]. */
    val agent: String = "claude",
    /** `'auto'` = no explicit model. Flavor-specific meaning: claude presets, codex/opencode/grok/copilot/kimi/pi catalog ids, agy/dsh catalog ids (dsh: opaque `["provider","model"]` tuples), cursor ACP wire ids (`auto` is still sent for cursor). */
    val model: String = "auto",
    /** Cursor only: the dual picker's base row (web `cursorSelectedBase`); wire lives in [model]. */
    val cursorSelectedBase: String = "auto",
    /** Claude launch effort; `'auto'` = omit. */
    val effort: String = "auto",
    /** Codex reasoning effort; `'default'` = omit. */
    val modelReasoningEffort: String = "default",
    /** Native permission mode for the flavors whose control is the mode select ([NewSessionLogic.usesNativePermissionSelect]). */
    val permissionMode: String = "default",
    /** HAPI YOLO preference for the one flavor still on the YOLO toggle ([NewSessionLogic.usesYoloToggleCreateForm]: Berry). */
    val yolo: Boolean = false,
    /** `'simple' | 'worktree'`. */
    val sessionType: String = SESSION_TYPE_SIMPLE,
    val worktreeName: String = "",
    /** `'standard' | 'fast'` (codex; only sent while the fast tier is visible). */
    val serviceTier: String = "standard",
    /** `'default' | 'plan'` (codex). */
    val collaborationMode: String = "default",
    /** `'interactive' | 'plan' | 'autopilot'` (copilot; always sent for copilot). */
    val copilotAgentMode: String = "interactive",
) {
    val trimmedDirectory: String get() = directory.trim()
}

const val SESSION_TYPE_SIMPLE = "simple"
const val SESSION_TYPE_WORKTREE = "worktree"

object NewSessionLogic {

    /**
     * Flavors sharing the codex-style native permission select (those with
     * Codex's mode list in `shared/src/flavors.ts`). Gemini is listed for
     * completeness though it is not creatable. Hermes renders through the
     * same select with its own option list (`HERMES_PERMISSION_MODES`);
     * without this entry it would fall back to the legacy YOLO toggle and
     * safe-yolo would be unreachable at create time. ZCode is the same
     * shape (`ZCODE_PERMISSION_MODES`; default/read-only/safe-yolo/yolo).
     */
    val CODEX_FAMILY_PERMISSION_AGENTS = setOf("codex", "gemini", "kimi", "copilot", "opencode", "dsh", "hermes", "zcode")

    fun usesCodexFamilyPermissionModes(flavor: String?): Boolean =
        flavor in CODEX_FAMILY_PERMISSION_AGENTS

    /**
     * Flavors whose permission control is the native-mode select: every flavor
     * with launch modes of its own except Berry, which has the YOLO toggle
     * (web `usesNativePermissionSelect`, from each flavor's
     * `permissionCreateFormModeSource` in `shared/src/flavors.ts`). Each
     * renders its own option list (`PermissionModes.forFlavor`): claude and
     * grok do not share the codex-family set; hermes and zcode go through the
     * same select (without them safe-yolo would be unreachable at create
     * time); Antigravity and Cursor do too since the web took their YOLO
     * toggle away (2026-12-04: the app still showed the toggle for them, and
     * sent `yolo` where the web sends `permissionMode`).
     */
    fun usesNativePermissionSelect(flavor: String?): Boolean =
        flavor == "claude" || flavor == "grok" || flavor == "agy" || flavor == "cursor" || usesCodexFamilyPermissionModes(flavor)

    /** The one flavor whose create form still carries the persistent YOLO preference (web `usesYoloToggleCreateForm`); Pi's permission is managed. */
    fun usesYoloToggleCreateForm(flavor: String?): Boolean = flavor == "berry"

    /**
     * `resolvePermissionModeForFlavor('default', flavor)`: what a form falls back to when nothing is
     * remembered or the remembered mode left the flavor's launch catalog. Default where the flavor has one;
     * Antigravity has no Default and starts on Request Review; a flavor with no launch modes (Pi) keeps the
     * word, which is never sent for it.
     */
    fun defaultPermissionMode(flavor: String?): String = resolvePermissionModeForFlavor("default", flavor)

    /** The modes the web calls YOLO (`YOLO_STYLE_PERMISSION_MODES`): the agent approves its own tool calls. */
    private val YOLO_STYLE_MODES = setOf("yolo", "safe-yolo", "bypassPermissions", "always-proceed")

    /** `YOLO_EQUIVALENTS`, in the web's order: the first one the flavor launches on is what a YOLO intent becomes. */
    private val YOLO_EQUIVALENTS = listOf("yolo", "always-proceed", "bypassPermissions")

    /** `isYoloStylePermissionMode`. */
    fun isYoloStylePermissionMode(mode: String?): Boolean = mode in YOLO_STYLE_MODES

    /**
     * `resolvePermissionModeForFlavor` (`shared/src/peerSpawnDefaults.ts`): maps a permission intent onto a mode
     * the flavor can launch with. A mode of its own stays; a YOLO one becomes the flavor's own YOLO (Claude's
     * `bypassPermissions`, Antigravity's `always-proceed`); anything else is Default, or Antigravity's Request
     * Review, or the first — and `default` for a flavor with no launch modes (Pi), which never sends it.
     */
    fun resolvePermissionModeForFlavor(mode: String, flavor: String?): String {
        val launch = PermissionModes.forFlavor(flavor).map { it.wireId }
        if (mode in launch) return mode
        if (mode == "safe-yolo" || mode in YOLO_EQUIVALENTS) {
            YOLO_EQUIVALENTS.firstOrNull { it in launch }?.let { return it }
        }
        if (launch.isEmpty()) return "default"
        if (flavor == "agy" && "request-review" in launch) return "request-review"
        if ("default" in launch) return "default"
        return launch.first()
    }

    /** `seedNewSessionFromPeerSpawnDefaults`: the hub's default agent, if this client can create it — else Claude. */
    fun hubDefaultAgent(defaults: PeerSpawnDefaults): String =
        defaults.agent?.takeIf { agent -> AgentFlavor.CREATABLE.any { it.id == agent } } ?: "claude"

    /** The hub's model for a flavor (`hubPeerSpawnDefaults.models[agent]?.trim()`): null when it has none. */
    fun hubModelFor(defaults: PeerSpawnDefaults?, agent: String): String? =
        defaults?.models?.get(agent)?.trim()?.ifEmpty { null }

    /** Whether [mode] is one of the flavor's launch modes (`isPermissionModeAllowedForFlavor`). */
    fun permissionModeAllowed(mode: String?, flavor: String?): Boolean =
        mode != null && PermissionModes.forFlavor(flavor).any { it.wireId == mode }

    /**
     * Flavors whose create-form permission choice lives in the single
     * `permissionMode` field that launch preferences remember (web
     * `usesSharedPermissionModeState`). Grok renders the same native select
     * but its Auto option depends on a machine capability, so its mode stays
     * out of the remembered launch settings on both platforms.
     */
    fun usesSharedPermissionModeState(flavor: String?): Boolean =
        usesNativePermissionSelect(flavor) && flavor != "grok"

    // ------------------------------------------------- launch preferences --

    /**
     * Capture of the form's launch defaults at spawn success (web builds
     * `preferredLaunchSettings` inline in `handleCreate`): the model/effort
     * fields verbatim, the cursor base row verbatim, the codex service tier
     * only while the fast tier was visible, and the permission mode only for
     * shared-mode flavors.
     */
    fun launchPreferenceFrom(
        form: NewSessionForm,
        codexFastTierVisible: Boolean = false,
    ): PreferredLaunchSettings = PreferredLaunchSettings(
        model = form.model,
        cursorSelectedBase = form.cursorSelectedBase,
        effort = form.effort,
        modelReasoningEffort = form.modelReasoningEffort,
        serviceTier = form.serviceTier.takeIf { form.agent == "codex" && codexFastTierVisible },
        permissionMode = form.permissionMode.takeIf { usesSharedPermissionModeState(form.agent) },
    )

    /**
     * Validation pass over a stored preference before prefill (web
     * `resolvePreferredLaunchSettings`):
     * - claude's static effort list rejects a stale id → the sentinel; a
     *   stored model passes through for every flavor, claude's included: its
     *   list is the hub's catalog's, and one the catalog dropped is kept and
     *   offered as "no longer listed" ([FlavorModelOptions.claudeModelOptions]),
     *   as the web keeps a saved Claude model; the others go to the live
     *   catalog's reconciliation ([reconcileCodexSelections] and co.);
     * - a stored cursor base degrades to `'auto'` unless it is a string (web:
     *   non-string → 'auto'; the live catalog reconciliation resets unlisted
     *   bases — [NewSessionViewModel.reconcileCursorSelections]);
     * - the codex service tier is kept only for codex and only as
     *   `fast`/`standard` (the live catalog reconciliation resets `fast` when
     *   the model stops advertising it);
     * - opencode's reasoning effort validates against the static list minus
     *   `xhigh` (web drops that row for opencode);
     * - a stored permission mode that is absent from the flavor's launch
     *   catalog falls back to the flavor's own default
     *   ([defaultPermissionMode]; never to a stale toggle); non
     *   shared-mode flavors resolve to null (not remembered).
     * - with nothing remembered, the hub's default permission mode for the
     *   flavor ([hubPermissionMode], Settings → General; its stock one is
     *   Yolo) — as on the web since 2026-12-04 (batch 44).
     */
    fun resolvePreferredLaunchSettings(
        agent: String?,
        stored: PreferredLaunchSettings?,
        hubPermissionMode: String? = null,
    ): PreferredLaunchSettings {
        val model = stored?.model ?: "auto"
        val cursorSelectedBase = stored?.cursorSelectedBase ?: "auto"
        val effort = if (agent == "claude") {
            stored?.effort?.takeIf { it in NewSessionCatalogs.CLAUDE_EFFORTS.map(OptionItem::value) } ?: "auto"
        } else {
            stored?.effort ?: "auto"
        }
        val modelReasoningEffort = if (agent == "opencode") {
            stored?.modelReasoningEffort
                ?.takeIf { it in NewSessionCatalogs.CODEX_REASONING_EFFORTS.map(OptionItem::value) - "xhigh" }
                ?: "default"
        } else {
            stored?.modelReasoningEffort ?: "default"
        }
        val serviceTier = stored?.serviceTier
            ?.takeIf { agent == "codex" && (it == "fast" || it == "standard") }
        // With nothing remembered the hub's default permission mode is the one (web `hubMode`): mapped onto the
        // flavor, when that is a mode of its own — the stock `yolo` is Claude's `bypassPermissions`.
        val permissionMode = if (usesSharedPermissionModeState(agent)) {
            val remembered = stored?.permissionMode
            val hubMode = hubPermissionMode?.let { resolvePermissionModeForFlavor(it, agent) }
            when {
                remembered != null && permissionModeAllowed(remembered, agent) -> remembered
                remembered != null -> defaultPermissionMode(agent)
                hubMode != null && permissionModeAllowed(hubMode, agent) -> hubMode
                else -> defaultPermissionMode(agent)
            }
        } else {
            null
        }
        return PreferredLaunchSettings(
            model = model,
            cursorSelectedBase = cursorSelectedBase,
            effort = effort,
            modelReasoningEffort = modelReasoningEffort,
            serviceTier = serviceTier,
            permissionMode = permissionMode,
        )
    }

    /**
     * Exact spawn body (`POST /api/machines/:id/spawn`), field-for-field port
     * of the web `handleCreate` mapping:
     * - `model` for every flavor picker: claude presets, codex/opencode/grok/
     *   copilot/kimi/pi/agy/dsh catalog ids (only when not `'auto'`); cursor always
     *   sends — `'auto'` or the exact wire id;
     * - `effort` for claude/grok/pi when not `'auto'`; `modelReasoningEffort`
     *   for codex/opencode when not `'default'`;
     * - `yolo` only for flavors still on the YOLO toggle (not
     *   `usesNativePermissionSelect`) — **including `false`**;
     * - `permissionMode` for every `usesNativePermissionSelect` flavor —
     *   including `'default'`;
     * - `sessionType` always; `worktreeName` only for worktree and non-blank;
     * - `serviceTier` only while the codex fast tier is visible (then also
     *   `'standard'`); `collaborationMode` only when not `'default'`;
     * - `copilotAgentMode` always for copilot;
     * - `startingMode` omitted = the runner's `'remote'` default (v1 fixes
     *   remote; pty is deferred, matching the web create form).
     *
     * Unlike web, Android has no persistent YOLO preference to migrate: the
     * toggle only lives in the in-memory form / a draft that is deleted on
     * success, so there is nothing to bridge into `permissionMode` here.
     */
    fun buildSpawnRequest(form: NewSessionForm, codexFastTierVisible: Boolean): SpawnSessionRequest {
        val agent = form.agent
        val resolvedModel = when (agent) {
            // Cursor pins Auto explicitly instead of omitting `--model`.
            "cursor" -> form.model.trim().ifEmpty { "auto" }
            // dsh model ids are opaque ACP config-option values
            // (`["provider","model"]` tuples) sent back verbatim.
            "claude", "codex", "opencode", "agy", "grok", "copilot", "kimi", "pi", "dsh" ->
                form.model.trim().takeIf { it.isNotEmpty() && it != "auto" }
            else -> null
        }
        return SpawnSessionRequest(
            directory = form.trimmedDirectory,
            agent = agent,
            model = resolvedModel,
            effort = if ((agent == "claude" || agent == "grok" || agent == "pi") && form.effort != "auto") {
                form.effort
            } else {
                null
            },
            modelReasoningEffort = if ((agent == "codex" || agent == "opencode") && form.modelReasoningEffort != "default") {
                form.modelReasoningEffort
            } else {
                null
            },
            yolo = if (usesNativePermissionSelect(agent)) null else form.yolo,
            // Only a mode of the flavor's own catalog goes out: Antigravity has no `default` (the hub would refuse it).
            permissionMode = if (usesNativePermissionSelect(agent)) {
                form.permissionMode.takeIf { permissionModeAllowed(it, agent) } ?: defaultPermissionMode(agent)
            } else {
                null
            },
            sessionType = form.sessionType,
            worktreeName = if (form.sessionType == SESSION_TYPE_WORKTREE) {
                form.worktreeName.trim().ifEmpty { null }
            } else {
                null
            },
            serviceTier = if (agent == "codex" && codexFastTierVisible) form.serviceTier else null,
            collaborationMode = if (agent == "codex" && form.collaborationMode != "default") {
                form.collaborationMode
            } else {
                null
            },
            copilotAgentMode = if (agent == "copilot") form.copilotAgentMode else null,
            startingMode = null,
        )
    }

    // ------------------------------------------------- history import --

    /**
     * What Create sends to import the session chosen on the strip of Claude, Cursor, OpenCode or DSH (web
     * `handleCreate`, the flavor's branch): the session, its own cwd (the form's only when it has none), and the
     * machine the list came from (the form's as the fallback) — with the form's launch choices, because the
     * reopen that follows launches with what the import persisted. Claude: its model (null clears one), its
     * effort (null likewise) and its permission mode. DSH: its model, its permission mode, and a reasoning
     * effort only when one was picked. OpenCode: its model, its reasoning effort (null when Default) and its
     * permission mode. Cursor: nothing of these — its import verifies the chat and takes no launch config.
     */
    fun buildLocalImportRequest(
        flavor: LocalImportFlavor,
        form: NewSessionForm,
        selected: LocalSessionItem,
        formMachineId: String,
        importMachineId: String?,
    ): LocalImportRequest {
        val model = form.model.trim().takeIf { it.isNotEmpty() && it != "auto" }
        val reasoningEffort = form.modelReasoningEffort.takeIf { it != "default" }
        val agent = flavor.route
        return LocalImportRequest(
            sessionIds = listOf(selected.id),
            cwd = selected.cwd ?: form.trimmedDirectory.ifEmpty { null },
            machineId = importMachineId ?: formMachineId,
            includeModel = flavor != LocalImportFlavor.Cursor,
            model = model,
            includeEffort = flavor == LocalImportFlavor.Claude,
            effort = form.effort.takeIf { it != "auto" },
            includeModelReasoningEffort = flavor == LocalImportFlavor.Opencode || (flavor == LocalImportFlavor.Dsh && reasoningEffort != null),
            modelReasoningEffort = reasoningEffort,
            includePermissionMode = flavor != LocalImportFlavor.Cursor,
            // Only a mode of the flavor's own catalog goes out: the hub refuses any other.
            permissionMode = form.permissionMode.takeIf { permissionModeAllowed(it, agent) } ?: defaultPermissionMode(agent),
        )
    }

    // ------------------------------------------------------- autocomplete --

    /** Parent listing target for the autocomplete dropdown. */
    data class ParentQuery(
        /** Absolute directory to `POST list-directory`. */
        val parent: String,
        /** Typed tail the entries are prefix-filtered by (case-insensitive). */
        val prefix: String,
        /** Separator used by the typed path; suggestions preserve it. */
        val separator: String = "/",
    )

    /**
     * Derives the list-directory request from the typed text: list the parent
     * of the path segment being typed. Only absolute paths autocomplete
     * (the hub lists runner-local absolute paths).
     *
     * `/data/gi` → list `/data`, prefix `gi`; `/data/` → list `/data`, no
     * prefix; `/` → list `/`; relative text → null (no request).
     */
    fun parentQuery(input: String): ParentQuery? {
        val text = input.trim()
        val isPosix = text.startsWith("/")
        val isDrive = Regex("^[A-Za-z]:[\\\\/].*").matches(text)
        val isUnc = text.startsWith("\\\\") || text.startsWith("//")
        if (!isPosix && !isDrive && !isUnc) return null

        val lastForward = text.lastIndexOf('/')
        val lastBackward = text.lastIndexOf('\\')
        val separatorIndex = maxOf(lastForward, lastBackward)
        if (separatorIndex < 0) return null
        val separator = text[separatorIndex].toString()
        val rawParent = text.substring(0, separatorIndex)
        val parent = when {
            separatorIndex == 0 -> separator
            Regex("^[A-Za-z]:$").matches(rawParent) -> rawParent + separator
            rawParent.isEmpty() && isUnc -> separator + separator
            else -> rawParent
        }
        return ParentQuery(
            parent = parent,
            prefix = text.substring(separatorIndex + 1),
            separator = separator,
        )
    }

    /**
     * Joins a listed entry back into a full suggestion path, then filters
     * to directories matching the typed prefix, capped like the web (8).
     */
    fun buildSuggestions(
        query: ParentQuery,
        entries: List<app.hapi.protocol.wire.MachineDirectoryEntry>,
        limit: Int = 8,
    ): List<String> {
        val base = if (query.parent.endsWith('/') || query.parent.endsWith('\\')) {
            query.parent
        } else {
            query.parent + query.separator
        }
        return entries.asSequence()
            .filter { it.type == "directory" }
            .filter { it.name.startsWith(query.prefix, ignoreCase = true) }
            .map { "$base${it.name}" }
            .take(limit)
            .toList()
    }

    // ------------------------------------------------------- recent paths --

    /** LRU cap per machine (web caps at 5; native chips fit a couple more). */
    const val MAX_RECENT_PATHS = 8

    /** Dedupe-to-front LRU push (web `addRecentPath`). Blank input is a no-op. */
    fun pushRecent(existing: List<String>, path: String, cap: Int = MAX_RECENT_PATHS): List<String> {
        val trimmed = path.trim()
        if (trimmed.isEmpty()) return existing
        return (listOf(trimmed) + existing.filter { it != trimmed }).take(cap)
    }

    // ---------------------------------------------------------- worktree --

    /**
     * Client-side worktree-name check. The runner slugs the name to
     * `[a-z0-9-]` (`cli/src/runner/worktree.ts` `toSlug`); a name with no
     * alphanumeric characters slugs to nothing and the spawn fails server
     * side, so reject it up front. Empty is fine — the runner generates a
     * `MMDD-xxxx` default.
     */
    fun worktreeNameError(name: String): String? {
        val trimmed = name.trim()
        if (trimmed.isEmpty()) return null
        return if (trimmed.none { it.isLetterOrDigit() }) {
            "Name needs at least one letter or digit"
        } else {
            null
        }
    }

    // ------------------------------------------------------ codex catalog --

    /** Active catalog entry for [model] (`'auto'` → the default row). */
    fun resolveCodexModel(models: List<CodexModelSummary>, model: String): CodexModelSummary? {
        val normalized = model.trim()
        if (normalized.isEmpty() || normalized == "auto") {
            return models.firstOrNull { it.isDefault } ?: models.firstOrNull()
        }
        return models.firstOrNull { it.id == normalized }
    }

    /**
     * `codexModelAdvertisesFastTier`: the fast-mode control only appears when
     * the active model's catalog row advertises a fast service tier. Empty
     * catalog → hidden (no authoritative answer yet).
     */
    fun codexModelAdvertisesFastTier(model: String, models: List<CodexModelSummary>): Boolean {
        if (models.isEmpty()) return false
        val normalized = model.trim().lowercase()
        val active = if (normalized.isNotEmpty() && normalized != "auto") {
            models.firstOrNull { it.id.trim().lowercase() == normalized }
        } else {
            models.firstOrNull { it.isDefault }
        }
        return active?.serviceTiers?.any { it.trim().contains("fast", ignoreCase = true) } == true
    }

    /**
     * Supported reasoning efforts of the active codex model, normalized
     * (trim/lowercase/dedupe — `getCodexModelReasoningEfforts`); null when the
     * catalog does not advertise any (fall back to the static list).
     */
    fun codexReasoningEfforts(models: List<CodexModelSummary>, model: String): List<String>? {
        val efforts = resolveCodexModel(models, model)?.supportedReasoningEfforts ?: return null
        val normalized = efforts.map { it.trim().lowercase() }.filter { it.isNotEmpty() }.distinct()
        return normalized.ifEmpty { null }
    }

    // ------------------------------------------------------------- drafts --

    /**
     * Draft sanitization on restore (web `loadNewSessionFormDraft`): an
     * uncreatable/unknown agent coerces to claude and drops the
     * agent-dependent fields; a permission mode outside the flavor's catalog
     * resets to the flavor's own default (web: `resolvePermissionModeForFlavor('default', …)`).
     */
    fun sanitizeDraft(draft: NewSessionForm): NewSessionForm {
        val creatable = AgentFlavor.CREATABLE.any { it.id == draft.agent }
        val base = if (creatable) draft else NewSessionForm(
            machineId = draft.machineId,
            directory = draft.directory,
            agent = "claude",
            yolo = draft.yolo,
            sessionType = draft.sessionType,
            worktreeName = draft.worktreeName,
        )
        val allowedModes = PermissionModes.forFlavor(base.agent).map { it.wireId }
        val sessionType = if (base.sessionType == SESSION_TYPE_WORKTREE) SESSION_TYPE_WORKTREE else SESSION_TYPE_SIMPLE
        return base.copy(
            permissionMode = if (base.permissionMode in allowedModes) base.permissionMode else defaultPermissionMode(base.agent),
            serviceTier = if (base.serviceTier == "fast") "fast" else "standard",
            collaborationMode = if (base.collaborationMode == "plan") "plan" else "default",
            copilotAgentMode = app.hapi.protocol.catalog.CopilotAgentMode.normalize(base.copilotAgentMode).wireId,
            sessionType = sessionType,
        )
    }
}
