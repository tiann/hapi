import { z } from 'zod'
import { AGENT_FLAVORS, getPermissionModesForFlavor } from './flavors'

// Re-exported for importers of '@hapi/protocol/modes'.
export {
    AGENT_FLAVORS,
    CREATABLE_AGENT_FLAVORS,
    Flavors,
    STEERING_SUPPORTED_FLAVORS,
    getLaunchablePermissionModesForFlavor,
    confirmsSteerAtTurnEnd,
    getPermissionModesForFlavor,
    getUnsupportedSteeringSessionHint,
    hasActiveSteeringTurn,
    isPermissionModeAllowedForFlavor,
    isSteeringSupportedForFlavor,
    isSteeringSupportedForSession,
    ownsSingleWorkerSteerDelivery,
    requiresAutomaticSteerForFollowUp,
    steersExplicitRequestToRuntime
} from './flavors'
export type { AgentFlavor, LaunchPermissionTraits, PermissionModeOf } from './flavors'

/**
 * @description The legacy payload type identifier used for all generic agent messages.
 * Changing this value will affect the communication schema between CLI, Hub, and Web.
 * A migration plan is required if this literal is ever modified.
 */
export const AGENT_MESSAGE_PAYLOAD_TYPE = 'codex' as const

export const AgentFlavorSchema = z.enum(AGENT_FLAVORS)

export const CODEX_COLLABORATION_MODES = ['default', 'plan'] as const
export type CodexCollaborationMode = typeof CODEX_COLLABORATION_MODES[number]

export const PERMISSION_MODES = [
    'default',
    'acceptEdits',
    'auto',
    'bypassPermissions',
    'plan',
    'ask',
    'debug',
    'autoReview',
    'read-only',
    'safe-yolo',
    'yolo',
    'request-review',
    'always-proceed'
] as const
export type PermissionMode = typeof PERMISSION_MODES[number]


export const PERMISSION_MODE_LABELS: Record<PermissionMode, string> = {
    default: 'Default',
    acceptEdits: 'Accept Edits',
    auto: 'Auto',
    plan: 'Plan Mode',
    ask: 'Ask Mode',
    debug: 'Debug Mode',
    autoReview: 'Auto',
    bypassPermissions: 'Yolo',
    'read-only': 'Read Only',
    'safe-yolo': 'Safe Yolo',
    yolo: 'Yolo',
    'request-review': 'Request Review',
    'always-proceed': 'Always Proceed'
}

export type PermissionModeTone = 'neutral' | 'info' | 'warning' | 'danger'

export const PERMISSION_MODE_TONES: Record<PermissionMode, PermissionModeTone> = {
    default: 'neutral',
    acceptEdits: 'warning',
    auto: 'warning',
    plan: 'info',
    ask: 'info',
    debug: 'info',
    autoReview: 'warning',
    bypassPermissions: 'danger',
    'read-only': 'warning',
    'safe-yolo': 'warning',
    yolo: 'danger',
    'request-review': 'neutral',
    'always-proceed': 'danger'
}

export type PermissionModeOption = {
    mode: PermissionMode
    label: string
    tone: PermissionModeTone
}

export type CodexCollaborationModeOption = {
    mode: CodexCollaborationMode
    label: string
}

export const CODEX_COLLABORATION_MODE_LABELS: Record<CodexCollaborationMode, string> = {
    default: 'Default',
    plan: 'Plan'
}

export function getPermissionModeLabel(mode: PermissionMode): string {
    return PERMISSION_MODE_LABELS[mode]
}

export function getPermissionModeTone(mode: PermissionMode): PermissionModeTone {
    return PERMISSION_MODE_TONES[mode]
}

export function getCodexCollaborationModeLabel(mode: CodexCollaborationMode): string {
    return CODEX_COLLABORATION_MODE_LABELS[mode]
}

export function getPermissionModeOptionsForFlavor(flavor?: string | null): PermissionModeOption[] {
    return getPermissionModesForFlavor(flavor).map((mode) => ({
        mode,
        label: getPermissionModeLabel(mode),
        tone: getPermissionModeTone(mode)
    }))
}

/**
 * Whether a session may be offered or set to `mode`. Flavor declarations are
 * necessary but not sufficient for agy's `auto`, which is only advertised by
 * some agy ACP builds/platforms; the CLI publishes the advertised ids in
 * `metadata.agyAvailableModes`. (ACP mode ids are agy-native; `'auto'` is the
 * one id that coincides with a HAPI `PermissionMode`.)
 */
export function isPermissionModeAvailableForSession(
    mode: PermissionMode,
    metadata?: SteeringSessionMetadata | null
): boolean {
    if (!getPermissionModesForFlavor(metadata?.flavor).includes(mode)) {
        return false
    }
    if (metadata?.flavor === 'agy' && mode === 'auto') {
        return metadata.agyAvailableModes?.includes('auto') === true
    }
    return true
}

export function getPermissionModesForSession(
    metadata?: SteeringSessionMetadata | null
): readonly PermissionMode[] {
    return getPermissionModesForFlavor(metadata?.flavor)
        .filter((mode) => isPermissionModeAvailableForSession(mode, metadata))
}

export function getPermissionModeOptionsForSession(
    metadata?: SteeringSessionMetadata | null
): PermissionModeOption[] {
    return getPermissionModesForSession(metadata).map((mode) => ({
        mode,
        label: getPermissionModeLabel(mode),
        tone: getPermissionModeTone(mode)
    }))
}

export function getCodexCollaborationModeOptions(): CodexCollaborationModeOption[] {
    return CODEX_COLLABORATION_MODES.map((mode) => ({
        mode,
        label: getCodexCollaborationModeLabel(mode)
    }))
}

export type SteeringSessionMetadata = {
    flavor?: string | null
    cursorSessionId?: string | null
    cursorSessionProtocol?: 'acp' | 'stream-json' | null
    agyProtocol?: 'acp' | null
    agyAvailableModes?: readonly string[] | null
}

export type SteeringSessionState = {
    metadata?: SteeringSessionMetadata | null
    thinking?: boolean
    agentState?: { steeringActive?: boolean | null } | null
}

export type SteeringCapability = {
    activeTurnState: 'thinking' | 'steeringActive'
    supportsSession?: (metadata: SteeringSessionMetadata) => boolean
    /**
     * One CLI worker owns the confirmation of a steer. The hub turns the
     * flavor's unconfirmed `dispatching` rows indeterminate when that worker
     * ends or is replaced; a flavor with a separate delivery owner resolves
     * them through its runtime instead.
     */
    singleWorkerSteerDelivery: boolean
    /** An explicit steer request goes straight to the runtime instead of through the queued row. */
    explicitSteerToRuntime: boolean
    /** An automatic follow-up steer needs the runner to advertise `capabilities.automaticSteer`. */
    followUpNeedsAutomaticSteer: boolean
    /** Steers are confirmed only at turn end, so the hub must remember the send time to stamp the row above the reply it caused. */
    steerConfirmedAtTurnEnd: boolean
    /** Hint shown when a session's transport cannot steer; null when nothing more specific than "not available" can be said. */
    unsupportedSessionHint: string | null
}
