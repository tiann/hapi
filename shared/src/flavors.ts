import type { AgentConfigFieldShape, AgentConfigSettingField } from './agentConfig'
import type { PermissionMode, SteeringCapability, SteeringSessionMetadata, SteeringSessionState } from './modes'
import type { Metadata } from './schemas'

/** Metadata keys that can hold a flavor's native resume id. */
export type NativeSessionIdField =
    | 'agySessionId'
    | 'claudeSessionId'
    | 'codexSessionId'
    | 'copilotSessionId'
    | 'cursorSessionId'
    | 'dshSessionId'
    | 'geminiSessionId'
    | 'grokSessionId'
    | 'kimiSessionId'
    | 'opencodeSessionId'
    | 'piSessionId'

/** Runtime binding that participates in native identity; null when the id alone identifies the conversation. */
type NativeIdentityBinding = 'codex-runtime' | null

/** Native transcript import offered for stopped sessions; null when none is offered. */
type NativeTranscriptImport = 'codex' | 'pi' | null

/** On-disk chat store holding the native id; null when the id is not stored there. */
type NativeChatStore = 'cursor' | null

/** Stored message format that can recover a missing native id. */
export const NativeIdRecovery = {
    Codex: 'codex',
    Claude: 'claude',
} as const

export type NativeIdRecoverySource = typeof NativeIdRecovery[keyof typeof NativeIdRecovery]

type NativeIdDedupPolicy = 'native-id' | 'confirmed-dsh' | null

/** Hub rewind protocol used when a session advertises `rewindToMessage`; `opencode-reconciled` uses durable reservation and CLI reports, `native-rpc` dispatches the rewind RPC directly. */
type RewindProtocol = 'native-rpc' | 'opencode-reconciled'

/** How a persisted pending rewind intent restores hub history without diverging; null marks history diverged. */
type RewindHistoryRestore = 'pending-intent' | null

/** Rewind-safe shutdown preparation required before stopping a running session; null when stopping needs no preparation. */
type RewindStopPreparation = 'prepare-lease' | null

/** Runner protocol that forks a stopped session from its native history; null when a stopped session cannot fork. */
type ArchivedFork = 'codex-runner' | null

/** Where a running session can fork: `codex-shared-turns` allows a message boundary or the latest completed turn (never the live tail) and relies on Codex shared-runtime child validation; null requires an idle session. */
type ForkWhileRunning = 'codex-shared-turns' | null

/** Who places the fork preview cut of an active session: `runner` asks the runtime for the native cut; null cuts from hub rows. */
type ForkPreviewCut = 'runner' | null

/** Wait before a fork child is reported. */
type ForkChildReadiness =
    /** The Claude `--fork-session` child binds a native id distinct from the source's. */
    | { readonly await: 'claude-distinct-native-id' }
    /** The child binds the forked native id, after its session-ready event when `sessionReady`. */
    | { readonly await: 'exact-native-id'; readonly sessionReady: boolean }

/** How the hub builds a child from a native fork RPC result. */
type ForkChildTrait = {
    /** `rpc-native-id`: store the returned native id. `claude-fork-session`: store it unless the RPC answers `forkSession`, then the Claude child binds its own via `--fork-session`. `opencode-checkpoint`: store the verified OpenCode history checkpoint instead. */
    readonly binding: 'rpc-native-id' | 'claude-fork-session' | 'opencode-checkpoint'
    /** Null when the RPC result is final. */
    readonly readiness: ForkChildReadiness | null
    /** Source settings the native fork already carries, so they are not replayed onto the child; null when they are replayed. */
    readonly nativeSettings: 'model-and-effort' | null
    /** The runtime can add rows while it copies the conversation; the hub then refuses to fork the latest turn. */
    readonly stableTranscriptTail: boolean
}

/** Fork entry the session list offers for an active session; null when it offers none. */
type SessionListFork = 'current' | null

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
    /** Identity required for hub deduplication; null when hub deduplication is disabled. */
    readonly nativeIdDedupPolicy: NativeIdDedupPolicy
    /** How a queued message is delivered into an active turn; null if the flavor cannot steer. */
    readonly steering: SteeringCapability | null
    /** Metadata key holding this flavor's native resume id; null when it has none. */
    readonly nativeSessionIdField: NativeSessionIdField | null
    /** Runtime binding that participates in native identity; null when the id alone identifies the conversation. */
    readonly nativeIdentityBinding: NativeIdentityBinding
    /** Native transcript import offered for stopped sessions; null when none is offered. */
    readonly nativeTranscriptImport: NativeTranscriptImport
    /** On-disk chat store holding the native id; null when the id is not stored there. */
    readonly nativeChatStore: NativeChatStore
    /** True when the same native id on another machine is a different conversation. */
    readonly machineScopedNativeId: boolean
    /** Stored messages that recover this flavor's native id; null when none. */
    readonly nativeIdRecoveryFromMessages: NativeIdRecoverySource | null
    /** Hub rewind protocol used when a session advertises `rewindToMessage`. */
    readonly rewindProtocol: RewindProtocol
    /** How a persisted pending rewind intent restores hub history without diverging; null marks history diverged. */
    readonly rewindHistoryRestore: RewindHistoryRestore
    /** Rewind-safe shutdown preparation required before stopping a running session; null when none is required. */
    readonly rewindStopPreparation: RewindStopPreparation
    /** Runner protocol that forks a stopped session from its native history; null when a stopped session cannot fork. */
    readonly archivedFork: ArchivedFork
    /** Where a running session can fork; null requires an idle session. */
    readonly forkWhileRunning: ForkWhileRunning
    /** Who places the fork preview cut of an active session; null cuts from hub rows. */
    readonly forkPreviewCut: ForkPreviewCut
    /** Native fork child handling; null when the flavor forks no native child. */
    readonly forkChild: ForkChildTrait | null
    /** Fork entry the session list offers for an active session; null when it offers none. */
    readonly sessionListFork: SessionListFork
}

type LaunchModeOf<
    TModes extends readonly PermissionMode[],
    TLaunchModes extends readonly PermissionMode[] | null,
> = TLaunchModes extends readonly PermissionMode[] ? TLaunchModes[number] : TModes[number]

type FlavorSpec<
    TModes extends readonly PermissionMode[],
    TLaunchModes extends readonly PermissionMode[] | null = null,
    TNativeSessionIdField extends NativeSessionIdField | null = null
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
    nativeIdDedupPolicy: NativeIdDedupPolicy
    steering: SteeringCapability | null
    nativeSessionIdField: TNativeSessionIdField
    nativeIdentityBinding: NativeIdentityBinding
    nativeTranscriptImport: NativeTranscriptImport
    nativeChatStore: NativeChatStore
    machineScopedNativeId: boolean
    nativeIdRecoveryFromMessages: NativeIdRecoverySource | null
    rewindProtocol: RewindProtocol
    rewindHistoryRestore: RewindHistoryRestore
    rewindStopPreparation: RewindStopPreparation
    archivedFork: ArchivedFork
    forkWhileRunning: ForkWhileRunning
    forkPreviewCut: ForkPreviewCut
    forkChild: ForkChildTrait | null
    sessionListFork: SessionListFork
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

/** Traits inferred from a flavor declaration, preserving its literal fields. */
type FlavorOf<
    TModes extends readonly PermissionMode[],
    TLaunchModes extends readonly PermissionMode[] | null,
    TNativeSessionIdField extends NativeSessionIdField | null
> = Omit<FlavorTraits, keyof LaunchPermissionTraits | 'permissionModes' | 'allowsPermissionMode' | 'nativeSessionIdField'>
    & LaunchPermissionTraits<LaunchModeOf<TModes, TLaunchModes>> & {
    readonly permissionModes: TModes
    readonly nativeSessionIdField: TNativeSessionIdField
    allowsPermissionMode(mode: string): mode is TModes[number]
}

function defineFlavor<
    const TModes extends readonly PermissionMode[],
    const TLaunchModes extends readonly PermissionMode[] | null = null,
    const TNativeSessionIdField extends NativeSessionIdField | null = null
>(
    spec: FlavorSpec<TModes, TLaunchModes, TNativeSessionIdField>
): FlavorOf<TModes, TLaunchModes, TNativeSessionIdField> {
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
        nativeIdDedupPolicy: spec.nativeIdDedupPolicy,
        steering: spec.steering,
        nativeSessionIdField: spec.nativeSessionIdField,
        nativeIdentityBinding: spec.nativeIdentityBinding,
        nativeTranscriptImport: spec.nativeTranscriptImport,
        nativeChatStore: spec.nativeChatStore,
        machineScopedNativeId: spec.machineScopedNativeId,
        nativeIdRecoveryFromMessages: spec.nativeIdRecoveryFromMessages,
        rewindProtocol: spec.rewindProtocol,
        rewindHistoryRestore: spec.rewindHistoryRestore,
        rewindStopPreparation: spec.rewindStopPreparation,
        archivedFork: spec.archivedFork,
        forkWhileRunning: spec.forkWhileRunning,
        forkPreviewCut: spec.forkPreviewCut,
        forkChild: spec.forkChild,
        sessionListFork: spec.sessionListFork,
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
    nativeIdDedupPolicy: 'native-id',
    nativeSessionIdField: 'agySessionId',
    nativeIdentityBinding: null,
    nativeTranscriptImport: null,
    nativeChatStore: null,
    machineScopedNativeId: true,
    nativeIdRecoveryFromMessages: null,
    rewindProtocol: 'native-rpc',
    rewindHistoryRestore: null,
    rewindStopPreparation: null,
    archivedFork: null,
    forkWhileRunning: null,
    forkPreviewCut: null,
    forkChild: { binding: 'rpc-native-id', readiness: { await: 'exact-native-id', sessionReady: true }, nativeSettings: null, stableTranscriptTail: true },
    sessionListFork: null,
    modelField: { kind: 'select', optionSource: 'machine' },
    settingsFields: [],
    effort: { wireField: 'effort', valueSource: 'runtime-first', field: { kind: 'select', optionSource: 'model' }, displayWireField: 'effort', defaultWhenUnset: false, withModelChange: true, launchGatedBySelectedModel: true },
    permissionReplyStyle: 'generic',
    permissionModes: ['request-review', 'acceptEdits', 'auto', 'plan', 'always-proceed'],
    // `auto` is advertised per ACP session (metadata.agyAvailableModes), so it
    // is a session mode only — never a launch default on any surface.
    launchPermissionModes: ['request-review', 'acceptEdits', 'plan', 'always-proceed'],
    decisionToolNamePrefix: null,
    ownPermissionFormState: false,
    migratesYoloToggle: true,
    creatable: true,
    // Concurrent ACP `session/prompt` (`agy acp`); agy answers the interrupted request at once and folds the steer in after any running tool call finishes.
    steering: {
        activeTurnState: 'steeringActive',
        supportsSession: isAgyAcpSession,
        // Only the CLI worker that wrote the steer ever sees agy's answer, so
        // its death or replacement leaves the row without a confirmer.
        singleWorkerSteerDelivery: true,
        explicitSteerToRuntime: false,
        followUpNeedsAutomaticSteer: false,
        steerConfirmedAtTurnEnd: true,
        // The ACP marker arrives only once the CLI has picked the transport, a
        // few seconds after spawn; until then a fresh session gets this hint.
        unsupportedSessionHint: 'Antigravity is not running on agy acp (yet); Steer is not available',
    },
})

const claude = defineFlavor({
    label: 'Claude',
    supportsModelChange: true,
    nativeIdDedupPolicy: 'native-id',
    nativeSessionIdField: 'claudeSessionId',
    nativeIdentityBinding: null,
    nativeTranscriptImport: null,
    nativeChatStore: null,
    machineScopedNativeId: true,
    nativeIdRecoveryFromMessages: NativeIdRecovery.Claude,
    rewindProtocol: 'native-rpc',
    rewindHistoryRestore: 'pending-intent',
    rewindStopPreparation: null,
    archivedFork: null,
    forkWhileRunning: null,
    forkPreviewCut: null,
    forkChild: { binding: 'claude-fork-session', readiness: { await: 'claude-distinct-native-id' }, nativeSettings: null, stableTranscriptTail: false },
    sessionListFork: null,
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
    steering: {
        activeTurnState: 'steeringActive',
        singleWorkerSteerDelivery: true,
        explicitSteerToRuntime: false,
        followUpNeedsAutomaticSteer: true,
        steerConfirmedAtTurnEnd: false,
        unsupportedSessionHint: null,
    },
})

const codex = defineFlavor({
    label: 'Codex',
    supportsModelChange: true,
    nativeIdDedupPolicy: 'native-id',
    nativeSessionIdField: 'codexSessionId',
    nativeIdentityBinding: 'codex-runtime',
    nativeTranscriptImport: 'codex',
    nativeChatStore: null,
    machineScopedNativeId: true,
    nativeIdRecoveryFromMessages: NativeIdRecovery.Codex,
    rewindProtocol: 'native-rpc',
    rewindHistoryRestore: null,
    rewindStopPreparation: null,
    archivedFork: 'codex-runner',
    forkWhileRunning: 'codex-shared-turns',
    forkPreviewCut: 'runner',
    forkChild: { binding: 'rpc-native-id', readiness: null, nativeSettings: null, stableTranscriptTail: false },
    sessionListFork: 'current',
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
    // App-server `turn/steer` (true mid-turn inject); the shared app-server, not the CLI worker, confirms the steer.
    steering: {
        activeTurnState: 'steeringActive',
        singleWorkerSteerDelivery: false,
        explicitSteerToRuntime: false,
        followUpNeedsAutomaticSteer: false,
        steerConfirmedAtTurnEnd: false,
        unsupportedSessionHint: null,
    },
})

const dsh = defineFlavor({
    label: 'DeepSeek Harness',
    supportsModelChange: true,
    nativeIdDedupPolicy: 'confirmed-dsh',
    nativeSessionIdField: 'dshSessionId',
    nativeIdentityBinding: null,
    nativeTranscriptImport: null,
    nativeChatStore: null,
    machineScopedNativeId: true,
    nativeIdRecoveryFromMessages: null,
    rewindProtocol: 'native-rpc',
    rewindHistoryRestore: null,
    rewindStopPreparation: null,
    archivedFork: null,
    forkWhileRunning: null,
    forkPreviewCut: null,
    forkChild: null,
    sessionListFork: null,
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
    nativeIdDedupPolicy: 'native-id',
    nativeSessionIdField: 'copilotSessionId',
    nativeIdentityBinding: null,
    nativeTranscriptImport: null,
    nativeChatStore: null,
    machineScopedNativeId: true,
    nativeIdRecoveryFromMessages: null,
    rewindProtocol: 'native-rpc',
    rewindHistoryRestore: null,
    rewindStopPreparation: null,
    archivedFork: null,
    forkWhileRunning: null,
    forkPreviewCut: null,
    forkChild: null,
    sessionListFork: null,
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
    nativeIdDedupPolicy: 'native-id',
    nativeSessionIdField: 'cursorSessionId',
    nativeIdentityBinding: null,
    nativeTranscriptImport: null,
    nativeChatStore: 'cursor',
    machineScopedNativeId: true,
    nativeIdRecoveryFromMessages: null,
    rewindProtocol: 'native-rpc',
    rewindHistoryRestore: null,
    rewindStopPreparation: null,
    archivedFork: null,
    forkWhileRunning: null,
    forkPreviewCut: null,
    forkChild: null,
    sessionListFork: null,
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
    steering: {
        activeTurnState: 'steeringActive',
        supportsSession: isCursorAcpSession,
        // The ACP backend owns the in-flight prompt, but only the CLI worker
        // that wrote the steer reports its outcome back to the hub.
        singleWorkerSteerDelivery: true,
        explicitSteerToRuntime: false,
        followUpNeedsAutomaticSteer: false,
        steerConfirmedAtTurnEnd: false,
        unsupportedSessionHint: null,
    },
})

const gemini = defineFlavor({
    label: 'Gemini',
    supportsModelChange: true,
    nativeIdDedupPolicy: 'native-id',
    nativeSessionIdField: 'geminiSessionId',
    nativeIdentityBinding: null,
    nativeTranscriptImport: null,
    nativeChatStore: null,
    machineScopedNativeId: false,
    nativeIdRecoveryFromMessages: null,
    rewindProtocol: 'native-rpc',
    rewindHistoryRestore: null,
    rewindStopPreparation: null,
    archivedFork: null,
    forkWhileRunning: null,
    forkPreviewCut: null,
    forkChild: null,
    sessionListFork: null,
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
    nativeIdDedupPolicy: 'native-id',
    nativeSessionIdField: 'grokSessionId',
    nativeIdentityBinding: null,
    nativeTranscriptImport: null,
    nativeChatStore: null,
    machineScopedNativeId: true,
    nativeIdRecoveryFromMessages: null,
    rewindProtocol: 'native-rpc',
    rewindHistoryRestore: null,
    rewindStopPreparation: null,
    archivedFork: null,
    forkWhileRunning: null,
    forkPreviewCut: null,
    forkChild: { binding: 'rpc-native-id', readiness: { await: 'exact-native-id', sessionReady: false }, nativeSettings: null, stableTranscriptTail: false },
    sessionListFork: null,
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
    // `_x.ai/interject` folds text into the in-flight `session/prompt`. An idle call starts a new turn, so the launcher only sends one while that prompt is outstanding.
    steering: {
        activeTurnState: 'steeringActive',
        singleWorkerSteerDelivery: true,
        explicitSteerToRuntime: false,
        followUpNeedsAutomaticSteer: false,
        steerConfirmedAtTurnEnd: false,
        unsupportedSessionHint: null,
    },
})

const kimi = defineFlavor({
    label: 'Kimi',
    supportsModelChange: true,
    // Kimi can publish an id before the journal confirms it.
    nativeIdDedupPolicy: null,
    nativeSessionIdField: 'kimiSessionId',
    nativeIdentityBinding: null,
    nativeTranscriptImport: null,
    nativeChatStore: null,
    machineScopedNativeId: true,
    nativeIdRecoveryFromMessages: null,
    rewindProtocol: 'native-rpc',
    rewindHistoryRestore: null,
    rewindStopPreparation: null,
    archivedFork: null,
    forkWhileRunning: null,
    forkPreviewCut: null,
    forkChild: null,
    sessionListFork: null,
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
    nativeIdDedupPolicy: 'native-id',
    nativeSessionIdField: 'opencodeSessionId',
    nativeIdentityBinding: null,
    nativeTranscriptImport: null,
    nativeChatStore: null,
    machineScopedNativeId: true,
    nativeIdRecoveryFromMessages: null,
    rewindProtocol: 'opencode-reconciled',
    rewindHistoryRestore: null,
    rewindStopPreparation: 'prepare-lease',
    archivedFork: null,
    forkWhileRunning: null,
    forkPreviewCut: null,
    forkChild: { binding: 'opencode-checkpoint', readiness: { await: 'exact-native-id', sessionReady: true }, nativeSettings: null, stableTranscriptTail: false },
    sessionListFork: null,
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
    steering: {
        activeTurnState: 'steeringActive',
        singleWorkerSteerDelivery: true,
        explicitSteerToRuntime: false,
        followUpNeedsAutomaticSteer: false,
        steerConfirmedAtTurnEnd: false,
        unsupportedSessionHint: null,
    },
})

const pi = defineFlavor({
    label: 'Pi',
    supportsModelChange: true,
    nativeIdDedupPolicy: 'native-id',
    nativeSessionIdField: 'piSessionId',
    nativeIdentityBinding: null,
    nativeTranscriptImport: 'pi',
    nativeChatStore: null,
    machineScopedNativeId: true,
    nativeIdRecoveryFromMessages: null,
    rewindProtocol: 'native-rpc',
    rewindHistoryRestore: null,
    rewindStopPreparation: null,
    archivedFork: null,
    forkWhileRunning: null,
    forkPreviewCut: null,
    forkChild: { binding: 'rpc-native-id', readiness: { await: 'exact-native-id', sessionReady: true }, nativeSettings: 'model-and-effort', stableTranscriptTail: false },
    sessionListFork: null,
    modelField: { kind: 'grouped-select', optionSource: 'machine' },
    settingsFields: [],
    effort: { wireField: 'effort', valueSource: 'runtime-first', field: { kind: 'select', optionSource: 'static' }, displayWireField: 'effort', defaultWhenUnset: false, withModelChange: false, launchGatedBySelectedModel: false },
    permissionReplyStyle: 'generic',
    // Pi core never asks; the modes only gate the bundled extension's HAPI peer-tool confirmation.
    permissionModes: ['default', 'yolo'],
    launchPermissionModes: null,
    decisionToolNamePrefix: null,
    ownPermissionFormState: false,
    migratesYoloToggle: false,
    creatable: true,
    // Native steer over the Pi runtime. An explicit steer request goes straight
    // to the runtime, so the queued row stays queued and stays replayable.
    steering: {
        activeTurnState: 'thinking',
        singleWorkerSteerDelivery: false,
        explicitSteerToRuntime: true,
        followUpNeedsAutomaticSteer: false,
        steerConfirmedAtTurnEnd: false,
        unsupportedSessionHint: null,
    },
})

// One entry per flavor; the key is the flavor id stored in session metadata.
export const Flavors = {
    agy, claude, codex, dsh, copilot, cursor, gemini, grok, kimi, opencode, pi,
} satisfies Record<string, FlavorTraits>

export type AgentFlavor = keyof typeof Flavors

/** Flavor keys whose declarations include a native id field. */
type NativeIdFlavor = {
    [K in AgentFlavor]: typeof Flavors[K]['nativeSessionIdField'] extends NativeSessionIdField ? K : never
}[AgentFlavor]

/** Native id metadata key declared by a flavor. */
type NativeIdFieldOf<T extends NativeIdFlavor> = typeof Flavors[T]['nativeSessionIdField']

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
    nativeIdDedupPolicy: null,
    nativeSessionIdField: null,
    nativeIdentityBinding: null,
    nativeTranscriptImport: null,
    nativeChatStore: null,
    machineScopedNativeId: false,
    nativeIdRecoveryFromMessages: null,
    rewindProtocol: 'native-rpc',
    rewindHistoryRestore: null,
    rewindStopPreparation: null,
    archivedFork: null,
    forkWhileRunning: null,
    forkPreviewCut: null,
    forkChild: null,
    sessionListFork: null,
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

/** A known flavor that declares a field never resolves to null; anything else may. */
export function getNativeSessionIdField<T extends AgentFlavor>(
    flavor: T
): NativeSessionIdField | Extract<typeof Flavors[T]['nativeSessionIdField'], null>
export function getNativeSessionIdField(flavor: string | null | undefined): NativeSessionIdField | null
export function getNativeSessionIdField(flavor: string | null | undefined): NativeSessionIdField | null {
    return traitsOf(flavor).nativeSessionIdField
}

export function getNativeIdDedupPolicy(flavor: string | null | undefined): NativeIdDedupPolicy {
    return traitsOf(flavor).nativeIdDedupPolicy
}

/** True when a declared native id field belongs to a machine-scoped flavor. */
export function isMachineScopedNativeIdField(field: NativeSessionIdField): boolean {
    return isMachineScopedNativeId(getFlavorForNativeIdField(field))
}

const NATIVE_ID_FIELDS: readonly NativeSessionIdField[] = AGENT_FLAVORS
    .map((flavor) => getNativeSessionIdField(flavor))
    .filter((field): field is NativeSessionIdField => field !== null)

/** All declared native id keys, in declaration order. */
export function getNativeIdFields(): readonly NativeSessionIdField[] {
    return NATIVE_ID_FIELDS
}

// Rows without a known flavor have no declared field. A session summary shows
// the first id it finds in this order. Pi is absent: legacy rows predate it.
const LEGACY_NATIVE_ID_FIELDS_IN_DISPLAY_ORDER: readonly NativeSessionIdField[] = [
    'codexSessionId', 'claudeSessionId', 'geminiSessionId', 'opencodeSessionId',
    'grokSessionId', 'agySessionId', 'cursorSessionId', 'kimiSessionId',
    'copilotSessionId', 'dshSessionId'
]

// The hub deduplicates rows without a known flavor by the first id it finds
// in this order. It differs from the display order: Cursor precedes
// Antigravity, Pi is included, and Kimi and DSH ids are never merged by their
// raw value.
const LEGACY_NATIVE_ID_FIELDS_IN_DEDUP_ORDER: readonly NativeSessionIdField[] = [
    'codexSessionId', 'claudeSessionId', 'geminiSessionId', 'opencodeSessionId',
    'grokSessionId', 'cursorSessionId', 'piSessionId', 'agySessionId',
    'copilotSessionId'
]

/** Fields that can hold a row's raw dedup id: its declared field, or the legacy dedup order. */
function getNativeIdDedupFieldsForFlavor(flavor: string | null | undefined): readonly NativeSessionIdField[] {
    if (!isKnownFlavor(flavor)) return LEGACY_NATIVE_ID_FIELDS_IN_DEDUP_ORDER
    const field = getNativeSessionIdField(flavor)
    return field !== null && getNativeIdDedupPolicy(flavor) === 'native-id' ? [field] : []
}

type NativeIdMetadata = Partial<Record<NativeSessionIdField, string>> & {
    flavor?: string | null
}

/** Resolves the key and value a row is deduplicated by when its id is merged by raw value. */
export function resolveNativeIdForDedup(
    metadata: NativeIdMetadata | null | undefined
): { field: NativeSessionIdField; value: string } | null {
    if (!metadata) return null
    for (const field of getNativeIdDedupFieldsForFlavor(metadata.flavor)) {
        const value = metadata[field]
        if (typeof value === 'string' && value.length > 0) return { field, value }
    }
    return null
}

/** Native id identity the hub merges rows by, with every part that keeps two rows apart. */
export type NativeIdDedupIdentity = {
    field: NativeSessionIdField
    value: string
    /** Recorded machine for a machine-scoped field; null when the field is not scoped or no machine is recorded. */
    machineId: string | null
    /** Runtime binding for a field whose flavor declares one; null otherwise. */
    bindingId: string | null
}

type NativeIdDedupMetadata = NativeIdMetadata & {
    machineId?: string | null
    codexRuntime?: { bindingId?: string } | null
}

/** Resolves the full raw dedup identity of a row from its stored metadata. */
export function resolveNativeIdDedupIdentity(
    metadata: NativeIdDedupMetadata | null | undefined
): NativeIdDedupIdentity | null {
    const resolved = resolveNativeIdForDedup(metadata)
    if (!resolved || !metadata) return null
    const machineId = isMachineScopedNativeIdField(resolved.field)
        && typeof metadata.machineId === 'string'
        && metadata.machineId.length > 0
        ? metadata.machineId
        : null
    const bindingId = getNativeIdentityBinding(getFlavorForNativeIdField(resolved.field)) === 'codex-runtime'
        ? metadata.codexRuntime?.bindingId ?? null
        : null
    return { field: resolved.field, value: resolved.value, machineId, bindingId }
}

export function isSameNativeIdDedupIdentity(
    a: NativeIdDedupIdentity | null,
    b: NativeIdDedupIdentity | null
): boolean {
    if (a === null || b === null) return a === b
    return a.field === b.field
        && a.value === b.value
        && a.machineId === b.machineId
        && a.bindingId === b.bindingId
}

/** Legacy native id keys a summary reads for rows whose flavor is missing or unknown. */
export function getLegacyNativeIdFieldsInDisplayOrder(): readonly NativeSessionIdField[] {
    return LEGACY_NATIVE_ID_FIELDS_IN_DISPLAY_ORDER
}

const FLAVOR_BY_NATIVE_ID_FIELD = new Map<NativeSessionIdField, AgentFlavor>(
    AGENT_FLAVORS.flatMap((flavor) => {
        const field = getNativeSessionIdField(flavor)
        return field === null ? [] : [[field, flavor] as const]
    })
)

/** Flavor that declares a native id field, for callers holding only a metadata key. */
export function getFlavorForNativeIdField(field: NativeSessionIdField | null | undefined): AgentFlavor | undefined {
    return field === null || field === undefined ? undefined : FLAVOR_BY_NATIVE_ID_FIELD.get(field)
}

export function isMachineScopedNativeId(flavor: string | null | undefined): boolean {
    return traitsOf(flavor).machineScopedNativeId
}

export function getNativeIdRecoverySource(flavor: string | null | undefined): NativeIdRecoverySource | null {
    return traitsOf(flavor).nativeIdRecoveryFromMessages
}

export function recoversNativeIdFromMessages(flavor: string | null | undefined): boolean {
    return getNativeIdRecoverySource(flavor) !== null
}

export function getNativeIdentityBinding(flavor: string | null | undefined): NativeIdentityBinding {
    return traitsOf(flavor).nativeIdentityBinding
}

export function getNativeTranscriptImport(flavor: string | null | undefined): NativeTranscriptImport {
    return traitsOf(flavor).nativeTranscriptImport
}

export function getNativeChatStore(flavor: string | null | undefined): NativeChatStore {
    return traitsOf(flavor).nativeChatStore
}

export function getNativeSessionId(
    metadata: Metadata | null | undefined,
    flavor: string | null | undefined
): string | undefined {
    const field = getNativeSessionIdField(flavor)
    if (!field || !metadata) return undefined
    const value = metadata[field]
    return typeof value === 'string' ? value : undefined
}

/** Returns metadata with `id` stored in the flavor's declared native id field. */
export function withNativeSessionId<T extends NativeIdFlavor>(
    metadata: Metadata,
    flavor: T,
    id: string
): Metadata & Record<NativeIdFieldOf<T>, string> {
    const field: NativeIdFieldOf<T> = Flavors[flavor].nativeSessionIdField
    return { ...metadata, [field]: id } as Metadata & Record<NativeIdFieldOf<T>, string>
}

export function getRewindProtocol(flavor: string | null | undefined): RewindProtocol {
    return traitsOf(flavor).rewindProtocol
}

/** How a persisted pending rewind intent restores hub history without diverging; an absent (undefined) flavor uses Claude, a null flavor is unregistered. */
export function getRewindHistoryRestore(flavor: string | null | undefined): RewindHistoryRestore {
    return traitsOf(flavor === undefined ? 'claude' : flavor).rewindHistoryRestore
}

export function getRewindStopPreparation(flavor: string | null | undefined): RewindStopPreparation {
    return traitsOf(flavor).rewindStopPreparation
}

export function getArchivedFork(flavor: string | null | undefined): ArchivedFork {
    return traitsOf(flavor).archivedFork
}

export function getForkWhileRunning(flavor: string | null | undefined): ForkWhileRunning {
    return traitsOf(flavor).forkWhileRunning
}

export function getForkPreviewCut(flavor: string | null | undefined): ForkPreviewCut {
    return traitsOf(flavor).forkPreviewCut
}

export function getForkChild(flavor: string | null | undefined): ForkChildTrait | null {
    return traitsOf(flavor).forkChild
}

export function getSessionListFork(flavor: string | null | undefined): SessionListFork {
    return traitsOf(flavor).sessionListFork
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

/** One CLI worker owns the confirmation of these steers; the hub turns its unconfirmed `dispatching` rows indeterminate when that worker ends or is replaced. */
export function ownsSingleWorkerSteerDelivery(flavor: string | null | undefined): boolean {
    return getSteeringCapability(flavor)?.singleWorkerSteerDelivery === true
}

/** An explicit steer request goes straight to the runtime instead of through the queued row. */
export function steersExplicitRequestToRuntime(flavor: string | null | undefined): boolean {
    return getSteeringCapability(flavor)?.explicitSteerToRuntime === true
}

/** An automatic follow-up steer needs the runner to advertise `capabilities.automaticSteer`. */
export function requiresAutomaticSteerForFollowUp(flavor: string | null | undefined): boolean {
    return getSteeringCapability(flavor)?.followUpNeedsAutomaticSteer === true
}

/** Steers are confirmed only at turn end, so the hub must remember the send time to stamp the row above the reply it caused. */
export function confirmsSteerAtTurnEnd(flavor: string | null | undefined): boolean {
    return getSteeringCapability(flavor)?.steerConfirmedAtTurnEnd === true
}

/** Hint shown when a session's transport cannot steer; null when nothing more specific than "not available" can be said. */
export function getUnsupportedSteeringSessionHint(flavor: string | null | undefined): string | null {
    return getSteeringCapability(flavor)?.unsupportedSessionHint ?? null
}

export function getPermissionModesForFlavor(flavor?: string | null): readonly PermissionMode[] {
    return traitsOf(flavor).permissionModes
}

/**
 * Modes a *new* session of this flavor may launch with: the offered catalog
 * narrowed to `launchPermissionModes`. Session-only modes (agy `auto`, which
 * the CLI advertises per session in `metadata.agyAvailableModes`) are absent,
 * so launch flags, spawn routes and saved defaults can never resolve into
 * them. DSH's spawn presets are launcher-only and not offered, so the result
 * stays empty there.
 */
export function getLaunchablePermissionModesForFlavor(flavor?: string | null): readonly PermissionMode[] {
    const traits = traitsOf(flavor)
    return traits.permissionModes.filter((mode) => traits.allowsLaunchPermissionMode(mode))
}

export function isPermissionModeAllowedForFlavor(mode: PermissionMode, flavor?: string | null): boolean {
    return getPermissionModesForFlavor(flavor).includes(mode)
}
