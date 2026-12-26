import {
    CREATABLE_AGENT_FLAVORS,
    getPermissionModesForSession,
    isPermissionModeAvailableForSession,
    usesSharedPermissionModeState,
    type AgentFlavor,
    type PermissionMode
} from '@hapi/protocol'
import {
    resolvePermissionModeForFlavor,
    type ResolvedPeerSpawnDefaults
} from '@hapi/protocol/peerSpawnDefaults'
import {
    CLAUDE_EFFORT_OPTIONS,
    CODEX_REASONING_EFFORT_OPTIONS,
    type AgentType,
    type CodexReasoningEffort,
    type LaunchEffort,
    type NewSessionServiceTier
} from './types'

const AGENT_STORAGE_KEY = 'hapi:newSession:agent'
const YOLO_STORAGE_KEY = 'hapi:newSession:yolo'
const LAUNCH_SETTINGS_STORAGE_PREFIX = 'hapi:newSession:launchSettings:v1'

/** Last-used launch knobs per machine + agent. Model and permission mode are
 * not remembered: they always seed from hub peerSpawnDefaults (#2063). */
export type PreferredLaunchSettings = {
    effort: LaunchEffort
    modelReasoningEffort: CodexReasoningEffort
    serviceTier?: NewSessionServiceTier
}

export type ResolvedLaunchSettings = PreferredLaunchSettings & {
    permissionMode?: PermissionMode
}

// Only launchable flavors are valid defaults; a stale 'gemini' preference
// (no longer creatable) falls back to 'claude'.
const VALID_AGENTS = CREATABLE_AGENT_FLAVORS

const YOLO_STYLE_PERMISSION_MODES: ReadonlySet<PermissionMode> = new Set([
    'yolo',
    'safe-yolo',
    'bypassPermissions',
    'always-proceed'
])

export function isYoloStylePermissionMode(mode: PermissionMode): boolean {
    return YOLO_STYLE_PERMISSION_MODES.has(mode)
}

/**
 * Map hub Settings → General peerSpawnDefaults into New Session form seeds
 * so UI create and agent spawn share one authoritative default.
 */
export function seedNewSessionFromPeerSpawnDefaults(
    defaults: ResolvedPeerSpawnDefaults
): {
    agent: AgentType
    yoloMode: boolean
    permissionMode: PermissionMode
    model: string | undefined
} {
    const agent = VALID_AGENTS.includes(defaults.agent as AgentType)
        ? defaults.agent as AgentType
        : 'claude'
    const permissionMode = getPermissionModesForSession({ flavor: agent }).includes(defaults.permissionMode)
        ? defaults.permissionMode
        : isYoloStylePermissionMode(defaults.permissionMode)
            ? defaults.permissionMode
            : resolvePermissionModeForFlavor('default', agent as AgentFlavor)
    const model = defaults.models[agent]?.trim() || undefined
    return {
        agent,
        yoloMode: isYoloStylePermissionMode(permissionMode),
        permissionMode,
        model
    }
}

export function loadPreferredAgent(): AgentType {
    try {
        const stored = localStorage.getItem(AGENT_STORAGE_KEY)
        if (stored && VALID_AGENTS.includes(stored as AgentType)) {
            return stored as AgentType
        }
    } catch {
        // Ignore storage errors
    }
    return 'claude'
}

export function savePreferredAgent(agent: AgentType): void {
    try {
        localStorage.setItem(AGENT_STORAGE_KEY, agent)
    } catch {
        // Ignore storage errors
    }
}

export function loadPreferredYoloMode(): boolean {
    try {
        const stored = localStorage.getItem(YOLO_STORAGE_KEY)
        // No key → stock yolo (matches hub peerSpawnDefaults / STOCK_PEER_SPAWN_DEFAULTS).
        if (stored === null) {
            return true
        }
        return stored === 'true'
    } catch {
        return true
    }
}

/** True only when the operator previously persisted a Yolo preference. */
export function hasSavedPreferredYoloMode(): boolean {
    try {
        return localStorage.getItem(YOLO_STORAGE_KEY) !== null
    } catch {
        return false
    }
}

export function savePreferredYoloMode(enabled: boolean): void {
    try {
        localStorage.setItem(YOLO_STORAGE_KEY, enabled ? 'true' : 'false')
    } catch {
        // Ignore storage errors
    }
}

function launchSettingsStorageKey(machineId: string, agent: AgentType): string {
    return `${LAUNCH_SETTINGS_STORAGE_PREFIX}:${encodeURIComponent(machineId)}:${agent}`
}

export function loadPreferredLaunchSettings(
    machineId: string,
    agent: AgentType
): PreferredLaunchSettings | null {
    try {
        const raw = localStorage.getItem(launchSettingsStorageKey(machineId, agent))
        if (!raw) {
            return null
        }
        const parsed = JSON.parse(raw) as Partial<PreferredLaunchSettings>
        if (!parsed || typeof parsed !== 'object') {
            return null
        }
        return {
            effort: typeof parsed.effort === 'string' ? parsed.effort : 'auto',
            modelReasoningEffort: typeof parsed.modelReasoningEffort === 'string'
                ? parsed.modelReasoningEffort
                : 'default',
            ...(agent === 'codex' && (parsed.serviceTier === 'fast' || parsed.serviceTier === 'standard')
                ? { serviceTier: parsed.serviceTier } : {})
        }
    } catch {
        return null
    }
}

export function savePreferredLaunchSettings(
    machineId: string,
    agent: AgentType,
    settings: PreferredLaunchSettings
): void {
    try {
        localStorage.setItem(
            launchSettingsStorageKey(machineId, agent),
            JSON.stringify(settings)
        )
    } catch {
        // Ignore storage errors
    }
}

function resolvePreferredOptionValue(
    preferredValue: string,
    availableValues: readonly string[],
    fallbackValue: string
): string {
    return availableValues.includes(preferredValue) ? preferredValue : fallbackValue
}

export function resolvePreferredLaunchSettings(
    agent: AgentType,
    preferred: PreferredLaunchSettings | null,
    hubPermissionMode?: PermissionMode
): ResolvedLaunchSettings {
    const effort = agent === 'claude'
        ? resolvePreferredOptionValue(
            preferred?.effort ?? 'auto',
            CLAUDE_EFFORT_OPTIONS.map((option) => option.value),
            'auto'
        )
        : (preferred?.effort ?? 'auto')
    const modelReasoningEffort = agent === 'opencode'
        ? resolvePreferredOptionValue(
            preferred?.modelReasoningEffort ?? 'default',
            CODEX_REASONING_EFFORT_OPTIONS
                .filter((option) => option.value !== 'xhigh')
                .map((option) => option.value),
            'default'
        )
        : (preferred?.modelReasoningEffort ?? 'default')
    const fallbackPermissionMode = resolvePermissionModeForFlavor('default', agent as AgentFlavor)
    const hubMode = hubPermissionMode
        ? resolvePermissionModeForFlavor(hubPermissionMode, agent as AgentFlavor)
        : undefined
    const permissionMode = usesSharedPermissionModeState(agent)
        ? hubMode && isPermissionModeAvailableForSession(hubMode, { flavor: agent as AgentFlavor })
            ? hubMode
            : fallbackPermissionMode
        : undefined

    return {
        effort,
        modelReasoningEffort,
        ...(agent === 'codex' && preferred?.serviceTier ? { serviceTier: preferred.serviceTier } : {}),
        ...(permissionMode ? { permissionMode } : {})
    }
}
