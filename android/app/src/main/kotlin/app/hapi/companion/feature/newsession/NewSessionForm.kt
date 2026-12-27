package app.hapi.companion.feature.newsession

import app.hapi.protocol.catalog.AgentFlavor
import app.hapi.protocol.catalog.PermissionModes
import app.hapi.protocol.wire.CodexModelSummary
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
    /** `'auto'` = no explicit model. Flavor-specific meaning: claude presets, codex/opencode/grok/copilot/kimi/pi catalog ids, agy catalog ids, cursor ACP wire ids (`auto` is still sent for cursor). */
    val model: String = "auto",
    /** Cursor only: the dual picker's base row (web `cursorSelectedBase`); wire lives in [model]. */
    val cursorSelectedBase: String = "auto",
    /** Claude launch effort; `'auto'` = omit. */
    val effort: String = "auto",
    /** Codex, DCL or OpenCode reasoning effort; `'default'` = omit. */
    val modelReasoningEffort: String = "default",
    /** Native permission mode for grok + codex-family flavors. */
    val permissionMode: String = "default",
    /** HAPI YOLO preference for the remaining flavors (claude/agy/cursor/pi). */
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
     * Flavors sharing the codex-style native permission select
     * (`web/src/lib/codexFamilyPermissionAgents.ts`). Gemini is listed for
     * completeness though it is not creatable.
     */
    val CODEX_FAMILY_PERMISSION_AGENTS = setOf("codex", "dcl", "gemini", "kimi", "copilot", "opencode")

    fun usesCodexFamilyPermissionModes(flavor: String?): Boolean =
        flavor in CODEX_FAMILY_PERMISSION_AGENTS

    /**
     * Flavors whose permission control is the native-mode select. claude and
     * grok do not share the codex-family mode set, but they render through
     * the same native select (web `usesNativePermissionSelect`,
     * `web/src/lib/codexFamilyPermissionAgents.ts`).
     */
    fun usesNativePermissionSelect(flavor: String?): Boolean =
        flavor == "claude" || flavor == "grok" || usesCodexFamilyPermissionModes(flavor)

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
     * fields verbatim, the permission mode only for shared-mode flavors.
     */
    fun launchPreferenceFrom(form: NewSessionForm): PreferredLaunchSettings = PreferredLaunchSettings(
        model = form.model,
        effort = form.effort,
        modelReasoningEffort = form.modelReasoningEffort,
        permissionMode = form.permissionMode.takeIf { usesSharedPermissionModeState(form.agent) },
    )

    /**
     * Validation pass over a stored preference before prefill (web
     * `resolvePreferredLaunchSettings`):
     * - claude's static lists reject stale ids → sentinels; every other
     *   flavor passes the stored model through for the live-catalog
     *   reconciliation ([reconcileCodexSelections] is codex's settled-catalog
     *   equivalent; the remaining flavors have no v1 picker, so their value
     *   is always `'auto'` anyway);
     * - opencode's reasoning effort validates against the static list minus
     *   `xhigh` (web drops that row for opencode);
     * - a stored permission mode that is absent from the flavor's launch
     *   catalog falls back to `'default'` — never to a stale toggle; non
     *   shared-mode flavors resolve to null (not remembered).
     */
    fun resolvePreferredLaunchSettings(
        agent: String?,
        stored: PreferredLaunchSettings?,
    ): PreferredLaunchSettings {
        val model = if (agent == "claude") {
            stored?.model?.takeIf { it in NewSessionCatalogs.CLAUDE_MODELS.map(OptionItem::value) } ?: "auto"
        } else {
            stored?.model ?: "auto"
        }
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
        val permissionMode = if (usesSharedPermissionModeState(agent)) {
            stored?.permissionMode
                ?.takeIf { mode -> PermissionModes.forFlavor(agent).any { it.wireId == mode } }
                ?: "default"
        } else {
            null
        }
        return PreferredLaunchSettings(
            model = model,
            effort = effort,
            modelReasoningEffort = modelReasoningEffort,
            permissionMode = permissionMode,
        )
    }

    /**
     * Exact spawn body (`POST /api/machines/:id/spawn`), field-for-field port
     * of the web `handleCreate` mapping:
     * - `model` for every flavor picker: claude presets, codex/opencode/grok/
     *   copilot/kimi/pi/agy catalog ids (only when not `'auto'`); cursor always
     *   sends — `'auto'` or the exact wire id;
     * - `effort` for claude/grok/pi when not `'auto'`; `modelReasoningEffort`
     *   for codex/dcl/opencode when not `'default'`;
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
            "claude", "codex", "dcl", "opencode", "agy", "grok", "copilot", "kimi", "pi" ->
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
            modelReasoningEffort = if ((agent == "codex" || agent == "dcl" || agent == "opencode") && form.modelReasoningEffort != "default") {
                form.modelReasoningEffort
            } else {
                null
            },
            yolo = if (agent == "dsh" || usesNativePermissionSelect(agent)) null else form.yolo,
            permissionMode = if (usesNativePermissionSelect(agent)) form.permissionMode else null,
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
    fun resolveCodexModel(models: List<CodexModelSummary>, model: String, agent: String = "codex"): CodexModelSummary? {
        val normalized = model.trim()
        if (normalized.isEmpty() || normalized == "auto") {
            return models.firstOrNull { it.isDefault } ?: models.firstOrNull().takeUnless { agent == "dcl" }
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
    fun codexReasoningEfforts(models: List<CodexModelSummary>, model: String, agent: String = "codex"): List<String>? {
        val efforts = resolveCodexModel(models, model, agent)?.supportedReasoningEfforts ?: return null
        val normalized = efforts.map { it.trim().lowercase() }.filter { it.isNotEmpty() }.distinct()
        return normalized.ifEmpty { null }
    }

    // ------------------------------------------------------------- drafts --

    /**
     * Draft sanitization on restore (web `loadNewSessionFormDraft`): an
     * uncreatable/unknown agent coerces to claude and drops the
     * agent-dependent fields; a permission mode outside the flavor's catalog
     * resets to default.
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
            permissionMode = if (base.permissionMode in allowedModes) base.permissionMode else "default",
            serviceTier = if (base.serviceTier == "fast") "fast" else "standard",
            collaborationMode = if (base.collaborationMode == "plan") "plan" else "default",
            copilotAgentMode = app.hapi.protocol.catalog.CopilotAgentMode.normalize(base.copilotAgentMode).wireId,
            sessionType = sessionType,
        )
    }
}
