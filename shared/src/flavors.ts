import type { AgentConfigFieldShape, AgentConfigSettingField } from './agentConfig'
import type { PermissionMode, SteeringCapability, SteeringSessionMetadata, SteeringSessionState } from './modes'

export type Capability = 'model-change' | 'effort-change'

/** `decision`: approve / approve-for-session / abort. `allowTools`: allow / allow-tools-for-session / allow-all-edits. `generic`: allow / allow-for-session / deny. */
export type PermissionReplyStyle = 'decision' | 'allowTools' | 'generic'

export type FlavorEffortTrait = {
    /** Wire field that carries effort; `effort` grants the Effort capability. */
    readonly wireField: 'effort' | 'modelReasoningEffort'
    /** Composer option source: runtime options, runtime options first, or the flavor's fixed presets. */
    readonly valueSource: 'runtime' | 'runtime-first' | 'fixed-presets'
    /** Create-form effort field; null when the form has no effort control. */
    readonly field: AgentConfigFieldShape | null
    /** Session state wire field the UI reads; null when the flavor surfaces no reasoning effort. */
    readonly displayWireField: 'effort' | 'modelReasoningEffort' | null
    /** Status label shows the default level when effort is unset. */
    readonly defaultWhenUnset: boolean
    /** Effort may be sent in the same request as a model change. */
    readonly withModelChange: boolean
    /** Launch effort is sent only when the selected model advertises support for it. */
    readonly launchGatedBySelectedModel: boolean
}

/** Launch-time permission traits, narrowed to `TMode` for a concrete flavor. */
export type LaunchPermissionTraits<TMode extends PermissionMode = PermissionMode> = {
    /** Modes accepted at launch time. */
    readonly launchPermissionModes: readonly TMode[]
    /** Whether the mode is one of the flavor's launch modes. */
    allowsLaunchPermissionMode(mode: string): mode is TMode
    /** The single auto-approve mode among the launch modes (`--yolo` target); null if none. */
    readonly launchYoloPermissionMode: TMode | null
}

type FlavorTraits = LaunchPermissionTraits & {
    readonly label: string
    readonly capabilities: ReadonlySet<Capability>
    /** Create-form model field; null when the form has no model control. */
    readonly modelField: AgentConfigFieldShape | null
    /** Extra create-form settings fields; empty when the flavor has none. */
    readonly settingsFields: readonly AgentConfigSettingField[]
    readonly effort: FlavorEffortTrait | null
    readonly permissionReplyStyle: PermissionReplyStyle
    /** Permission modes offered for the flavor; empty when the flavor has none. */
    readonly permissionModes: readonly PermissionMode[]
    /** Whether the mode is one of the flavor's permission modes. */
    allowsPermissionMode(mode: string): mode is PermissionMode
    /** New-session form permission mode: `shared` selectable in the shared form state, `separate` selectable in the flavor's own state, `managed` not selectable. */
    readonly permissionCreateFormModeSource: 'shared' | 'separate' | 'managed'
    /** Mode a saved YOLO toggle migrates to in the new-session form; null if it is not migrated. */
    readonly yoloToggleMigrationMode: PermissionMode | null
    /** Mode that auto-approves everything; null if the flavor has none. */
    readonly yoloPermissionMode: PermissionMode | null
    /** Tools whose name starts with this are answered with decisions in any session; null if none. */
    readonly decisionToolNamePrefix: string | null
    /** Offered when creating a new session. */
    readonly creatable: boolean
    /** How a queued message is delivered into an active turn; null if the flavor cannot steer. */
    readonly steering: SteeringCapability | null
}

type LaunchModeOf<
    TModes extends readonly PermissionMode[],
    TLaunchModes extends readonly PermissionMode[] | null,
> = TLaunchModes extends readonly PermissionMode[] ? TLaunchModes[number] : TModes[number]

type FlavorSpec<
    TModes extends readonly PermissionMode[],
    TLaunchModes extends readonly PermissionMode[] | null = null,
> = {
    label: string
    /** Whether the flavor accepts a model change on a running session. */
    supportsModelChange: boolean
    modelField: AgentConfigFieldShape | null
    settingsFields: readonly AgentConfigSettingField[]
    effort: FlavorEffortTrait | null
    permissionReplyStyle: PermissionReplyStyle
    permissionModes: TModes
    /** Modes accepted at launch time; null uses `permissionModes`. */
    launchPermissionModes: TLaunchModes
    decisionToolNamePrefix: string | null
    /** The new-session form keeps this flavor's mode in its own state instead of the shared one. */
    ownPermissionFormState: boolean
    /** Saved new-session YOLO toggles from before permission modes migrate to the auto-approve mode. */
    migratesYoloToggle: boolean
    creatable: boolean
    steering: SteeringCapability | null
}

const AUTO_APPROVE_MODES: readonly PermissionMode[] = ['yolo', 'bypassPermissions', 'always-proceed']

// The single auto-approve mode in `modes`; null if none. A `--yolo` alias needs
// one target, so a list with several auto-approve modes is a declaration error.
function findAutoApproveMode<TMode extends PermissionMode>(
    label: string,
    modes: readonly TMode[],
    listName: string
): TMode | null {
    const autoApproveModes = modes.filter((mode) => AUTO_APPROVE_MODES.includes(mode))
    if (autoApproveModes.length > 1) {
        throw new Error(`Flavor ${label} lists more than one auto-approve mode in ${listName}: ${autoApproveModes.join(', ')}`)
    }
    return autoApproveModes[0] ?? null
}

function defineFlavor<
    const TModes extends readonly PermissionMode[],
    const TLaunchModes extends readonly PermissionMode[] | null = null,
>(
    spec: FlavorSpec<TModes, TLaunchModes>
): Omit<FlavorTraits, keyof LaunchPermissionTraits | 'permissionModes' | 'allowsPermissionMode'>
    & LaunchPermissionTraits<LaunchModeOf<TModes, TLaunchModes>> & {
    readonly permissionModes: TModes
    allowsPermissionMode(mode: string): mode is TModes[number]
} {
    const yoloPermissionMode = findAutoApproveMode(spec.label, spec.permissionModes, 'permissionModes')
    const launchPermissionModes = (spec.launchPermissionModes ?? spec.permissionModes) as readonly LaunchModeOf<TModes, TLaunchModes>[]
    const capabilities = new Set<Capability>()
    if (spec.supportsModelChange) capabilities.add('model-change')
    if (spec.effort?.wireField === 'effort') capabilities.add('effort-change')
    return {
        label: spec.label,
        capabilities,
        modelField: spec.modelField,
        settingsFields: spec.settingsFields,
        effort: spec.effort,
        permissionReplyStyle: spec.permissionReplyStyle,
        permissionModes: spec.permissionModes,
        launchPermissionModes,
        allowsPermissionMode: (mode): mode is TModes[number] => (spec.permissionModes as readonly string[]).includes(mode),
        allowsLaunchPermissionMode: (mode): mode is LaunchModeOf<TModes, TLaunchModes> => (launchPermissionModes as readonly string[]).includes(mode),
        launchYoloPermissionMode: findAutoApproveMode(
            spec.label,
            launchPermissionModes as readonly PermissionMode[],
            'launchPermissionModes'
        ) as LaunchModeOf<TModes, TLaunchModes> | null,
        permissionCreateFormModeSource: spec.permissionModes.length === 0
            ? 'managed'
            : spec.ownPermissionFormState ? 'separate' : 'shared',
        yoloToggleMigrationMode: spec.migratesYoloToggle ? yoloPermissionMode : null,
        yoloPermissionMode,
        decisionToolNamePrefix: spec.decisionToolNamePrefix,
        creatable: spec.creatable,
        steering: spec.steering,
    }
}

// Only sessions running on agy acp can steer.
function isAgyAcpSession(metadata: SteeringSessionMetadata): boolean {
    return metadata.agyProtocol === 'acp'
}

// Legacy stream-json sessions cannot steer, including pre-ACP sessions with only an id.
function isCursorAcpSession(metadata: SteeringSessionMetadata): boolean {
    return metadata.cursorSessionProtocol !== 'stream-json'
        && (Boolean(metadata.cursorSessionProtocol) || !metadata.cursorSessionId)
}

const agy = defineFlavor({
    label: 'Antigravity',
    supportsModelChange: true,
    modelField: { kind: 'select', optionSource: 'machine' },
    settingsFields: [],
    effort: { wireField: 'effort', valueSource: 'runtime-first', field: { kind: 'select', optionSource: 'model' }, displayWireField: 'effort', defaultWhenUnset: false, withModelChange: true, launchGatedBySelectedModel: true },
    permissionReplyStyle: 'generic',
    permissionModes: ['request-review', 'acceptEdits', 'plan', 'always-proceed'],
    launchPermissionModes: null,
    decisionToolNamePrefix: null,
    ownPermissionFormState: false,
    migratesYoloToggle: true,
    creatable: true,
    // Concurrent ACP `session/prompt` (`agy acp`); agy answers the interrupted request at once and folds the steer in after any running tool call finishes.
    steering: { activeTurnState: 'steeringActive', supportsSession: isAgyAcpSession },
})

const claude = defineFlavor({
    label: 'Claude',
    supportsModelChange: true,
    modelField: { kind: 'select', optionSource: 'static' },
    settingsFields: [],
    effort: { wireField: 'effort', valueSource: 'runtime-first', field: { kind: 'select', optionSource: 'static' }, displayWireField: 'effort', defaultWhenUnset: true, withModelChange: true, launchGatedBySelectedModel: false },
    permissionReplyStyle: 'allowTools',
    permissionModes: ['default', 'acceptEdits', 'auto', 'bypassPermissions', 'plan'],
    launchPermissionModes: null,
    decisionToolNamePrefix: null,
    ownPermissionFormState: false,
    migratesYoloToggle: true,
    creatable: true,
    // Stream-json stdin write during the turn (TUI Ctrl+X Ctrl+S); folded in at the next tool boundary, remote mode only.
    steering: { activeTurnState: 'steeringActive' },
})

const codex = defineFlavor({
    label: 'Codex',
    supportsModelChange: true,
    modelField: { kind: 'select', optionSource: 'machine' },
    settingsFields: [
        { id: 'serviceTier', kind: 'select', optionSource: 'model' },
        { id: 'collaborationMode', kind: 'select', optionSource: 'static' },
    ],
    effort: { wireField: 'modelReasoningEffort', valueSource: 'runtime-first', field: { kind: 'select', optionSource: 'model' }, displayWireField: 'modelReasoningEffort', defaultWhenUnset: true, withModelChange: false, launchGatedBySelectedModel: false },
    permissionReplyStyle: 'decision',
    permissionModes: ['default', 'read-only', 'autoReview', 'yolo'],
    launchPermissionModes: null,
    decisionToolNamePrefix: 'Codex',
    ownPermissionFormState: false,
    migratesYoloToggle: true,
    creatable: true,
    // App-server `turn/steer` (true mid-turn inject).
    steering: { activeTurnState: 'steeringActive' },
})

const dsh = defineFlavor({
    label: 'DeepSeek Harness',
    supportsModelChange: true,
    modelField: null,
    settingsFields: [],
    effort: { wireField: 'modelReasoningEffort', valueSource: 'fixed-presets', field: null, displayWireField: null, defaultWhenUnset: false, withModelChange: false, launchGatedBySelectedModel: false },
    permissionReplyStyle: 'generic',
    // DSH applies its own server-side permission policy, so no modes are offered.
    permissionModes: [],
    // Spawn-time sandbox presets are not UI-selectable modes, but the launcher
    // accepts them when starting a session or automating a spawn.
    launchPermissionModes: ['default', 'read-only', 'safe-yolo', 'yolo'],
    decisionToolNamePrefix: null,
    ownPermissionFormState: false,
    migratesYoloToggle: false,
    creatable: true,
    steering: null,
})

const copilot = defineFlavor({
    label: 'Copilot',
    supportsModelChange: true,
    modelField: { kind: 'select', optionSource: 'directory' },
    settingsFields: [],
    effort: { wireField: 'effort', valueSource: 'runtime', field: null, displayWireField: 'effort', defaultWhenUnset: false, withModelChange: false, launchGatedBySelectedModel: false },
    permissionReplyStyle: 'decision',
    permissionModes: ['default', 'read-only', 'safe-yolo', 'yolo'],
    launchPermissionModes: null,
    decisionToolNamePrefix: 'Copilot',
    ownPermissionFormState: false,
    migratesYoloToggle: false,
    creatable: true,
    steering: null,
})

const cursor = defineFlavor({
    label: 'Cursor',
    supportsModelChange: true,
    modelField: { kind: 'dependent-select', optionSource: 'machine' },
    settingsFields: [],
    effort: null,
    permissionReplyStyle: 'decision',
    permissionModes: ['default', 'plan', 'ask', 'debug', 'autoReview', 'yolo'],
    launchPermissionModes: null,
    decisionToolNamePrefix: 'Cursor',
    ownPermissionFormState: false,
    migratesYoloToggle: true,
    creatable: true,
    // ACP: concurrent `session/prompt` soft-send without cancel; legacy stream-json sessions cannot steer.
    steering: { activeTurnState: 'steeringActive', supportsSession: isCursorAcpSession },
})

const gemini = defineFlavor({
    label: 'Gemini',
    supportsModelChange: true,
    modelField: { kind: 'select', optionSource: 'static' },
    settingsFields: [],
    effort: null,
    permissionReplyStyle: 'decision',
    permissionModes: ['default', 'read-only', 'safe-yolo', 'yolo'],
    launchPermissionModes: null,
    decisionToolNamePrefix: 'Gemini',
    ownPermissionFormState: false,
    migratesYoloToggle: false,
    // Google sunset the consumer Gemini CLI, so it cannot be launched; stored sessions stay viewable.
    creatable: false,
    steering: null,
})

const grok = defineFlavor({
    label: 'Grok Build',
    supportsModelChange: true,
    modelField: { kind: 'select', optionSource: 'directory' },
    settingsFields: [],
    effort: { wireField: 'effort', valueSource: 'runtime-first', field: { kind: 'select', optionSource: 'model' }, displayWireField: 'effort', defaultWhenUnset: true, withModelChange: false, launchGatedBySelectedModel: false },
    permissionReplyStyle: 'decision',
    permissionModes: ['default', 'auto', 'plan', 'bypassPermissions'],
    launchPermissionModes: null,
    decisionToolNamePrefix: null,
    // Its Auto mode depends on a machine capability, so the form keeps grok's mode apart.
    ownPermissionFormState: true,
    migratesYoloToggle: false,
    creatable: true,
    steering: null,
})

const kimi = defineFlavor({
    label: 'Kimi',
    supportsModelChange: true,
    modelField: { kind: 'select', optionSource: 'directory' },
    settingsFields: [],
    effort: { wireField: 'effort', valueSource: 'runtime', field: null, displayWireField: 'effort', defaultWhenUnset: false, withModelChange: false, launchGatedBySelectedModel: false },
    permissionReplyStyle: 'decision',
    permissionModes: ['default', 'read-only', 'safe-yolo', 'yolo'],
    launchPermissionModes: null,
    decisionToolNamePrefix: null,
    ownPermissionFormState: false,
    migratesYoloToggle: false,
    creatable: true,
    steering: null,
})

const opencode = defineFlavor({
    label: 'OpenCode',
    supportsModelChange: true,
    modelField: { kind: 'select', optionSource: 'directory' },
    settingsFields: [],
    effort: { wireField: 'modelReasoningEffort', valueSource: 'runtime', field: { kind: 'select', optionSource: 'model' }, displayWireField: 'modelReasoningEffort', defaultWhenUnset: true, withModelChange: false, launchGatedBySelectedModel: false },
    permissionReplyStyle: 'decision',
    permissionModes: ['default', 'plan', 'yolo'],
    launchPermissionModes: null,
    decisionToolNamePrefix: 'OpenCode',
    ownPermissionFormState: false,
    migratesYoloToggle: false,
    creatable: true,
    // v1: concurrent ACP `session/prompt`; v2: durable REST inbox steering at a native step boundary. Both require live steeringActive.
    steering: { activeTurnState: 'steeringActive' },
})

const pi = defineFlavor({
    label: 'Pi',
    supportsModelChange: true,
    modelField: { kind: 'grouped-select', optionSource: 'machine' },
    settingsFields: [],
    effort: { wireField: 'effort', valueSource: 'runtime-first', field: { kind: 'select', optionSource: 'static' }, displayWireField: 'effort', defaultWhenUnset: false, withModelChange: false, launchGatedBySelectedModel: false },
    permissionReplyStyle: 'generic',
    // Pi RPC always auto-approves, so no modes are offered.
    permissionModes: [],
    launchPermissionModes: null,
    decisionToolNamePrefix: null,
    ownPermissionFormState: false,
    migratesYoloToggle: false,
    creatable: true,
    // Native steer over the Pi runtime.
    steering: { activeTurnState: 'thinking' },
})

const zcode = defineFlavor({
    label: 'ZCode',
    supportsModelChange: true,
    modelField: { kind: 'select', optionSource: 'machine' },
    settingsFields: [],
    effort: {
        wireField: 'effort',
        valueSource: 'runtime-first',
        field: { kind: 'select', optionSource: 'model' },
        displayWireField: 'effort',
        defaultWhenUnset: false,
        withModelChange: false,
        launchGatedBySelectedModel: false,
    },
    permissionReplyStyle: 'generic',
    // ZCode native modes build/edit/plan/yolo/guarded/auto, mapped in the backend.
    permissionModes: ['default', 'acceptEdits', 'plan', 'yolo', 'autoReview'],
    launchPermissionModes: null,
    decisionToolNamePrefix: null,
    ownPermissionFormState: false,
    migratesYoloToggle: false,
    creatable: true,
    // Native steer over the ZCode runtime (turn.steerQueued/Drained).
    steering: { activeTurnState: 'steeringActive' },
})

// One entry per flavor; the key is the flavor id stored in session metadata.
export const Flavors = {
    agy, claude, codex, dsh, copilot, cursor, gemini, grok, kimi, opencode, pi, zcode,
} satisfies Record<string, FlavorTraits>

export type AgentFlavor = keyof typeof Flavors

// Object.keys is not typed per key and z.enum needs a non-empty tuple.
export const AGENT_FLAVORS = Object.keys(Flavors) as unknown as readonly [AgentFlavor, ...AgentFlavor[]]

export const CREATABLE_AGENT_FLAVORS: readonly AgentFlavor[] = AGENT_FLAVORS.filter(
    (flavor) => Flavors[flavor].creatable
)

/** Permission mode union declared by a flavor, for example `PermissionModeOf<typeof Flavors.codex>`. */
export type PermissionModeOf<T extends { readonly permissionModes: readonly PermissionMode[] }> = T['permissionModes'][number]

const UNKNOWN_FLAVOR_TRAITS: FlavorTraits = {
    label: 'Unknown',
    capabilities: new Set<Capability>(),
    modelField: null,
    settingsFields: [],
    effort: null,
    permissionReplyStyle: 'generic',
    // Unknown flavors fall back to the Claude list, including its --yolo target.
    permissionModes: claude.permissionModes,
    launchPermissionModes: claude.launchPermissionModes,
    allowsLaunchPermissionMode: claude.allowsLaunchPermissionMode,
    launchYoloPermissionMode: claude.launchYoloPermissionMode,
    allowsPermissionMode: claude.allowsPermissionMode,
    permissionCreateFormModeSource: 'managed',
    yoloToggleMigrationMode: null,
    yoloPermissionMode: null,
    decisionToolNamePrefix: null,
    creatable: false,
    steering: null,
}

function traitsOf(flavor: string | null | undefined): FlavorTraits {
    return isKnownFlavor(flavor) ? Flavors[flavor] : UNKNOWN_FLAVOR_TRAITS
}

// --- Query functions ---
export function isKnownFlavor(flavor: string | null | undefined): flavor is AgentFlavor {
    return typeof flavor === 'string' && Object.hasOwn(Flavors, flavor)
}

export function hasCapability(flavor: string | null | undefined, cap: Capability): boolean {
    return traitsOf(flavor).capabilities.has(cap)
}

export function getFlavorLabel(flavor: string | null | undefined): string {
    return traitsOf(flavor).label
}

export function getModelConfigField(flavor: string | null | undefined): AgentConfigFieldShape | null {
    return traitsOf(flavor).modelField
}

export function getEffortConfigField(flavor: string | null | undefined): AgentConfigFieldShape | null {
    return traitsOf(flavor).effort?.field ?? null
}

/** Request wire field that carries the create-form effort; null when the form has no effort field. */
export function getEffortRequestWireField(flavor: string | null | undefined): 'effort' | 'modelReasoningEffort' | null {
    const effort = traitsOf(flavor).effort
    return effort?.field != null ? effort.wireField : null
}

export function usesModelReasoningEffort(flavor: string | null | undefined): boolean {
    return traitsOf(flavor).effort?.wireField === 'modelReasoningEffort'
}

export function usesEffortWithModelChange(flavor: string | null | undefined): boolean {
    return traitsOf(flavor).effort?.withModelChange === true
}

export function isEffortLaunchGatedBySelectedModel(flavor: string | null | undefined): boolean {
    return traitsOf(flavor).effort?.launchGatedBySelectedModel === true
}

export function showsDefaultEffortLabel(flavor: string | null | undefined): boolean {
    return traitsOf(flavor).effort?.defaultWhenUnset === true
}

export function usesSessionModelReasoningEffort(flavor: string | null | undefined): boolean {
    return traitsOf(flavor).effort?.displayWireField === 'modelReasoningEffort'
}

export function requiresRuntimeEffortOptions(flavor: string | null | undefined): boolean {
    return traitsOf(flavor).effort?.valueSource === 'runtime'
}

export function usesFixedEffortOptions(flavor: string | null | undefined): boolean {
    return traitsOf(flavor).effort?.valueSource === 'fixed-presets'
}

export function getSettingsConfigFields(flavor: string | null | undefined): readonly AgentConfigSettingField[] {
    return traitsOf(flavor).settingsFields
}

// --- Convenience functions ---
export function supportsModelChange(flavor: string | null | undefined): boolean {
    return hasCapability(flavor, 'model-change')
}

export function supportsEffort(flavor: string | null | undefined): boolean {
    return hasCapability(flavor, 'effort-change')
}

const DECISION_TOOL_NAME_PREFIXES: readonly string[] = Object.values(Flavors)
    .map((traits) => traits.decisionToolNamePrefix)
    .filter((prefix): prefix is string => prefix !== null)

export function getPermissionReplyStyle(
    flavor: string | null | undefined,
    toolName?: string
): PermissionReplyStyle {
    // A plan proposal is a one-shot Allow/Deny, never "for session".
    if (toolName === 'CursorCreatePlan') return 'generic'
    if (toolName && DECISION_TOOL_NAME_PREFIXES.some((prefix) => toolName.startsWith(prefix))) {
        return 'decision'
    }
    return traitsOf(flavor).permissionReplyStyle
}

export function usesNativePermissionSelect(flavor: string | null | undefined): boolean {
    return traitsOf(flavor).permissionCreateFormModeSource !== 'managed'
}

export function usesSharedPermissionModeState(flavor: string | null | undefined): boolean {
    return traitsOf(flavor).permissionCreateFormModeSource === 'shared'
}

export function getYoloToggleMigrationMode(flavor: string | null | undefined): PermissionMode | null {
    return traitsOf(flavor).yoloToggleMigrationMode
}

export function resolveHapiYoloPermissionMode(flavor: string | null | undefined): PermissionMode | null {
    return traitsOf(flavor).yoloPermissionMode
}

/** Flavors that can deliver a queued message into an active turn without waiting for the turn to end; the UI hides Steer for the others. */
export const STEERING_SUPPORTED_FLAVORS: readonly AgentFlavor[] = AGENT_FLAVORS.filter(
    (flavor) => Flavors[flavor].steering !== null
)

function getSteeringCapability(flavor?: string | null): SteeringCapability | null {
    return traitsOf(flavor).steering
}

export function isSteeringSupportedForFlavor(flavor?: string | null): boolean {
    return getSteeringCapability(flavor) !== null
}

/**
 * Session-aware steer gate. Legacy Cursor stream-json sessions advertise
 * flavor `cursor` but cannot steer, including pre-ACP sessions with only an id.
 * Native admission and remote-control checks remain the caller's responsibility.
 */
export function isSteeringSupportedForSession(metadata?: SteeringSessionMetadata | null): boolean {
    const capability = getSteeringCapability(metadata?.flavor)
    return capability !== null && (capability.supportsSession?.(metadata ?? {}) ?? true)
}

/**
 * Whether the provider reports an active steerable turn. This does not imply
 * that the session is active, remotely controlled, or will accept a native steer.
 */
export function hasActiveSteeringTurn(session: SteeringSessionState): boolean {
    if (!isSteeringSupportedForSession(session.metadata)) return false
    return getSteeringCapability(session.metadata?.flavor)?.activeTurnState === 'thinking'
        ? session.thinking === true
        : session.agentState?.steeringActive === true
}

export function getPermissionModesForFlavor(flavor?: string | null): readonly PermissionMode[] {
    return traitsOf(flavor).permissionModes
}

export function isPermissionModeAllowedForFlavor(mode: PermissionMode, flavor?: string | null): boolean {
    return getPermissionModesForFlavor(flavor).includes(mode)
}
