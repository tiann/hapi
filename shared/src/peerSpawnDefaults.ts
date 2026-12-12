import { z } from 'zod'
import {
    AgentFlavorSchema,
    CREATABLE_AGENT_FLAVORS,
    getPermissionModesForFlavor,
    type AgentFlavor,
    type PermissionMode
} from './modes'
import { PermissionModeSchema } from './schemas'

/** Per-flavor model id overrides for peer spawn (e.g. claude: sonnet, cursor: auto).
 * Empty string is a patch sentinel meaning “clear this flavor’s override”. */
export const PeerSpawnModelsSchema = z.record(z.string(), z.string())

export type PeerSpawnModels = z.infer<typeof PeerSpawnModelsSchema>

/** New-session / spawn defaults only accept creatable flavors (not retired gemini). */
const CreatableAgentFlavorSchema = AgentFlavorSchema.refine(
    (agent): agent is AgentFlavor => (CREATABLE_AGENT_FLAVORS as readonly string[]).includes(agent),
    { message: 'Agent flavor is not creatable' }
)

/** Hub-persisted peer spawn defaults (partial; unset fields fall back to stock). */
export const PeerSpawnDefaultsSchema = z.object({
    agent: CreatableAgentFlavorSchema.optional(),
    permissionMode: PermissionModeSchema.optional(),
    models: PeerSpawnModelsSchema.optional()
})

export type PeerSpawnDefaults = z.infer<typeof PeerSpawnDefaultsSchema>

/** Fully resolved peer spawn defaults returned by GET /api/hub-settings. */
export const ResolvedPeerSpawnDefaultsSchema = z.object({
    agent: CreatableAgentFlavorSchema,
    permissionMode: PermissionModeSchema,
    models: PeerSpawnModelsSchema
})
export type ResolvedPeerSpawnDefaults = z.infer<typeof ResolvedPeerSpawnDefaultsSchema>

/** Stock product defaults when hub settings omit peerSpawnDefaults. */
export const STOCK_PEER_SPAWN_DEFAULTS: ResolvedPeerSpawnDefaults = {
    agent: 'claude',
    permissionMode: 'yolo',
    models: {
        claude: 'sonnet'
    }
}

// Pi's yolo only turns off its HAPI peer-tool confirmation and must be chosen
// for Pi explicitly (#2901): never from the stock fallback or another flavor.
function stockPermissionModeFor(agent: AgentFlavor): PermissionMode {
    return agent === 'pi' ? 'default' : STOCK_PEER_SPAWN_DEFAULTS.permissionMode
}

const YOLO_EQUIVALENTS: readonly PermissionMode[] = [
    'yolo',
    'always-proceed',
    'bypassPermissions'
]

/** Map a cross-flavor permission intent (e.g. yolo) to a *launchable* mode. */
export function resolvePermissionModeForFlavor(
    mode: PermissionMode,
    flavor: AgentFlavor
): PermissionMode {
    const launchModes = getPermissionModesForFlavor(flavor)
    if (launchModes.includes(mode)) {
        return mode
    }
    // Remap any auto-approval equivalent onto a launchable mode for the target
    // flavor — hub GET returns already-resolved Claude bypassPermissions, and
    // Kimi safe-yolo must not inherit onto Codex (launch catalog excludes it).
    if (flavor !== 'pi' && (mode === 'safe-yolo' || (YOLO_EQUIVALENTS as readonly PermissionMode[]).includes(mode))) {
        const equivalent = YOLO_EQUIVALENTS.find((candidate) =>
            launchModes.includes(candidate)
        )
        if (equivalent) {
            return equivalent
        }
    }
    if (launchModes.length === 0) {
        // DSH: caller must omit permissionMode on the wire.
        return 'default'
    }
    if (flavor === 'agy' && launchModes.includes('request-review')) {
        return 'request-review'
    }
    if (launchModes.includes('default')) {
        return 'default'
    }
    return launchModes[0]!
}

/**
 * Carry a permission mode chosen for `sourceAgent` over to `targetAgent`.
 * Pi only takes a mode chosen for Pi (#2901): its yolo turns off the HAPI
 * peer-tool confirmation, so another agent's auto-approve preference must not.
 */
export function resolvePermissionModeForAgentSwitch(
    mode: PermissionMode,
    sourceAgent: AgentFlavor | undefined,
    targetAgent: AgentFlavor
): PermissionMode {
    if (targetAgent === 'pi' && sourceAgent !== 'pi') return 'default'
    return resolvePermissionModeForFlavor(mode, targetAgent)
}

export function mergePeerSpawnDefaults(
    stored?: PeerSpawnDefaults | null
): ResolvedPeerSpawnDefaults {
    const storedModels: PeerSpawnModels = {}
    for (const [flavor, model] of Object.entries(stored?.models ?? {})) {
        const trimmed = model.trim()
        if (trimmed) {
            storedModels[flavor] = trimmed
        }
    }
    const models: PeerSpawnModels = {
        ...STOCK_PEER_SPAWN_DEFAULTS.models,
        ...storedModels
    }
    const agent = stored?.agent ?? STOCK_PEER_SPAWN_DEFAULTS.agent
    const rawPermissionMode = stored?.permissionMode ?? stockPermissionModeFor(agent)
    return {
        agent,
        permissionMode: resolvePermissionModeForFlavor(rawPermissionMode, agent),
        models
    }
}

export type PeerSpawnConfigOverrides = {
    agent?: AgentFlavor
    permissionMode?: PermissionMode
    model?: string
    effort?: string
}

export type ResolvedPeerSpawnConfig = {
    agent: AgentFlavor
    permissionMode: PermissionMode
    model?: string
    effort?: string
}

/**
 * Resolve spawn-peer agent / permission / model / effort:
 * explicit CLI/MCP args → hub settings → stock defaults.
 */
export function resolvePeerSpawnConfig(
    overrides: PeerSpawnConfigOverrides,
    hubDefaults?: PeerSpawnDefaults | null
): ResolvedPeerSpawnConfig {
    const stored = hubDefaults ?? {}
    const agent = overrides.agent ?? stored.agent ?? STOCK_PEER_SPAWN_DEFAULTS.agent
    const permissionMode = overrides.permissionMode !== undefined
        ? resolvePermissionModeForFlavor(overrides.permissionMode, agent)
        : resolvePermissionModeForAgentSwitch(
            stored.permissionMode ?? stockPermissionModeFor(agent),
            stored.agent ?? STOCK_PEER_SPAWN_DEFAULTS.agent,
            agent
        )
    const models: PeerSpawnModels = {
        ...STOCK_PEER_SPAWN_DEFAULTS.models,
        ...stored.models
    }
    const model = (overrides.model ?? models[agent])?.trim() || undefined
    const effort = overrides.effort?.trim() || undefined
    return {
        agent,
        permissionMode,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {})
    }
}
