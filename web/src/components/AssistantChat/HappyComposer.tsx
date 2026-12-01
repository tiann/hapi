import {
    getCodexCollaborationModeOptions,
    getCopilotAgentModeOptions,
    getPermissionModeOptionsForFlavor,
    type CopilotAgentMode
} from '@hapi/protocol'
import { ComposerPrimitive, useAui, useAuiState } from '@assistant-ui/react'
import { flushTapSync } from '@assistant-ui/tap'
import {
    type ChangeEvent as ReactChangeEvent,
    type ClipboardEvent as ReactClipboardEvent,
    type FormEvent as ReactFormEvent,
    type KeyboardEvent as ReactKeyboardEvent,
    type MutableRefObject,
    type SyntheticEvent as ReactSyntheticEvent,
    Fragment,
    useCallback,
    useEffect,
    useSyncExternalStore,
    useImperativeHandle,
    useMemo,
    useRef,
    useState
} from 'react'
import { useNarrowViewport } from '@/hooks/useNarrowViewport'
import { isDictateHotkeyBlockedTarget, shouldInvokeComposerDictateShortcut } from '@/lib/composerDictateShortcut'
import { useChatShortcuts } from '@/hooks/useChatShortcuts'
import { formatChatShortcut, isChatShortcutEvent, isGlobalChatShortcutInScope, matchesChatShortcut } from '@/lib/chatShortcuts'
import { isRichComposerMentionsEnabled, resolveComposerPlaceholderKey } from '@/lib/composerSegments'
import { dictationDirectSendEligible, sendVoiceMessage } from '@/lib/dictationSend'
import type { SessionMentionResolveResult } from '@/components/AssistantChat/RichComposerInput'
import {
    RichComposerInput,
    type RichComposerInputHandle,
} from '@/components/AssistantChat/RichComposerInput'
import { useFue } from '@/lib/use-fue'
import { FueCallout, FueDot } from '@/components/Fue'
import type { AgentState, CodexCollaborationMode, PermissionMode, PiModelSummary } from '@/types/api'
import type { SuggestionHandler, Suggestion } from '@/hooks/useActiveSuggestions'
import type { ConversationStatus } from '@/realtime/types'
import { useActiveWord } from '@/hooks/useActiveWord'
import { useActiveSuggestions } from '@/hooks/useActiveSuggestions'
import { applySuggestion } from '@/utils/applySuggestion'
import { usePlatform } from '@/hooks/usePlatform'
import { usePWAInstall } from '@/hooks/usePWAInstall'
import { supportsEffort, supportsModelChange, usesModelReasoningEffort, PI_THINKING_LEVEL_LABELS } from '@hapi/protocol'
import type { PiThinkingLevel } from '@hapi/protocol'
import { markSkillUsed } from '@/lib/recent-skills'
import { useComposerDraft } from '@/hooks/useComposerDraft'
import type { AttachmentDraftInput } from '@/lib/composer-attachment-drafts'
import { clearDraftsAfterSend } from '@/lib/clearDraftsAfterSend'
import { consumePendingComposerSend, getPendingComposerSend, getComposerSendSettlement, getComposerSendSettlements, subscribeComposerSendState, getComposerDraftRevision, recordSuccessfulComposerClear, getComposerProgrammaticEditRevision, recordComposerProgrammaticEdit, recordComposerTextChange, recordComposerDraftChange } from '@/lib/composer-send-state'
import { persistInactiveComposerAttachments, setComposerDraftSnapshot, updateComposerDraftTextSnapshot, attachmentDraftRevision, resetInactiveComposerAttachmentVisibility } from '@/lib/composer-draft-transfer'
import { useComposerEnterBehavior } from '@/hooks/useComposerEnterBehavior'
import { FloatingOverlay } from '@/components/ChatInput/FloatingOverlay'
import { Autocomplete } from '@/components/ChatInput/Autocomplete'
import { StatusBar, type StatusBarInputTranslation } from '@/components/AssistantChat/StatusBar'
import {
    ComposerButtons,
    UnifiedButton,
    isComposerPrimaryFillHeight,
} from '@/components/AssistantChat/ComposerButtons'
import type { PendingSchedule } from '@/components/AssistantChat/ScheduleTimePicker'
import { SortableComposerAttachments } from '@/components/AssistantChat/SortableComposerAttachments'
import { ComposerParkingContext } from '@/components/AssistantChat/composerParkingContext'
import type { ScratchlistParkResult } from '@/lib/scratchlistAttachmentFlow'
import { getCursorReasoningOptions } from '@/lib/cursorModelOptions'
import { useTranslation } from '@/lib/use-translation'
import { getModelOptionsForFlavor, getNextModelForFlavor } from './modelOptions'
import { getClaudeComposerEffortOptions } from './claudeEffortOptions'
import { getCodexComposerReasoningEffortOptions } from './codexReasoningEffortOptions'
import { getDisplayedCodexServiceTier } from './codexFastMode'
import { getPiThinkingLevelOptions, getHighestThinkingLevel, isThinkingLevelSupported } from './piThinkingLevelOptions'
import { groupModelsByProvider } from './piModelGroups'
import type { ApiClient } from '@/api/client'
import { useVoiceInputPreferences } from '@/hooks/useVoiceInputPreferences'
import { useDictation } from '@/hooks/useDictation'
import { resolveMessageDeliveryMode, type ComposerSendIntent } from '@/lib/messageDelivery'
import type { MessageDeliveryMode } from '@hapi/protocol'
import type { SendMessageSettlement } from '@/hooks/mutations/useSendMessage'
import { moveAttachmentId, orderItemsById, reconcileAttachmentOrder, replaceAttachmentId, type AttachmentDropPosition } from '@/lib/attachmentOrder'
import type { AttachmentRetryHandler } from './AttachmentItem'

export interface TextInputState {
    text: string
    selection: { start: number; end: number }
}

export function getComposerEscapeAction(input: {
    hasSuggestions: boolean
    showSettings?: boolean
    threadIsRunning: boolean
    isExpanded: boolean
}): 'dismissSettings' | 'clearSuggestions' | 'abort' | 'collapse' | null {
    if (input.showSettings) return 'dismissSettings'
    if (input.hasSuggestions) return 'clearSuggestions'
    if (input.threadIsRunning) return 'abort'
    if (input.isExpanded) return 'collapse'
    return null
}

/**
 * One rejected send.  `id` is bumped per failure so two failures with the
 * same `text` still trigger a fresh restore (the dedupe key is the id, not
 * the text).
 *
 * - `text` is the original input that should be put back into the composer.
 * - `message` is the user-facing error string we render inline.
 * - `scheduledAt` is the absolute epoch-ms the rejected send was bound for,
 *   or null for an immediate send.  When non-null, the composer also
 *   restores the schedule via `onSchedule` so the operator can edit and
 *   retry without silently downgrading a scheduled send to immediate.
 * - `action` is an optional recovery affordance rendered as a button next
 *   to the message.  Used by the inactive-session branch (#918) to expose
 *   a one-click Reopen.  Other failure modes (5xx, network, generic 4xx)
 *   leave this null and only render the message.
 *
 * Owned by the route component (`router.tsx`); the composer is a pure
 * consumer that:
 *  1. restores the text once per `id` via `api.composer().setText`,
 *  2. restores the schedule (if any) via `onSchedule`, and
 *  3. shows a red ring + inline message until the user types or sends.
 */
export type ComposerSendError = {
    id: number
    text: string
    message: string
    scheduledAt: number | null
    /** False for guards that reject before the underlying message mutation starts. */
    mutationStarted: boolean
    /** Wire mode retained for retry/error provenance; composer rendering is mode-agnostic. */
    deliveryMode?: MessageDeliveryMode
    /** True once the user has retried; retain UI but never restore this id again. */
    restoreSuppressed: boolean
    action?: {
        label: string
        onClick: () => void
        pending?: boolean
    } | null
}

type RichComposerBridgeApi = {
    composer: () => {
        setText: (text: string) => void
    }
}

/**
 * The custom rich contenteditable must follow ComposerPrimitive.Input's
 * synchronous composer-write contract. Kept separate so its callback identity
 * is stable across unrelated HappyComposer renders and directly testable.
 */
export function useRichComposerBridge(
    api: RichComposerBridgeApi,
    setInputState: (state: TextInputState) => void,
    sendError: ComposerSendError | null,
    onClearSendError?: () => void,
    onUserEdit?: () => void,
) {
    const onValueChange = useCallback((text: string) => {
        flushTapSync(() => {
            api.composer().setText(text)
        })
    }, [api])

    const onMirrorChange = useCallback((state: TextInputState) => {
        setInputState(state)
    }, [setInputState])

    const onEdit = useCallback(() => {
        onUserEdit?.()
        if (sendError && onClearSendError) onClearSendError()
    }, [sendError, onClearSendError, onUserEdit])

    return { onValueChange, onMirrorChange, onEdit }
}

const defaultSuggestionHandler = async (): Promise<Suggestion[]> => []

/** True when composer text/attachment ids match a pre-park snapshot. */
export function composerParkSnapshotUnchanged(
    snapshot: { text: string; attachments: readonly { id: string }[] },
    current: { text: string; attachments: readonly { id: string }[] },
): boolean {
    return current.text === snapshot.text
        && current.attachments.length === snapshot.attachments.length
        && current.attachments.every(
            (attachment, index) => attachment.id === snapshot.attachments[index]?.id,
        )
}

/**
 * Prefer session `selectedModelVariant` only when it is still among the rows
 * currently shown. After a multi-variant base switch, session state can lag
 * while `cursorDrillDownDefaultVariant` already points at the new base's
 * default — stale variants must not win highlight.
 */
export function resolveVisibleModelEffortSelectedValue(args: {
    options: ReadonlyArray<{ value: string }> | null | undefined
    selectedModelVariant?: string | null
    cursorDrillDownDefaultVariant?: string | null
    model?: string | null
}): string | null | undefined {
    const {
        options,
        selectedModelVariant,
        cursorDrillDownDefaultVariant,
        model
    } = args
    const selectedVisibleVariant = options?.some((option) => option.value === selectedModelVariant)
        ? selectedModelVariant
        : null
    return selectedVisibleVariant ?? cursorDrillDownDefaultVariant ?? model
}

function getNextEffortOption<T extends { value: string | null }>(
    options: readonly T[], current: string | null | undefined, action: 'cycle' | 'decrease' | 'increase',
): T | undefined {
    const levels = action === 'cycle' ? options : options.filter((option) => option.value !== null)
    if (levels.length < 2) return undefined
    const currentIndex = levels.findIndex((option) => option.value === (current ?? null))
    if (action === 'cycle') return levels[(currentIndex + 1) % levels.length]
    // When a provider does not report its default level, choose the explicit limit in the requested direction.
    if (currentIndex < 0) return action === 'decrease' ? levels[0] : levels.at(-1)

    const nextIndex = action === 'decrease' ? currentIndex - 1 : currentIndex + 1
    return levels[nextIndex] ?? levels[currentIndex]
}

export function ModelEffortSettingsSection(props: {
    agentFlavor?: string | null
    options: Array<{ value: string; label: string }>
    selectedValue: string | null | undefined
    controlsDisabled: boolean
    onChange: (value: string) => void
    /** Override the section title (e.g. Cursor base id during nested drill-down). */
    title?: string | null
    /** When set, show a back control above the title (Cursor nested variant drill-down). */
    onBack?: () => void
    backLabel?: string
}) {
    const { t } = useTranslation()
    const {
        agentFlavor,
        options,
        selectedValue,
        controlsDisabled,
        onChange,
        title,
        onBack,
        backLabel
    } = props

    const heading = title
        ?? (agentFlavor === 'cursor' ? t('misc.variant') : t('misc.effort'))

    return (
        <div className="py-2">
            {onBack ? (
                <button
                    type="button"
                    disabled={controlsDisabled}
                    className={`flex w-full items-center px-3 pb-1 text-left text-xs text-[var(--app-hint)] transition-colors ${
                        controlsDisabled
                            ? 'cursor-not-allowed opacity-50'
                            : 'cursor-pointer hover:bg-[var(--app-secondary-bg)] hover:text-[var(--app-link)]'
                    }`}
                    onClick={onBack}
                    onMouseDown={(e) => e.preventDefault()}
                    aria-label={backLabel ?? t('misc.backToModelList')}
                >
                    {backLabel ?? t('misc.backToModelList')}
                </button>
            ) : null}
            <div className="px-3 pb-1 text-xs font-semibold text-[var(--app-hint)]">
                {heading}
            </div>
            {options.map((option) => {
                const isSelected = selectedValue === option.value
                return (
                    <button
                        key={option.value}
                        type="button"
                        disabled={controlsDisabled}
                        className={`flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors ${
                            controlsDisabled
                                ? 'cursor-not-allowed opacity-50'
                                : 'cursor-pointer hover:bg-[var(--app-secondary-bg)]'
                        }`}
                        onClick={() => onChange(option.value)}
                        onMouseDown={(e) => e.preventDefault()}
                    >
                        <div
                            className={`flex h-4 w-4 items-center justify-center rounded-full border-2 ${
                                isSelected
                                    ? 'border-[var(--app-link)]'
                                    : 'border-[var(--app-hint)]'
                            }`}
                        >
                            {isSelected && (
                                <div className="h-2 w-2 rounded-full bg-[var(--app-link)]" />
                            )}
                        </div>
                        <span className={isSelected ? 'text-[var(--app-link)]' : ''}>
                            {option.label}
                        </span>
                    </button>
                )
            })}
        </div>
    )
}

export function HappyComposer(props: {
    sessionId?: string
    focusInputRef?: MutableRefObject<(() => void) | null>
    onUploadDraftSnapshot?: (text: string, attachments: AttachmentDraftInput[]) => void
    onReleaseSentAttachments?: (ids: readonly string[]) => void
    canRestoreAttachments?: boolean
    /** False when SessionChat has no attachment adapter for this session. */
    attachmentsEnabled?: boolean
    disabled?: boolean
    isAborting?: boolean
    permissionMode?: PermissionMode
    collaborationMode?: CodexCollaborationMode
    copilotAgentMode?: CopilotAgentMode
    model?: string | null
    modelReasoningEffort?: string | null
    defaultModelReasoningEffort?: string | null
    effort?: string | null
    active?: boolean
    allowSendWhenInactive?: boolean
    thinking?: boolean
    agentState?: AgentState | null
    onPendingRequestClick?: (requestId: string) => void
    /** Quick toggle for hub input translation; omitted when the hub has no provider. */
    inputTranslation?: StatusBarInputTranslation
    backgroundTaskCount?: number
    contextSize?: number
    contextCacheRead?: number
    contextWindow?: number | null
    /** Model for the context-window heuristic; see StatusBar.contextModel. */
    contextModel?: string | null
    controlledByUser?: boolean
    agentFlavor?: string | null
    /** Session machine, for the plan-quota readout in the status bar. */
    machineId?: string | null
    availableModelOptions?: Array<{ value: string | null; label: string; group?: string }>
    /** Full Pi model data with thinkingLevelMap for provider grouping + thinking level filtering */
    piModels?: PiModelSummary[]
    /** Pi: provider-qualified selected model from metadata (survives reload;
     *  disambiguates when two providers share a modelId). */
    piSelectedModel?: { provider: string; modelId: string } | null
    availableModelReasoningEffortOptions?: Array<{ value: string; name?: string }>
    availableEffortOptions?: Array<{ value: string; name?: string }>
    /** Cursor: selected base model key (not wire id). */
    selectedModelBase?: string | null
    /** Cursor: selected variant sku/wire for highlight when session stores an ACP wire id. */
    selectedModelVariant?: string | null
    /** Cursor: effort/variant wire ids for the selected base model. */
    modelEffortOptions?: Array<{ value: string; label: string }>
    /** Cursor: variant rows for a base key (used for in-place drill-down before parent re-renders). */
    resolveModelVariantsForBase?: (baseKey: string) => readonly { value: string; label: string }[]
    onCollaborationModeChange?: (mode: CodexCollaborationMode) => void
    onCopilotAgentModeChange?: (mode: CopilotAgentMode) => void
    onPermissionModeChange?: (mode: PermissionMode) => void
    onModelChange?: (model: { provider: string; modelId: string } | string | null) => void
    /** Cursor: effort/variant wire id (separate from base model change). */
    onModelEffortChange?: (wireId: string | null) => void
    onModelReasoningEffortChange?: (modelReasoningEffort: string | null) => void
    onEffortChange?: (effort: string | null) => void
    /** Codex Fast mode (service tier): current value ('fast' or null/standard). */
    serviceTier?: string | null
    /** When provided, a Fast-mode toggle renders (Codex GPT-5.5 / GPT-5.4 only). */
    onServiceTierChange?: (serviceTier: string | null) => void
    onSwitchToRemote?: () => void
    onTerminal?: () => void
    terminalUnsupported?: boolean
    autocompletePrefixes?: string[]
    autocompleteSuggestions?: SuggestionHandler
    // Voice assistant props
    voiceStatus?: ConversationStatus
    voiceMicMuted?: boolean
    onVoiceToggle?: () => void
    onVoiceMicToggle?: () => void
    voiceTranscriptionApi?: ApiClient
    /**
     * Resolves the target session for a voice dictation direct-send (same
     * contract as `useSendMessage`'s `resolveSessionId`): an inactive
     * session must be resumed before the message POST, otherwise the hub
     * rejects it with 409 `session_inactive`. Captured at send time and
     * applied after transcription completes, so the send survives
     * navigation while the recording is being processed. When provided,
     * direct voice sends are allowed on inactive sessions (they resume
     * first instead of being downgraded to a plain stop).
     */
    resolveSessionIdForVoice?: (sessionId: string) => Promise<{ sessionId: string; resumed: boolean }>
    /**
     * Called when the voice direct-send resumed an inactive session and
     * the message was delivered to the resumed session id, so the caller
     * can navigate/seed the live session (mirrors `onSessionResolved`).
     */
    onVoiceSessionResolved?: (sessionId: string) => void
    // Schedule props (lifted from internal state when provided)
    pendingSchedule?: PendingSchedule | null
    onSchedule?: (pending: PendingSchedule) => void
    onClearSchedule?: () => void
    // Scratchlist drawer props - SessionChat owns the state. Threaded
    // straight through to ComposerButtons. When undefined, the toggle
    // button doesn't render (back-compat for any other consumer).
    scratchlistMode?: boolean
    scratchlistCount?: number
    onScratchlistToggle?: () => void
    /**
     * Prepare a scratchlist park (migrate only). Caller validates the
     * composer snapshot, then commit()/abort()/beforeClear().
     */
    onParkScratchlist?: (
        text: string,
        pending: readonly import('@assistant-ui/react').Attachment[],
    ) => Promise<ScratchlistParkResult>
    /** Parent disables DragDropZone / scratchlist promote while park is in flight. */
    onScratchlistParkingChange?: (parking: boolean) => void
    /** SessionChat binds Ctrl/Cmd+Shift+D; HappyComposer registers the effective voice toggle. */
    dictateHotkeyRef?: MutableRefObject<(() => void) | null>
    // Set when the most recent send failed (4xx/5xx/network).  The composer
    // restores the original text once per `sendError.id` and renders an
    // inline error affordance until the user dismisses or starts editing.
    sendError?: ComposerSendError | null
    onClearSendError?: () => void
    onSuppressSendErrorRestore?: (id: number) => void
    /** Emitted by SessionChat after a send is accepted. Null attempt ids are settled scratchlist sends. */
    sendAcceptance?: {
        attemptId: string | null
        sessionId?: string
        programmaticEditRevision?: number
        draftRevision?: number
        originalText?: string
        attachmentIds?: readonly string[]
    } | null
    /** Monotonic programmatic Queued Edit revision owned outside this keyed composer. */
    programmaticEditRevision?: number
    /** Terminal result for a chat mutation, including attachment-bearing failures. */
    sendSettlement?: SendMessageSettlement | null
    /** Consume a terminal result after this composer makes its clear/preserve decision. */
    onConsumeSendSettlement?: (attemptId: string) => void
    /**
     * Resume/handoff path for inactive drafts that only exist in IndexedDB
     * (no visible text/attachments for assistant-ui to append).
     */
    onResumeStoredDraft?: () => void | Promise<void>
    /**
     * One-shot intent bridge consumed by useHappyRuntime's onNew callback.
     * SessionChat owns this ref so the composer never retains an explicit
     * queue request after a scratchlist/scheduled/failed early path.
     */
    pendingSendIntentRef?: MutableRefObject<ComposerSendIntent>
    /** Shared order ref consumed by useHappyRuntime when the message is sent. */
    attachmentOrderRef?: MutableRefObject<string[]>
    /** Chip hover / aria-label resolver (SessionChat → useSessions). */
    resolveSessionMentionTooltip?: (id: string, title: string) => SessionMentionResolveResult
}) {
    const { t } = useTranslation()
    const {
        sessionId,
        disabled = false,
        permissionMode: rawPermissionMode,
        collaborationMode: rawCollaborationMode,
        copilotAgentMode: rawCopilotAgentMode,
        model: rawModel,
        modelReasoningEffort: rawModelReasoningEffort,
        defaultModelReasoningEffort,
        effort: rawEffort,
        active = true,
        allowSendWhenInactive = false,
        thinking = false,
        agentState,
        onPendingRequestClick,
        inputTranslation,
        backgroundTaskCount,
        contextSize,
        contextCacheRead,
        contextWindow,
        contextModel,
        controlledByUser = false,
        agentFlavor,
        machineId,
        availableModelOptions,
        piModels,
        piSelectedModel,
        availableModelReasoningEffortOptions,
        availableEffortOptions,
        selectedModelBase,
        selectedModelVariant,
        modelEffortOptions,
        resolveModelVariantsForBase,
        onCollaborationModeChange,
        onCopilotAgentModeChange,
        onPermissionModeChange,
        onModelChange,
        onModelEffortChange,
        onModelReasoningEffortChange,
        onEffortChange,
        serviceTier: rawServiceTier,
        onServiceTierChange,
        onSwitchToRemote,
        onTerminal,
        terminalUnsupported = false,
        autocompletePrefixes = ['@', '/', '$'],
        autocompleteSuggestions = defaultSuggestionHandler,
        voiceStatus = 'disconnected',
        voiceMicMuted = false,
        onVoiceToggle,
        onVoiceMicToggle,
        pendingSchedule: pendingScheduleProp,
        onSchedule: onScheduleProp,
        onClearSchedule: onClearScheduleProp,
        sendError = null,
        onClearSendError,
        onSuppressSendErrorRestore,
        pendingSendIntentRef,
        attachmentOrderRef: externalAttachmentOrderRef,
        resolveSessionMentionTooltip,
    } = props

    // Use ?? so missing values fall back to default (destructuring defaults only handle undefined)
    const permissionMode = rawPermissionMode ?? 'default'
    const collaborationMode = rawCollaborationMode ?? 'default'
    const copilotAgentMode = rawCopilotAgentMode ?? 'interactive'
    const model = rawModel ?? null
    const modelReasoningEffort = rawModelReasoningEffort ?? null
    const effort = rawEffort ?? null
    const serviceTier = rawServiceTier ?? null
    const displayedServiceTier = getDisplayedCodexServiceTier(serviceTier)

    const api = useAui()
    const { composerEnterBehavior } = useComposerEnterBehavior()
    const shortcuts = useChatShortcuts()
    const composerText = useAuiState((s) => s.composer.text)
    const attachments = useAuiState((s) => s.composer.attachments)
    const localAttachmentOrderRef = useRef<string[]>([])
    const attachmentOrderRef = externalAttachmentOrderRef ?? localAttachmentOrderRef
    const retryingAttachmentIdsRef = useRef<Set<string>>(new Set())
    const attachmentIds = useMemo(
        () => attachments.map((attachment) => attachment.id),
        [attachments],
    )
    const orderedAttachmentIds = reconcileAttachmentOrder(attachmentOrderRef.current, attachmentIds)
    attachmentOrderRef.current = orderedAttachmentIds
    const [, setAttachmentOrderRevision] = useState(0)
    const handleAttachmentReorder = useCallback((activeId: string, targetId: string, position: AttachmentDropPosition) => {
        const currentOrder = reconcileAttachmentOrder(attachmentOrderRef.current, attachmentIds)
        const nextOrder = moveAttachmentId(currentOrder, activeId, targetId, position)
        if (nextOrder.every((id, index) => id === currentOrder[index])) return
        attachmentOrderRef.current = nextOrder
        userAttachmentGenerationRef.current += 1
        if (sessionId) recordComposerDraftChange(sessionId)
        setAttachmentOrderRevision((revision) => revision + 1)
    }, [attachmentIds, attachmentOrderRef, sessionId])
    const handleAttachmentRetry = useCallback<AttachmentRetryHandler>((originalId, retryId, originalIndex) => {
        const currentIndex = attachmentOrderRef.current.indexOf(originalId)
        attachmentOrderRef.current = replaceAttachmentId(
            attachmentOrderRef.current,
            originalId,
            retryId,
            currentIndex >= 0 ? currentIndex : originalIndex,
        )
        setAttachmentOrderRevision((revision) => revision + 1)
    }, [attachmentOrderRef])
    const orderedAttachments = orderItemsById(attachments, orderedAttachmentIds)
    const threadIsRunning = useAuiState((s) => s.thread.isRunning)
    const threadIsDisabled = useAuiState((s) => s.thread.isDisabled)
    const composerTextRef = useRef(composerText)
    composerTextRef.current = composerText
    const getCurrentComposerText = useCallback(() => composerTextRef.current, [])
    const setComposerText = useCallback((text: string) => {
        if (sessionId) recordComposerTextChange(sessionId)
        api.composer().setText(text)
    }, [api, sessionId])
    const voiceInput = useVoiceInputPreferences(props.voiceTranscriptionApi ?? null)
    const dictationConfig = useMemo(() => ({
        api: props.voiceTranscriptionApi ?? null,
        provider: voiceInput.provider,
        mode: voiceInput.transcriptionMode,
        getCurrentText: getCurrentComposerText,
        onTextChange: setComposerText,
        sendMessage: async (sessionId: string, text: string, deliveryMode?: MessageDeliveryMode) => {
            if (props.voiceTranscriptionApi) {
                await sendVoiceMessage(props.voiceTranscriptionApi, sessionId, text, deliveryMode)
            }
        }
    }), [
        props.voiceTranscriptionApi,
        voiceInput.provider,
        voiceInput.transcriptionMode,
        getCurrentComposerText,
        setComposerText
    ])
    const dictation = useDictation(dictationConfig)
    const dictationActive = voiceInput.voiceMode === 'dictation'
    let voiceLabel: string | undefined
    if (dictationActive) {
        const label = t('composer.dictate')
        voiceLabel = shortcuts.dictation
            ? t('composer.labelWithShortcut', { label, shortcut: formatChatShortcut(shortcuts.dictation) })
            : label
    }
    const effectiveVoiceStatus = dictationActive ? dictation.status : voiceStatus
    const handleDictationToggle = useCallback(async () => {
        await dictation.toggle()
    }, [dictation])


    const effectiveVoiceToggle = dictationActive
        ? (dictation.supported ? handleDictationToggle : undefined)
        : onVoiceToggle
    const previousVoiceModeRef = useRef(voiceInput.voiceMode)
    useEffect(() => {
        if (previousVoiceModeRef.current === voiceInput.voiceMode) return
        previousVoiceModeRef.current = voiceInput.voiceMode
        if (dictationActive && (voiceStatus === 'connected' || voiceStatus === 'connecting')) {
            onVoiceToggle?.()
        } else if (!dictationActive && (dictation.status === 'connected' || dictation.status === 'connecting')) {
            void dictation.toggle()
        }
    }, [dictationActive, voiceInput.voiceMode, voiceStatus, onVoiceToggle, dictation.status, dictation.toggle])

    const [isParkingScratchlist, setIsParkingScratchlist] = useState(false)
    const parkInFlightRef = useRef(false)
    const onScratchlistParkingChange = props.onScratchlistParkingChange

    useEffect(() => {
        onScratchlistParkingChange?.(isParkingScratchlist)
    }, [isParkingScratchlist, onScratchlistParkingChange])

    const configurationControlsDisabled = (!active && !allowSendWhenInactive) || isParkingScratchlist
    const controlsDisabled = disabled || threadIsDisabled || configurationControlsDisabled
    const trimmed = composerText.trim()
    const hasText = trimmed.length > 0
    const hasAttachments = attachments.length > 0
    const attachmentsReady = !hasAttachments || attachments.every((attachment) => {
        if (attachment.status.type === 'complete') {
            return true
        }
        if (attachment.status.type !== 'requires-action') {
            return false
        }
        const path = (attachment as { path?: string }).path
        return typeof path === 'string' && path.length > 0
    })

    const [inputState, setInputState] = useState<TextInputState>({
        text: '',
        selection: { start: 0, end: 0 }
    })
    const [isExpanded, setIsExpanded] = useState(false)
    const lastSendAcceptanceRef = useRef(props.sendAcceptance)
    const pendingSendEditGenerationRef = useRef<number | null>(null)
    const pendingSendAttachmentGenerationRef = useRef<number | null>(null)
    const pendingSendScheduleGenerationRef = useRef<number | null>(null)
    const pendingSendAttachmentIdsRef = useRef<readonly string[] | null>(null)
    const acceptedSendEditGenerationRef = useRef<{
        attemptId: string
        generation: number
        attachmentGeneration: number
        scheduleGeneration: number
        attachmentIds?: readonly string[]
    } | null>(null)
    const handledSuccessfulSendRef = useRef<string | null>(null)
    const [showSettings, setShowSettings] = useState(false)
    // Anchored settings sheet: the model/effort value buttons open only their
    // own section; the gear (null) opens the full sheet.
    const [settingsSection, setSettingsSection] = useState<'model' | 'effort' | null>(null)
    const isAborting = props.isAborting ?? false
    const [isSwitching, setIsSwitching] = useState(false)
    const [showContinueHint, setShowContinueHint] = useState(false)
    // pendingSchedule is controlled externally when onSchedule prop is provided; otherwise local state
    const [pendingScheduleLocal, setPendingScheduleLocal] = useState<PendingSchedule | null>(null)
    const isControlled = onScheduleProp !== undefined
    const pendingSchedule = isControlled ? (pendingScheduleProp ?? null) : pendingScheduleLocal
    const setPendingSchedule = isControlled ? onScheduleProp : setPendingScheduleLocal
    useEffect(() => {
        const acceptance = props.sendAcceptance
        if (!acceptance || acceptance === lastSendAcceptanceRef.current) return
        lastSendAcceptanceRef.current = acceptance
        if (acceptance.attemptId === null) {
            pendingSendEditGenerationRef.current = null
            pendingSendAttachmentGenerationRef.current = null
            pendingSendScheduleGenerationRef.current = null
            pendingSendAttachmentIdsRef.current = null
            acceptedSendEditGenerationRef.current = null
            if (acceptance.sessionId) {
                consumePendingComposerSend(acceptance.sessionId, null)
            }
            setIsExpanded(false)
            return
        }
        const pendingGeneration = pendingSendEditGenerationRef.current
        const pendingAttachmentGeneration = pendingSendAttachmentGenerationRef.current
        const pendingScheduleGeneration = pendingSendScheduleGenerationRef.current
        const pendingAttachmentIds = pendingSendAttachmentIdsRef.current
        acceptedSendEditGenerationRef.current = pendingGeneration === null
            ? null
            : {
                attemptId: acceptance.attemptId,
                generation: pendingGeneration,
                attachmentGeneration: pendingAttachmentGeneration ?? userAttachmentGenerationRef.current,
                scheduleGeneration: pendingScheduleGeneration ?? userScheduleGenerationRef.current,
                attachmentIds: acceptance.attachmentIds ?? pendingAttachmentIds ?? [],
            }
        pendingSendEditGenerationRef.current = null
        pendingSendAttachmentGenerationRef.current = null
        pendingSendScheduleGenerationRef.current = null
        pendingSendAttachmentIdsRef.current = null
    }, [props.sendAcceptance])

    const textareaRef = useRef<HTMLTextAreaElement>(null)
    const richInputRef = useRef<RichComposerInputHandle>(null)
    const richComposerFueAnchorRef = useRef<HTMLDivElement>(null)
    const settingsButtonRef = useRef<HTMLButtonElement>(null)
    const modelValueButtonRef = useRef<HTMLButtonElement>(null)
    const effortValueButtonRef = useRef<HTMLButtonElement>(null)
    const settingsOverlayRef = useRef<HTMLDivElement>(null)
    // `composer.text === ''` alone is not enough to identify the empty state
    // created by a send. A user can type and delete a fresh draft before the
    // failed mutation reports back. Keep monotonic interaction generations so
    // history still wins over a visually identical empty composer.
    const userEditGenerationRef = useRef(0)
    const userScheduleGenerationRef = useRef(0)
    const userAttachmentGenerationRef = useRef(0)
    const observedAttachmentIdsRef = useRef(new Set(attachments.map((attachment) => attachment.id)))
    const restoredDraftAttachmentIdsRef = useRef(new Set<string>())
    const clearedSentAttachmentIdsRef = useRef(new Set<string>())
    const sendRestoreGuardRef = useRef<{
        userEditGeneration: number
        userScheduleGeneration: number
        userAttachmentGeneration: number
    } | null>(null)
    // Kill-switch only (?richMentions=0 / localStorage=0 / VITE=false). Mount-time
    // read — hard reload required, so no per-keystroke localStorage/URL parse.
    const [richMentionsEnabled] = useState(() => isRichComposerMentionsEnabled())
    const {
        status: richComposerFueStatus,
        engage: engageRichComposerFue,
        dismiss: dismissRichComposerFue,
    } = useFue('rich-composer-mentions')
    const prevControlledByUser = useRef(controlledByUser)

    // Composer itself is the affordance: open the FUE callout once the rich
    // path is live. Relying on DOM focus alone is flaky (programmatic
    // autofocus / Playwright headless often skip the focus event).
    useEffect(() => {
        if (!richMentionsEnabled) return
        engageRichComposerFue()
    }, [richMentionsEnabled, engageRichComposerFue])

    const recordUserEdit = useCallback(() => {
        userEditGenerationRef.current += 1
        if (sessionId) recordComposerTextChange(sessionId)
    }, [sessionId])
    const handleAttachmentRemove = useCallback(() => {
        userAttachmentGenerationRef.current += 1
        if (sessionId) recordComposerDraftChange(sessionId)
    }, [sessionId])
    const handleUserEdit = useCallback(() => {
        recordUserEdit()
        // Editing the restored text is the operator's "I'm handling it"
        // signal -- drop the inline error so the affordance doesn't shout
        // at them while they fix the message.
        if (sendError && onClearSendError) {
            onClearSendError()
        }
    }, [recordUserEdit, sendError, onClearSendError])

    const {
        onValueChange: handleRichValueChange,
        onMirrorChange: handleRichMirrorChange,
        onEdit: handleRichEdit,
    } = useRichComposerBridge(api, setInputState, sendError, onClearSendError, recordUserEdit)

    const attachmentDrafts = orderedAttachments.flatMap((attachment) => {
        if (!attachment.file || clearedSentAttachmentIdsRef.current.has(attachment.id)) return []
        const upload = attachment as typeof attachment & { path?: string; previewUrl?: string; uploadSessionId?: string }
        return [{
            id: attachment.id,
            file: attachment.file,
            path: upload.path,
            previewUrl: upload.previewUrl,
            uploadSessionId: upload.uploadSessionId,
        }]
    })
    const attachmentRevision = attachmentDraftRevision(attachmentDrafts)
    const latestComposerTextRef = useRef(composerText)
    latestComposerTextRef.current = composerText
    const attachmentDraftsRef = useRef(attachmentDrafts)
    attachmentDraftsRef.current = attachmentDrafts
    const draftHydration = useComposerDraft(
        sessionId,
        composerText,
        attachmentDrafts,
        props.canRestoreAttachments ?? active,
        (text) => api.composer().setText(text),
        (file) => api.composer().addAttachment(file),
        (ids) => {
            for (const id of ids) restoredDraftAttachmentIdsRef.current.add(id)
        },
    )
    const canHydrateAttachments = props.canRestoreAttachments ?? active
    const hiddenAttachmentStatePending =
        !canHydrateAttachments
        && (draftHydration.sessionId !== sessionId || !draftHydration.complete)
    const hasHiddenAttachments =
        !canHydrateAttachments && draftHydration.hasStoredAttachments
    const hasAnyAttachments = hasAttachments || hasHiddenAttachments
    const blocksScheduling =
        hasAttachments || hasHiddenAttachments || hiddenAttachmentStatePending
    // Mirrors handleSend's dictation branch (see dictationDirectSendEligible):
    // the dictation Send button must only appear when clicking it will actually
    // run the session-bound stopAndSend path. With attachments (visible or
    // hidden persisted) / a pending schedule / scratchlist mode handleSend
    // falls back to dictation.toggle() (stop + transcribe), so a visible
    // "Send" control would be misleading.
    const dictationCanDirectSend = dictationActive
        && dictationDirectSendEligible({
            active,
            resolveSessionIdAvailable: props.resolveSessionIdForVoice !== undefined,
            blocksScheduling,
            pendingSchedule,
            scratchlistMode: props.scratchlistMode ?? false,
        })
    const canSend = (hasText || hasAnyAttachments) && attachmentsReady && !controlsDisabled

    useEffect(() => {
        if (!sessionId) return
        const canHydrateAttachments = props.canRestoreAttachments ?? active
        if (canHydrateAttachments) return
        // A remount starts with an empty visible list by design; do not treat
        // previously persisted failed-resume picks as operator removals.
        resetInactiveComposerAttachmentVisibility(sessionId)
    }, [active, props.canRestoreAttachments, sessionId])

    useEffect(() => {
        if (draftHydration.sessionId !== sessionId || !draftHydration.complete || !sessionId) return
        // Inactive sessions do not restore stored attachments into the adapter.
        // Keep IndexedDB intact when nothing new is visible; when the user did
        // pick files (even if resume failed), merge them into storage so reopen
        // does not drop them.
        const canHydrateAttachments = props.canRestoreAttachments ?? active
        if (canHydrateAttachments) {
            setComposerDraftSnapshot(sessionId, composerText, attachmentDraftsRef.current)
            props.onUploadDraftSnapshot?.(composerText, attachmentDraftsRef.current)
            return
        }
        // Text is cheap (sessionStorage); do not queue a blob merge per keystroke.
        updateComposerDraftTextSnapshot(sessionId, composerText)
    }, [active, attachmentRevision, composerText, draftHydration.complete, draftHydration.sessionId, props.canRestoreAttachments, props.onUploadDraftSnapshot, sessionId])

    useEffect(() => {
        if (draftHydration.sessionId !== sessionId || !draftHydration.complete || !sessionId) return
        const canHydrateAttachments = props.canRestoreAttachments ?? active
        if (canHydrateAttachments) return
        void persistInactiveComposerAttachments(
            sessionId,
            latestComposerTextRef.current,
            attachmentDraftsRef.current,
        ).catch((error) => {
            console.warn('[composer-draft] inactive persistence failed', error)
        })
    }, [active, attachmentRevision, draftHydration.complete, draftHydration.sessionId, props.canRestoreAttachments, sessionId])

    // A user-added attachment must make a successful-send cleanup unsafe even
    // when the text remains unchanged. Keep this effect before the settlement
    // decision so the generation is current for the same render commit.
    useEffect(() => {
        for (const attachment of attachments) {
            if (observedAttachmentIdsRef.current.has(attachment.id)) continue
            observedAttachmentIdsRef.current.add(attachment.id)
            if (restoredDraftAttachmentIdsRef.current.delete(attachment.id)) continue
            userAttachmentGenerationRef.current += 1
            if (sessionId) recordComposerDraftChange(sessionId)
        }
    }, [attachments, sessionId])

    // assistant-ui clears `composer.text` synchronously the moment a send is
    // invoked AND `SessionChat.handleSend` clears `pendingSchedule` after the
    // mutation is accepted. A failure must put the text and absolute schedule
    // back as one atomic recovery unit, but only while the composer still
    // reflects that send's cleared state. A blank composer alone is not enough:
    // a user might type then delete a replacement draft before onError arrives.
    const restoredErrorIdRef = useRef<number | null>(null)
    const restoredErrorSnapshotRef = useRef<{ id: number; text: string; observed: boolean } | null>(null)
    useEffect(() => {
        if (!sendError || restoredErrorIdRef.current === sendError.id) {
            return
        }
        if (sendError.restoreSuppressed) {
            // Route retains the error UI for the retry attempt, but this id
            // must never repopulate a composer after a keyed remount.
            restoredErrorIdRef.current = sendError.id
            return
        }

        const guard = sendRestoreGuardRef.current
        // A resolved inactive session navigates to a keyed, fresh composer
        // before the target mutation can fail. That new instance has no local
        // send snapshot, but its zero mount-time generations still prove no
        // user interaction has happened there. Treat that as an implicit guard;
        // any edit, schedule interaction, or newly observed attachment makes
        // the error terminally unsafe just like the explicit snapshot path.
        if (!guard) {
            // The implicit guard is only for a keyed remount. Wait until the
            // session-keyed draft hydration has conclusively run: its RAF may
            // still restore a persisted replacement after this effect.
            if (draftHydration.sessionId !== sessionId || !draftHydration.complete) return
            if (draftHydration.restoredAny) {
                restoredErrorIdRef.current = sendError.id
                onClearSendError?.()
                return
            }
        }
        const interactionChanged = guard
            ? userEditGenerationRef.current !== guard.userEditGeneration
                || userScheduleGenerationRef.current !== guard.userScheduleGeneration
                || userAttachmentGenerationRef.current !== guard.userAttachmentGeneration
            : userEditGenerationRef.current !== 0
                || userScheduleGenerationRef.current !== 0
                || userAttachmentGenerationRef.current !== 0
        const textOrAttachmentChanged = composerText.length !== 0 || attachments.length !== 0

        if (interactionChanged || textOrAttachmentChanged) {
            // This error id is now conclusively unsafe. Do not retry if the
            // user later deletes their replacement text or attachment. Clear
            // route-level state as well: a remount otherwise loses this local
            // consumed marker and can replay the stale error over the draft.
            restoredErrorIdRef.current = sendError.id
            onClearSendError?.()
            return
        }

        if (sendError.mutationStarted && pendingSchedule !== null) {
            // SessionChat clears an accepted send's schedule asynchronously.
            // The mutation's onError can arrive before that parent render, so
            // wait for its null cleared state before restoring text + schedule
            // as one unit. User-selected schedules were rejected above by the
            // schedule generation check.
            return
        }

        restoredErrorIdRef.current = sendError.id
        restoredErrorSnapshotRef.current = { id: sendError.id, text: sendError.text, observed: false }
        // Abort recovery can restore the same text as a still-pending
        // successful send. Record it as newer draft state before the delayed
        // settlement arrives so both live and durable cleanup preserve it.
        if (sessionId && sendError.text !== composerText) recordComposerProgrammaticEdit(sessionId)
        api.composer().setText(sendError.text)
        // `scheduledAt` is already absolute (presets resolve at send time), so
        // restore it through the normal controlled schedule path in the same
        // effect as text. For a pre-mutation rejection this updates the still
        // present source schedule to its send-time absolute instant.
        if (sendError.scheduledAt !== null && onScheduleProp) {
            onScheduleProp({ type: 'absolute', ms: sendError.scheduledAt })
        }
    }, [sendError, api, attachments, composerText, draftHydration, onClearSendError, onScheduleProp, pendingSchedule, sessionId])

    const releaseSentChips = useCallback((ids: readonly string[]) => {
        const sentLiveAttachmentIds = ids.filter(id => !clearedSentAttachmentIdsRef.current.has(id))
        if (sentLiveAttachmentIds.length > 0) {
            for (const id of sentLiveAttachmentIds) {
                clearedSentAttachmentIdsRef.current.add(id)
            }
            attachmentDraftsRef.current = attachmentDraftsRef.current.filter(
                (attachment) => !clearedSentAttachmentIdsRef.current.has(attachment.id),
            )
            props.onReleaseSentAttachments?.(sentLiveAttachmentIds)
            const composer = api.composer()
            // A new attachment may still be preparing its preview. Clearing the
            // whole composer would cancel it before its chip is visible.
            if (typeof composer.attachment === 'function') {
                for (const id of sentLiveAttachmentIds) {
                    void composer.attachment({ id }).remove()
                }
            }
        }
    }, [api, props.onReleaseSentAttachments])
    const activeSettlements = useSyncExternalStore(
        subscribeComposerSendState, () => getComposerSendSettlements(sessionId), () => null,
    )
    useEffect(() => {
        if (!sessionId || !activeSettlements || !attachments.length) return
        const sent = new Set<string>()
        for (const [attemptId, settlement] of activeSettlements) {
            if (settlement.status !== 'success' || settlement.source !== 'send') continue
            const acceptance = getPendingComposerSend(sessionId, attemptId)
            if (!acceptance) continue
            for (const id of settlement.attachmentIds ?? acceptance.attachmentIds ?? []) sent.add(id)
        }
        // Clean chips from every settled attempt, even if text reconciliation
        // for the first attempt is still waiting for hydration to finish.
        releaseSentChips(attachments.filter(item => sent.has(item.id)).map(item => item.id))
    }, [activeSettlements, attachments, props.sendAcceptance, releaseSentChips, sessionId])

    // A keyed session remount can hydrate the text that assistant-ui cleared
    // before the POST settled. Once that exact send succeeds, clear only an
    // untouched matching draft; a new user edit must win over settlement.
    useEffect(() => {
        const settlement = props.sendSettlement ?? getComposerSendSettlement(sessionId ?? null)
        if (
            !settlement
            || settlement.status !== 'success'
            || settlement.sessionId !== sessionId
            || !sessionId
        ) return
        const settlementKey = `${settlement.sessionId}:${settlement.attemptId}`
        if (handledSuccessfulSendRef.current === settlementKey) return
        const consumeSettlement = () => {
            handledSuccessfulSendRef.current = settlementKey
            props.onConsumeSendSettlement?.(settlement.attemptId)
            consumePendingComposerSend(sessionId, settlement.attemptId)
        }

        const acceptance = getPendingComposerSend(sessionId, settlement.attemptId)
            ?? (props.sendAcceptance?.attemptId === settlement.attemptId ? props.sendAcceptance : null)
        // Retry settlements reuse the failed message's local id and do not
        // represent a composer-accepted send. Consume them without touching a
        // matching draft that belongs to the operator.
        if (
            settlement.source !== 'send'
            || (
                acceptance?.sessionId !== undefined
                && acceptance.sessionId !== sessionId
            )
            || acceptance?.attemptId !== settlement.attemptId
        ) {
            consumeSettlement()
            return
        }
        if (draftHydration.sessionId !== sessionId) return
        // The text can already be visible while the attachment read is still
        // pending. Wait on an empty composer so text restoration gets a chance
        // to run, but clear a visible, unchanged submitted draft immediately.
        if (!draftHydration.complete && composerText === '' && attachments.length === 0) return

        const submittedText = settlement.originalText
            ?? acceptance?.originalText
            ?? settlement.text

        const acceptedSend = acceptedSendEditGenerationRef.current
        const acceptedThisAttempt = acceptedSend?.attemptId === settlement.attemptId
        const shouldPreserveText = (attempt: typeof acceptance, text: string): boolean => {
            const matchedSend = attempt.attemptId === acceptedSend?.attemptId ? acceptedSend : null
            return (
                attempt.draftRevision !== undefined && getComposerDraftRevision(sessionId) > attempt.draftRevision
            ) || userEditGenerationRef.current > (matchedSend?.generation ?? pendingSendEditGenerationRef.current ?? 0)
                || userAttachmentGenerationRef.current > (matchedSend?.attachmentGeneration ?? pendingSendAttachmentGenerationRef.current ?? 0)
                || userScheduleGenerationRef.current > (matchedSend?.scheduleGeneration ?? pendingSendScheduleGenerationRef.current ?? 0)
                || Math.max(props.programmaticEditRevision ?? 0, getComposerProgrammaticEditRevision(sessionId))
                    > (attempt.programmaticEditRevision ?? 0)
                || (composerText !== '' && composerText !== text)
        }
        const preserveText = shouldPreserveText(acceptance, submittedText)
        if (composerText) {
            // Inspect every accepted success for visible text while the oldest
            // settlement remains retained to clean its still-hydrating files.
            const matchesLaterSend = () => {
                for (const pending of activeSettlements?.values() ?? []) {
                    if (pending.attemptId === settlement.attemptId || pending.status !== 'success' || pending.source !== 'send') continue
                    const attempt = getPendingComposerSend(sessionId, pending.attemptId)
                    if (!attempt) continue
                    const text = pending.originalText ?? attempt.originalText ?? pending.text
                    if (text === composerText && !shouldPreserveText(attempt, text)) return true
                }
                return false
            }
            if (!preserveText || matchesLaterSend()) {
                recordSuccessfulComposerClear(sessionId, composerText)
                api.composer().setText('')
            }
        }
        const submittedAttachmentIds = settlement.attachmentIds
            ?? acceptance?.attachmentIds
            ?? (acceptedThisAttempt ? acceptedSend.attachmentIds : pendingSendAttachmentIdsRef.current ?? undefined)
        if (preserveText && !submittedAttachmentIds?.length) {
            consumeSettlement()
            return
        }
        // Without explicit IDs, don't guess from a partially hydrated list.
        if (!draftHydration.complete && submittedAttachmentIds === undefined) return
        const submittedAttachmentIdSet = submittedAttachmentIds
            ? new Set(submittedAttachmentIds)
            : null
        const sentLiveAttachmentIds = submittedAttachmentIdSet
            ? attachments
                .filter((attachment) => submittedAttachmentIdSet.has(attachment.id))
                .map((attachment) => attachment.id)
            : attachments.map((attachment) => attachment.id)
        releaseSentChips(sentLiveAttachmentIds)
        // Revisit the settlement when another attachment arrives or the read
        // completes. Already-visible submitted chips are not safe to resend.
        if (!draftHydration.complete) return
        if (preserveText && submittedAttachmentIds !== undefined) {
            clearDraftsAfterSend(settlement.sessionId, null, submittedText, submittedAttachmentIds, true)
        } else if (submittedAttachmentIds !== undefined) {
            clearDraftsAfterSend(
                settlement.sessionId,
                null,
                submittedText,
                submittedAttachmentIds,
            )
        } else {
            clearDraftsAfterSend(
                settlement.sessionId,
                null,
                submittedText,
            )
        }
        consumeSettlement()
    }, [activeSettlements, api, attachments, composerText, draftHydration.complete, draftHydration.sessionId, props.onConsumeSendSettlement, releaseSentChips, props.programmaticEditRevision, props.sendAcceptance, props.sendSettlement, sessionId])

    // Failed sends use the separate sendError recovery path, so their terminal
    // settlement can be consumed immediately and must not remain in the
    // module-level store after a later send succeeds.
    useEffect(() => {
        const settlement = props.sendSettlement
        if (
            !settlement
            || settlement.status !== 'error'
            || settlement.sessionId !== sessionId
            || !sessionId
        ) return
        props.onConsumeSendSettlement?.(settlement.attemptId)
        consumePendingComposerSend(sessionId, settlement.attemptId)
    }, [props.onConsumeSendSettlement, props.sendSettlement, sessionId])

    // A successful automatic restore keeps its inline error visible so the
    // operator understands why the draft returned. If another path replaces
    // the restored text or inserts an attachment without firing a textarea or
    // rich-input event (scratchlist/queued/draft programmatic writes), consume
    // the route-level error before a keyed remount can replay it over that new
    // state. The exact restored text is intentionally exempt from this check.
    useEffect(() => {
        const restored = restoredErrorSnapshotRef.current
        if (!sendError || !restored || restored.id !== sendError.id) return
        if (!restored.observed) {
            if (composerText === restored.text && attachments.length === 0) {
                restored.observed = true
            }
            return
        }
        if (composerText === restored.text && attachments.length === 0) return
        onClearSendError?.()
    }, [sendError, attachments, composerText, onClearSendError])

    useEffect(() => {
        if (richMentionsEnabled) {
            // Rich input owns mirror text + selection via onMirrorChange.
            return
        }
        setInputState((prev) => {
            if (prev.text === composerText) return prev
            // When syncing from composerText, update selection to end of text
            // This ensures activeWord detection works correctly
            const newPos = composerText.length
            return { text: composerText, selection: { start: newPos, end: newPos } }
        })
    }, [composerText, richMentionsEnabled])

    // Track one-time "continue" hint after switching from local to remote.
    useEffect(() => {
        if (prevControlledByUser.current === true && controlledByUser === false) {
            setShowContinueHint(true)
        }
        if (controlledByUser) {
            setShowContinueHint(false)
        }
        prevControlledByUser.current = controlledByUser
    }, [controlledByUser])

    const { haptic: platformHaptic, isTouch } = usePlatform()
    const { isStandalone, isIOS } = usePWAInstall()
    const isIOSPWA = isIOS && isStandalone
    const bottomPaddingClass = isIOSPWA ? 'pb-0' : 'pb-3'
    const activeWord = useActiveWord(inputState.text, inputState.selection, autocompletePrefixes)
    const [suggestions, selectedIndex, moveUp, moveDown, clearSuggestions] = useActiveSuggestions(
        activeWord,
        autocompleteSuggestions,
        { clampSelection: true, wrapAround: true }
    )

    const haptic = useCallback((type: 'light' | 'success' | 'error' = 'light') => {
        if (type === 'light') {
            platformHaptic.impact('light')
        } else if (type === 'success') {
            platformHaptic.notification('success')
        } else {
            platformHaptic.notification('error')
        }
    }, [platformHaptic])

    const handleExpandedToggle = useCallback(() => {
        const currentInput = textareaRef.current
        const selection = currentInput ? {
            start: currentInput.selectionStart,
            end: currentInput.selectionEnd,
            direction: currentInput.selectionDirection,
        } : null

        setIsExpanded((expanded) => !expanded)
        haptic('light')
        setTimeout(() => {
            if (richMentionsEnabled) {
                richInputRef.current?.focus()
                return
            }
            const input = textareaRef.current
            if (!input) return
            try {
                input.focus({ preventScroll: true })
            } catch {
                input.focus()
            }
            if (selection) {
                const maxOffset = input.value.length
                input.setSelectionRange(
                    Math.min(selection.start, maxOffset),
                    Math.min(selection.end, maxOffset),
                    selection.direction,
                )
            }
        }, 0)
    }, [haptic, richMentionsEnabled])

    // Keep focus within the user's click gesture so mobile keyboards can open.
    useImperativeHandle(props.focusInputRef, () => () => {
        if (richMentionsEnabled) richInputRef.current?.focus()
        else textareaRef.current?.focus()
    }, [richMentionsEnabled])

    const handleSuggestionSelect = useCallback((index: number) => {
        const suggestion = suggestions[index]
        if (!suggestion) return
        if (suggestion.action) {
            suggestion.action.onSelect()
            haptic('light')
            return
        }
        if (suggestion.text.startsWith('$')) {
            markSkillUsed(suggestion.text.slice(1))
        }

        // Suggestions edit composer content programmatically, so neither the
        // textarea onChange nor RichComposerInput.onEdit sees this path.
        handleUserEdit()

        if (richMentionsEnabled && richInputRef.current) {
            // insert*/apply* emit mirror state via onMirrorChange (keep inputState in mirror space).
            if (suggestion.sessionMention) {
                richInputRef.current.insertSessionMention(
                    suggestion.sessionMention,
                    autocompletePrefixes
                )
            } else {
                richInputRef.current.applyPlainSuggestion(
                    suggestion.text,
                    autocompletePrefixes
                )
            }
            setTimeout(() => {
                richInputRef.current?.focus()
            }, 0)
            haptic('light')
            return
        }

        if (!textareaRef.current) return

        const result = applySuggestion(
            inputState.text,
            inputState.selection,
            suggestion.text,
            autocompletePrefixes,
            true
        )

        api.composer().setText(result.text)
        setInputState({
            text: result.text,
            selection: { start: result.cursorPosition, end: result.cursorPosition }
        })

        setTimeout(() => {
            const el = textareaRef.current
            if (!el) return
            el.setSelectionRange(result.cursorPosition, result.cursorPosition)
            try {
                el.focus({ preventScroll: true })
            } catch {
                el.focus()
            }
        }, 0)

        haptic('light')
    }, [api, suggestions, inputState, autocompletePrefixes, haptic, richMentionsEnabled, handleUserEdit])

    const abortDisabled = controlsDisabled || isAborting || !threadIsRunning
    const switchDisabled = controlsDisabled || isSwitching || !controlledByUser
    const showSwitchButton = Boolean(controlledByUser && onSwitchToRemote)
    const showTerminalButton = Boolean(onTerminal || terminalUnsupported)
    const terminalDisabled = controlsDisabled || terminalUnsupported
    const terminalLabel = terminalUnsupported ? t('terminal.unsupportedWindows') : t('composer.terminal')

    useEffect(() => {
        if (!isSwitching) return
        if (controlledByUser) return
        setIsSwitching(false)
    }, [isSwitching, controlledByUser])

    const handleAbort = useCallback(() => {
        if (abortDisabled) return
        haptic('error')
        api.thread().cancelRun()
    }, [abortDisabled, api, haptic])

    const handleSwitch = useCallback(async () => {
        if (switchDisabled || !onSwitchToRemote) return
        haptic('light')
        setIsSwitching(true)
        try {
            await onSwitchToRemote()
        } catch {
            setIsSwitching(false)
        }
    }, [switchDisabled, onSwitchToRemote, haptic])

    const permissionModeOptions = useMemo(
        () => getPermissionModeOptionsForFlavor(agentFlavor),
        [agentFlavor]
    )
    const collaborationModeOptions = useMemo(
        () => agentFlavor === 'codex' ? getCodexCollaborationModeOptions() : [],
        [agentFlavor]
    )
    const copilotAgentModeOptions = useMemo(
        () => agentFlavor === 'copilot' ? getCopilotAgentModeOptions() : [],
        [agentFlavor]
    )
    const modelOptions = useMemo(
        () => getModelOptionsForFlavor(agentFlavor, model, availableModelOptions),
        [agentFlavor, model, availableModelOptions]
    )

    // Cursor dual picker: after choosing a multi-variant base, drill into variant
    // rows in-place (picker stays open). Variant pick dismisses; back returns to
    // the full base list.
    const [cursorDrillDownBase, setCursorDrillDownBase] = useState<string | null>(null)
    const [cursorDrillDownDefaultVariant, setCursorDrillDownDefaultVariant] = useState<string | null>(null)
    useEffect(() => {
        if (!selectedModelBase || selectedModelBase === 'auto') {
            setCursorDrillDownBase(null)
            setCursorDrillDownDefaultVariant(null)
        }
    }, [selectedModelBase])

    const cursorDrillDownVariantOptions = useMemo(() => {
        if (!cursorDrillDownBase || !resolveModelVariantsForBase) {
            return null
        }
        const options = resolveModelVariantsForBase(cursorDrillDownBase)
        return options.length > 1 ? options : null
    }, [cursorDrillDownBase, resolveModelVariantsForBase])

    const cursorVariantDrillDownActive = agentFlavor === 'cursor' && cursorDrillDownVariantOptions !== null

    const visibleModelEffortOptions = cursorDrillDownVariantOptions ?? modelEffortOptions
    const codexReasoningEffortOptions = useMemo(
        () => usesModelReasoningEffort(agentFlavor)
            ? getCodexComposerReasoningEffortOptions(
                modelReasoningEffort,
                agentFlavor,
                availableModelReasoningEffortOptions
            )
            : [],
        [agentFlavor, modelReasoningEffort, availableModelReasoningEffortOptions]
    )
    // Pi: group models by provider for hierarchical display
    const piModelGroups = useMemo(
        () => piModels && piModels.length > 0 ? groupModelsByProvider(piModels) : null,
        [piModels]
    )
    // Pi: find the currently selected model's thinkingLevelMap for effort filtering.
    // Prefer provider-qualified match (metadata.piSelectedModel) when available —
    // two providers may share a modelId, and a modelId-only match would pick the
    // wrong one, sending the wrong provider on the next model/effort change.
    const selectedPiModel = useMemo(
        () => piSelectedModel
            ? piModels?.find((m) => m.provider === piSelectedModel.provider && m.modelId === piSelectedModel.modelId)
            : piModels?.find((m) => m.modelId === model),
        [piModels, piSelectedModel, model]
    )

    // Pi: reset effort to highest supported level when model changes and current level is unsupported
    useEffect(() => {
        if (!effort || !selectedPiModel || !onEffortChange) return
        // Non-reasoning model: clear stale effort so the hub does not forward
        // a set_thinking_level the user can no longer see or change.
        if (selectedPiModel.reasoning === false) {
            onEffortChange(null)
            return
        }
        if (!isThinkingLevelSupported(effort, selectedPiModel.thinkingLevelMap)) {
            onEffortChange(getHighestThinkingLevel(selectedPiModel.thinkingLevelMap))
        }
    }, [selectedPiModel, effort, onEffortChange])
    const claudeEffortOptions = useMemo(
        () => agentFlavor === 'pi'
            ? getPiThinkingLevelOptions(effort, selectedPiModel?.thinkingLevelMap)
            : (agentFlavor === 'grok' || agentFlavor === 'agy' || agentFlavor === 'kimi' || agentFlavor === 'copilot') && availableEffortOptions && availableEffortOptions.length > 0
                ? [
                    { value: null, label: 'Default' },
                    ...availableEffortOptions.map((option) => ({
                        value: option.value,
                        label: option.name ?? option.value
                    }))
                ]
            : getClaudeComposerEffortOptions(effort, availableEffortOptions?.map((option) => option.value)),
        [agentFlavor, effort, selectedPiModel, availableEffortOptions]
    )
    const permissionModes = useMemo(
        () => permissionModeOptions.map((option) => option.mode),
        [permissionModeOptions]
    )

    const handleUserSchedule = useCallback((nextPendingSchedule: PendingSchedule) => {
        userScheduleGenerationRef.current += 1
        if (sessionId) recordComposerDraftChange(sessionId)
        if (sendError) onClearSendError?.()
        setPendingSchedule(nextPendingSchedule)
    }, [onClearSendError, sendError, sessionId, setPendingSchedule])

    const handleUserClearSchedule = useCallback(() => {
        userScheduleGenerationRef.current += 1
        if (sessionId) recordComposerDraftChange(sessionId)
        if (sendError) onClearSendError?.()
        if (isControlled) {
            onClearScheduleProp?.()
        } else {
            setPendingScheduleLocal(null)
        }
    }, [isControlled, onClearScheduleProp, onClearSendError, sendError, sessionId])
    // Preserve the original controlled-mode contract: without a parent clear
    // handler the schedule button opens the picker instead of claiming it can
    // clear a value it does not own.
    const onUserClearSchedule = isControlled && !onClearScheduleProp
        ? undefined
        : handleUserClearSchedule

    const resetPendingSendIntent = useCallback(() => {
        if (pendingSendIntentRef) pendingSendIntentRef.current = 'default'
    }, [pendingSendIntentRef])

    const handleSend = useCallback(async (intent: ComposerSendIntent = 'default') => {
        if (dictationActive && (dictation.status === 'connected' || dictation.status === 'connecting')) {
            const canDirectSend = dictation.status === 'connected'
                && dictationDirectSendEligible({
                    active,
                    resolveSessionIdAvailable: props.resolveSessionIdForVoice !== undefined,
                    blocksScheduling,
                    pendingSchedule,
                    scratchlistMode: props.scratchlistMode ?? false,
                })
                && intent === 'default'
            if (canDirectSend) {
                richInputRef.current?.flushSerializedText()
                const targetSessionId = props.sessionId ?? ''
                const initialText = api.composer().getState().text
                const deliveryMode = resolveMessageDeliveryMode({
                    agentFlavor: props.agentFlavor,
                    isSessionThinking: props.thinking ?? false,
                    intent: 'default'
                })
                api.composer().setText('')
                if (targetSessionId && dictation.stopAndSend) {
                    await dictation.stopAndSend(targetSessionId, initialText, deliveryMode, {
                        // Inactive sessions cannot accept a message POST until they
                        // are resumed (hub returns 409 `session_inactive`), so the
                        // voice send runs the same resume step as the text pipeline.
                        resolveSessionId: props.resolveSessionIdForVoice,
                        onSessionResolved: props.onVoiceSessionResolved,
                    })
                } else {
                    await dictation.toggle()
                }
            } else {
                await dictation.toggle()
            }
            return
        }
        // SessionChat preloads the ref only when restoring a rejected send:
        // queue retries remain queue, while an ordinary fresh send always
        // starts from the explicit/default argument. Capture it before the
        // mandatory early-path reset below, then consume it at send time.
        const restoredIntent = intent === 'default'
            ? (pendingSendIntentRef?.current ?? 'default')
            : intent
        // The runtime consumes this ref from assistant-ui's onNew callback.
        // Clear any prior one-shot value before paths that do not call send(),
        // so a rejected park/schedule path can never leak a stale queue intent
        // into the next normal submission.
        resetPendingSendIntent()

        // Rich chips must be serialized into composer.text before any send or
        // scratchlist park snapshot (RichComposerInput contract).
        if (richMentionsEnabled && richInputRef.current) {
            richInputRef.current.flushSerializedText()
        }

        // Scratchlist parks must not go through assistant-ui's send(): it
        // empties text/chips before onNew, so a rejected add cannot restore
        // retryable composer state (#1226 Major).
        if (
            props.scratchlistMode
            && pendingSchedule == null
            && props.onParkScratchlist
        ) {
            if (!canSend || parkInFlightRef.current) return
            parkInFlightRef.current = true
            setIsParkingScratchlist(true)
            try {
                const snapshot = api.composer().getState()
                const prepared = await props.onParkScratchlist(
                    snapshot.text,
                    orderItemsById(snapshot.attachments, attachmentOrderRef.current),
                )
                if (!prepared) return
                // Validate before irreversible add — otherwise a mid-flight
                // composer edit leaves a parked duplicate while chips remain.
                if (!composerParkSnapshotUnchanged(snapshot, api.composer().getState())) {
                    await prepared.abort()
                    return
                }
                if (!await prepared.commit()) {
                    return
                }
                await prepared.beforeClear()
                api.composer().setText('')
                await api.composer().clearAttachments()
                setIsExpanded(false)
            } finally {
                parkInFlightRef.current = false
                setIsParkingScratchlist(false)
            }
            return
        }
        // A retry intentionally clears composer state synchronously. It is
        // neither a replacement draft nor a dismissal: route onSuccess/onError
        // owns the inline-error transition for this new attempt. Drop the old
        // restore watcher before the clear so it cannot consume that error.
        restoredErrorSnapshotRef.current = null
        if (sendError) onSuppressSendErrorRestore?.(sendError.id)
        sendRestoreGuardRef.current = {
            userEditGeneration: userEditGenerationRef.current,
            userScheduleGeneration: userScheduleGenerationRef.current,
            userAttachmentGeneration: userAttachmentGenerationRef.current,
        }
        // Scheduled sends retain their existing route. The same is true for a
        // scratchlist route above; only an immediate chat submit may carry the
        // explicit queue intent to SessionChat.
        const effectiveIntent = pendingSchedule == null ? restoredIntent : 'default'
        try {
            if (!hasText && !hasAttachments && draftHydration.hasStoredAttachments) {
                await props.onResumeStoredDraft?.()
                return
            }
            // Must be adjacent to send(): useHappyRuntime consumes and resets
            // this ref synchronously from assistant-ui's onNew callback.
            if (pendingSendIntentRef) pendingSendIntentRef.current = effectiveIntent
            pendingSendEditGenerationRef.current = userEditGenerationRef.current
            pendingSendAttachmentGenerationRef.current = userAttachmentGenerationRef.current
            pendingSendScheduleGenerationRef.current = userScheduleGenerationRef.current
            pendingSendAttachmentIdsRef.current = attachments.map((attachment) => attachment.id)
            // The editor is a transient full-screen editing surface. Collapse
            // when the submit action is dispatched, rather than waiting for a
            // queued or slow network request to settle.
            setIsExpanded(false)
            api.composer().send()
        } catch (error) {
            resetPendingSendIntent()
            pendingSendEditGenerationRef.current = null
            pendingSendAttachmentGenerationRef.current = null
            pendingSendScheduleGenerationRef.current = null
            pendingSendAttachmentIdsRef.current = null
            throw error
        }
        // SessionChat owns clearing the schedule — it clears only after awaiting
        // the send hook's accepted result, which covers both pre-mutation guards
        // and async inactive-session resume failure. Clearing here unconditionally
        // would race ahead of that check and drop the user's schedule on every
        // rejected send path.
        //
        // The inline send-error affordance is intentionally NOT cleared here:
        // the route-level state (`onSuccess`/`onError` in router.tsx) replaces
        // or clears it based on the actual mutation result, so the user keeps
        // the error context while the new attempt is in flight.
    }, [
        api,
        attachments,
        canSend,
        blocksScheduling,
        draftHydration.hasStoredAttachments,
        hasAttachments,
        hasText,
        onSuppressSendErrorRestore,
        pendingSchedule,
        props.onParkScratchlist,
        props.onResumeStoredDraft,
        props.scratchlistMode,
        richMentionsEnabled,
        sendError,
        attachmentOrderRef,
        pendingSendIntentRef,
        resetPendingSendIntent,
        dictationActive,
        dictation.status,
        dictation.toggle,
        dictation.stopAndSend,
        props.sessionId,
        props.agentFlavor,
        props.thinking,
        active,
        props.resolveSessionIdForVoice,
        props.onVoiceSessionResolved,
    ])

    const flushAndSend = useCallback((intent: ComposerSendIntent = 'default') => {
        void handleSend(intent)
    }, [handleSend])

    const clearCursorDrillDown = useCallback(() => {
        setCursorDrillDownBase(null)
        setCursorDrillDownDefaultVariant(null)
    }, [])

    const dismissSettings = useCallback(() => {
        clearCursorDrillDown()
        setShowSettings(false)
        setSettingsSection(null)
    }, [clearCursorDrillDown])

    const dismissSettingsWithFocus = useCallback(() => {
        const trigger = settingsSection === 'model' ? modelValueButtonRef.current
            : settingsSection === 'effort' ? effortValueButtonRef.current
            : settingsButtonRef.current
        dismissSettings()
        trigger?.focus({ preventScroll: true })
    }, [dismissSettings, settingsSection])

    const handleKeyDown = useCallback((e: ReactKeyboardEvent<HTMLTextAreaElement | HTMLDivElement>) => {
        const key = e.key

        // Avoid intercepting IME composition keystrokes (Enter, arrows, etc.)
        if (e.nativeEvent.isComposing) {
            return
        }

        if (matchesChatShortcut(e, shortcuts.send) && isChatShortcutEvent(e.nativeEvent)) {
            e.preventDefault()
            if (canSend) {
                flushAndSend()
                setShowContinueHint(false)
            }
            return
        }

        // Shift+Enter inserts a newline (textarea default; rich path inserts <br>).
        if (key === 'Enter' && e.shiftKey) {
            return
        }

        // Enter with suggestions visible: select the suggestion
        if (key === 'Enter' && suggestions.length > 0) {
            e.preventDefault()
            const indexToSelect = selectedIndex >= 0 ? selectedIndex : 0
            handleSuggestionSelect(indexToSelect)
            return
        }

        // Only plain Enter (no modifiers) sends; other modifier combos are ignored
        if (key === 'Enter') {
            if (composerEnterBehavior === 'newline') {
                if ((e.ctrlKey || e.metaKey) && !e.altKey && canSend) {
                    e.preventDefault()
                    flushAndSend()
                    setShowContinueHint(false)
                }
                return
            }
            e.preventDefault()
            if (!e.ctrlKey && !e.altKey && !e.metaKey && canSend) {
                flushAndSend()
                setShowContinueHint(false)
            }
            return
        }

        if (suggestions.length > 0) {
            const plainArrow = !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey
            if (plainArrow && key === 'ArrowUp') {
                e.preventDefault()
                moveUp()
                return
            }
            if (plainArrow && key === 'ArrowDown') {
                e.preventDefault()
                moveDown()
                return
            }
            if ((key === 'Tab') && !e.shiftKey) {
                e.preventDefault()
                const indexToSelect = selectedIndex >= 0 ? selectedIndex : 0
                handleSuggestionSelect(indexToSelect)
                return
            }
        }

        if (key === 'Escape') {
            // FUE callout also listens on window; dismiss it first so Escape
            // does not also abort a running thread or collapse the editor.
            if (richComposerFueStatus === 'engaging') {
                e.preventDefault()
                e.stopPropagation()
                dismissRichComposerFue()
                return
            }
            const action = getComposerEscapeAction({
                showSettings,
                hasSuggestions: suggestions.length > 0,
                threadIsRunning,
                isExpanded,
            })
            if (action) {
                e.preventDefault()
                if (action === 'dismissSettings') {
                    e.stopPropagation()
                    dismissSettingsWithFocus()
                } else if (action === 'clearSuggestions') clearSuggestions()
                else if (action === 'abort') handleAbort()
                else handleExpandedToggle()
                return
            }
        }

        if (matchesChatShortcut(e, shortcuts.permission) && isChatShortcutEvent(e.nativeEvent)
            && onPermissionModeChange && permissionModes.length > 0) {
            e.preventDefault()
            const currentIndex = permissionModes.indexOf(permissionMode)
            const nextIndex = (currentIndex + 1) % permissionModes.length
            const nextMode = permissionModes[nextIndex] ?? 'default'
            onPermissionModeChange(nextMode)
            haptic('light')
        }
    }, [
        suggestions,
        selectedIndex,
        moveUp,
        moveDown,
        clearSuggestions,
        handleSuggestionSelect,
        threadIsRunning,
        handleAbort,
        onPermissionModeChange,
        permissionMode,
        permissionModes,
        canSend,
        handleSend,
        haptic,
        composerEnterBehavior,
        shortcuts,
        richMentionsEnabled,
        richComposerFueStatus,
        dismissRichComposerFue,
        showSettings,
        dismissSettingsWithFocus,
        flushAndSend,
        isExpanded,
        handleExpandedToggle,
    ])

    const handleChange = useCallback((e: ReactChangeEvent<HTMLTextAreaElement>) => {
        const selection = {
            start: e.target.selectionStart,
            end: e.target.selectionEnd
        }
        setInputState({ text: e.target.value, selection })
        handleUserEdit()
    }, [handleUserEdit])

    const handleSelect = useCallback((e: ReactSyntheticEvent<HTMLTextAreaElement>) => {
        const target = e.target as HTMLTextAreaElement
        setInputState(prev => ({
            ...prev,
            selection: { start: target.selectionStart, end: target.selectionEnd }
        }))
    }, [])

    const handlePaste = useCallback(async (e: ReactClipboardEvent<HTMLTextAreaElement | HTMLDivElement>) => {
        const files = Array.from(e.clipboardData?.files || [])

        if (files.length === 0) return

        // The backend rejects scheduledAt + attachments (per-CLI upload dir is
        // torn down before a mature emit could read the files). The button-based
        // attachment flow is disabled by ComposerButtons.hasAttachments, but the
        // paste path bypasses that — guard here so a pasted file while a
        // schedule is active cannot produce a submission the hub will reject.
        if (pendingSchedule != null) {
            e.preventDefault()
            return
        }

        e.preventDefault()

        try {
            for (const file of files) {
                await api.composer().addAttachment(file)
            }
        } catch (error) {
            console.error('Error adding pasted file:', error)
        }
    }, [api, pendingSchedule])

    // Opens (or closes) the settings sheet. `section` anchors the sheet to a
    // single section ('model' / 'effort'); the gear passes nothing = full sheet.
    // Re-clicking with a different anchor while open switches the anchor
    // instead of closing, so model->effort moves between sections directly.
    const handleSettingsToggle = useCallback((section: 'model' | 'effort' | null = null) => {
        haptic('light')
        if (showSettings && section !== settingsSection) {
            // Open with a different anchor: switch sections, keep the sheet up.
            setSettingsSection(section)
            return
        }
        if (showSettings) {
            setCursorDrillDownBase(null)
            setCursorDrillDownDefaultVariant(null)
            setShowSettings(false)
            setSettingsSection(null)
            return
        }
        setSettingsSection(section)
        setShowSettings(true)
    }, [haptic, showSettings, settingsSection])

    const handleModelChange = useCallback((nextModel: { provider: string; modelId: string } | string | null) => {
        if (!onModelChange || configurationControlsDisabled) return
        onModelChange(nextModel)
        dismissSettings()
        haptic('light')
    }, [onModelChange, configurationControlsDisabled, haptic, dismissSettings])

    const handleCursorModelRowClick = useCallback((nextModel: string | null) => {
        if (!onModelChange || controlsDisabled) return

        const variants = nextModel && nextModel !== 'auto' && resolveModelVariantsForBase
            ? resolveModelVariantsForBase(nextModel)
            : []

        const isMultiVariantBasePick = selectedModelBase !== undefined
            && nextModel !== null
            && nextModel !== 'auto'
            && !nextModel.includes('[')
            && variants.length > 1

        if (isMultiVariantBasePick) {
            setCursorDrillDownBase(nextModel)
            setCursorDrillDownDefaultVariant(variants[0]?.value ?? null)
            onModelChange(nextModel)
            haptic('light')
            return
        }

        onModelChange(nextModel)
        dismissSettings()
        haptic('light')
    }, [
        onModelChange,
        controlsDisabled,
        resolveModelVariantsForBase,
        selectedModelBase,
        haptic,
        dismissSettings
    ])

    const handleModelEffortChange = useCallback((nextWireId: string | null) => {
        const handler = onModelEffortChange ?? onModelChange
        if (!handler || controlsDisabled) return
        handler(nextWireId)
        dismissSettings()
        haptic('light')
    }, [onModelEffortChange, onModelChange, controlsDisabled, haptic, dismissSettings])

    useEffect(() => {
        if (!showSettings) return

        const handlePointerDown = (event: PointerEvent) => {
            const target = event.target
            if (!(target instanceof Node)) return
            if (settingsOverlayRef.current?.contains(target)) return
            if (settingsButtonRef.current?.contains(target)) return
            if (modelValueButtonRef.current?.contains(target)) return
            if (effortValueButtonRef.current?.contains(target)) return
            dismissSettings()
        }

        const handleEscape = (event: KeyboardEvent) => {
            // Child inputs and dialogs handle Escape first. The first-use
            // callout also keeps priority over settings and running turns.
            if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || richComposerFueStatus === 'engaging') return
            if (document.querySelector('[role="dialog"]')) return
            event.preventDefault()
            dismissSettingsWithFocus()
        }
        document.addEventListener('pointerdown', handlePointerDown, true)
        window.addEventListener('keydown', handleEscape)
        return () => {
            document.removeEventListener('pointerdown', handlePointerDown, true)
            window.removeEventListener('keydown', handleEscape)
        }
    }, [dismissSettings, dismissSettingsWithFocus, showSettings, richComposerFueStatus])

    const handleSubmit = useCallback((event?: ReactFormEvent<HTMLFormElement>) => {
        event?.preventDefault()
        if (!attachmentsReady) {
            return
        }
        setShowContinueHint(false)
    }, [attachmentsReady])

    const handlePermissionChange = useCallback((mode: PermissionMode) => {
        if (!onPermissionModeChange || controlsDisabled) return
        onPermissionModeChange(mode)
        dismissSettings()
        haptic('light')
    }, [onPermissionModeChange, controlsDisabled, haptic, dismissSettings])

    const handleCollaborationChange = useCallback((mode: CodexCollaborationMode) => {
        if (!onCollaborationModeChange || controlsDisabled) return
        onCollaborationModeChange(mode)
        dismissSettings()
        haptic('light')
    }, [onCollaborationModeChange, controlsDisabled, haptic, dismissSettings])

    const handleCopilotAgentModeChange = useCallback((mode: CopilotAgentMode) => {
        if (!onCopilotAgentModeChange || controlsDisabled) return
        onCopilotAgentModeChange(mode)
        dismissSettings()
        haptic('light')
    }, [onCopilotAgentModeChange, controlsDisabled, haptic, dismissSettings])

    const handleModelReasoningEffortChange = useCallback((nextModelReasoningEffort: string | null) => {
        if (!onModelReasoningEffortChange || controlsDisabled) return
        onModelReasoningEffortChange(nextModelReasoningEffort)
        dismissSettings()
        haptic('light')
    }, [onModelReasoningEffortChange, controlsDisabled, haptic, dismissSettings])

    const handleEffortChange = useCallback((nextEffort: string | null) => {
        if (!onEffortChange || configurationControlsDisabled) return
        onEffortChange(nextEffort)
        dismissSettings()
        haptic('light')
    }, [onEffortChange, configurationControlsDisabled, haptic, dismissSettings])

    const handleServiceTierChange = useCallback((nextServiceTier: string | null) => {
        if (!onServiceTierChange || controlsDisabled) return
        onServiceTierChange(nextServiceTier)
        dismissSettings()
        haptic('light')
    }, [onServiceTierChange, controlsDisabled, haptic, dismissSettings])

    // 'standard' (not null) is the explicit Fast-off choice so it persists
    // distinctly from an untouched/account-default session.
    const fastModeOptions: Array<{ value: string; label: string }> = useMemo(() => [
        { value: 'standard', label: t('misc.fastModeStandard') },
        { value: 'fast', label: t('misc.fastModeFast') }
    ], [t])

    const showCollaborationSettings = Boolean(onCollaborationModeChange && collaborationModeOptions.length > 0)
    const showCopilotAgentModeSettings = Boolean(onCopilotAgentModeChange && copilotAgentModeOptions.length > 0)
    const showPermissionSettings = Boolean(onPermissionModeChange && permissionModeOptions.length > 0)
    const showModelSettings = agentFlavor === 'pi'
        // Pi models only come from the dynamic piModels catalog; never fall
        // back to the generic synthesized modelOptions rows (they would post a
        // bare model id the Pi runner cannot resolve to a provider).
        ? Boolean(onModelChange && piModelGroups)
        : Boolean(onModelChange && supportsModelChange(agentFlavor) && modelOptions.length > 0)
        && !cursorVariantDrillDownActive
    const showModelEffortSettings = cursorVariantDrillDownActive
        ? Boolean((onModelEffortChange ?? onModelChange) && visibleModelEffortOptions && visibleModelEffortOptions.length > 0)
        : Boolean(
            (onModelEffortChange ?? onModelChange)
            && modelEffortOptions
            && modelEffortOptions.length > 1
        )
    const showModelReasoningEffortSettings = Boolean(onModelReasoningEffortChange && codexReasoningEffortOptions.length > 0)
    // For Pi: hide effort while the selected model is unresolved (catalog
    // still loading/failed) or explicitly has reasoning: false — the generic
    // fallback levels would mutate a set_thinking_level the model may reject.
    const piEffortUnavailable = agentFlavor === 'pi'
        && (!selectedPiModel || selectedPiModel.reasoning === false)
    const showEffortSettings = Boolean(onEffortChange && supportsEffort(agentFlavor) && !piEffortUnavailable
        && (agentFlavor !== 'agy' || availableEffortOptions?.length))
    const showFastModeSettings = Boolean(onServiceTierChange)
    const showModelAreaSettings = showModelSettings || showModelEffortSettings || showModelReasoningEffortSettings || showEffortSettings
    const showOtherSettings = showFastModeSettings || showCollaborationSettings || showCopilotAgentModeSettings
    const showSettingsButton = Boolean(
        showCollaborationSettings
        || showCopilotAgentModeSettings
        || showPermissionSettings
        || showModelSettings
        || showModelEffortSettings
        || showModelReasoningEffortSettings
        || showEffortSettings
        || showFastModeSettings
    )
    const showAbortButton = true
    const voiceEnabled = Boolean(effectiveVoiceToggle)
    const routesToScratchlist = (props.scratchlistMode ?? false) && pendingSchedule == null
    const primaryFillHeight = isComposerPrimaryFillHeight({
        canSend,
        voiceEnabled,
        voiceStatus: effectiveVoiceStatus,
        routesToScratchlist,
        expanded: isExpanded,
    })

    const invokeDictateHotkey = useCallback(() => {
        if (!shouldInvokeComposerDictateShortcut({
            controlsDisabled,
            voiceEnabled,
            dictationActive,
            voiceStatus: effectiveVoiceStatus,
            canSend,
            routesToScratchlist,
        })) {
            return
        }
        effectiveVoiceToggle?.()
    }, [
        controlsDisabled,
        voiceEnabled,
        dictationActive,
        effectiveVoiceStatus,
        canSend,
        routesToScratchlist,
        effectiveVoiceToggle,
    ])

    useEffect(() => {
        const ref = props.dictateHotkeyRef
        if (!ref) return
        ref.current = invokeDictateHotkey
        return () => {
            ref.current = null
        }
    }, [props.dictateHotkeyRef, invokeDictateHotkey])

    // Generic model/effort value buttons. The current value label doubles as
    // the button caption; clicking opens the settings sheet. Hidden on narrow
    // viewports where only the settings button remains.
    const isNarrowViewport = useNarrowViewport()
    // Pi turns run for minutes with thread.isDisabled set the whole time, so
    // Pi keeps its model/effort controls live mid-turn (#1442) — the generic
    // disable rule (controlsDisabled) would lock them for the entire turn.
    const modelEffortControlsDisabled = agentFlavor === 'pi' ? configurationControlsDisabled : controlsDisabled

    useEffect(() => {
        const handleGlobalKeyDown = (event: KeyboardEvent) => {
            if (!isChatShortcutEvent(event) || !isGlobalChatShortcutInScope(event)
                || isDictateHotkeyBlockedTarget(event.target)) return

            if (matchesChatShortcut(event, shortcuts.planMode)) {
                if (controlsDisabled) return
                if (showCollaborationSettings) {
                    event.preventDefault()
                    handleCollaborationChange(collaborationMode === 'plan' ? 'default' : 'plan')
                } else if (showCopilotAgentModeSettings) {
                    event.preventDefault()
                    handleCopilotAgentModeChange(copilotAgentMode === 'plan' ? 'interactive' : 'plan')
                } else if (showPermissionSettings && permissionModes.includes('plan')) {
                    const nextMode = permissionMode === 'plan' ? permissionModes.find((mode) => mode !== 'plan') : 'plan'
                    if (!nextMode) return
                    event.preventDefault()
                    handlePermissionChange(nextMode)
                }
                return
            }

            // Pi requires provider-qualified IDs. Its model picker handles that selection.
            if (matchesChatShortcut(event, shortcuts.model) && agentFlavor !== 'pi'
                && onModelChange && supportsModelChange(agentFlavor)) {
                event.preventDefault()
                onModelChange(getNextModelForFlavor(agentFlavor, model, availableModelOptions))
                haptic('light')
                return
            }
            if (modelEffortControlsDisabled) return
            const effortAction = matchesChatShortcut(event, shortcuts.effort) ? 'cycle'
                : matchesChatShortcut(event, shortcuts.effortDecrease) ? 'decrease'
                    : matchesChatShortcut(event, shortcuts.effortIncrease) ? 'increase' : null
            if (!effortAction) return

            const changeEffort = <T extends { value: string | null }>(
                options: readonly T[], current: string | null | undefined, apply: (value: T['value']) => void,
            ) => {
                const next = getNextEffortOption(options, current, effortAction)
                if (!next) return
                event.preventDefault()
                if (next.value !== current) apply(next.value)
            }

            if (showModelReasoningEffortSettings) {
                // Codex cycles through concrete levels, starting at the reported default when unset.
                const options = agentFlavor === 'codex'
                    ? codexReasoningEffortOptions.filter((option) => option.value !== null)
                    : codexReasoningEffortOptions
                const current = effortAction === 'cycle' && agentFlavor !== 'codex'
                    ? modelReasoningEffort
                    : modelReasoningEffort ?? defaultModelReasoningEffort
                changeEffort(options, current, handleModelReasoningEffortChange)
            } else if (showEffortSettings) {
                const current = agentFlavor === 'pi' && !effort
                    ? getHighestThinkingLevel(selectedPiModel?.thinkingLevelMap)
                    : effort
                changeEffort(claudeEffortOptions, current, handleEffortChange)
            } else if (showModelEffortSettings && modelEffortOptions) {
                const current = resolveVisibleModelEffortSelectedValue({ options: modelEffortOptions, selectedModelVariant, model })
                const options = agentFlavor === 'cursor'
                    ? getCursorReasoningOptions(modelEffortOptions, current)
                    : modelEffortOptions
                changeEffort(options, current, handleModelEffortChange)
            }
        }

        window.addEventListener('keydown', handleGlobalKeyDown)
        return () => window.removeEventListener('keydown', handleGlobalKeyDown)
    }, [shortcuts, agentFlavor, onModelChange, model, availableModelOptions, haptic, modelEffortControlsDisabled,
        controlsDisabled, showCollaborationSettings, collaborationMode, handleCollaborationChange,
        showCopilotAgentModeSettings, copilotAgentMode, handleCopilotAgentModeChange,
        showPermissionSettings, permissionModes, permissionMode, handlePermissionChange,
        showModelReasoningEffortSettings, codexReasoningEffortOptions, modelReasoningEffort, defaultModelReasoningEffort, handleModelReasoningEffortChange,
        showEffortSettings, effort, selectedPiModel, claudeEffortOptions, handleEffortChange,
        showModelEffortSettings, modelEffortOptions, selectedModelVariant, handleModelEffortChange])
    const modelValueLabel = useMemo(() => {
        if (isNarrowViewport) return undefined
        if (!onModelChange || !supportsModelChange(agentFlavor)) return undefined
        // Pi models come from the dynamic piModels catalog; show the
        // provider-qualified selection name. No button until the catalog
        // resolves: a bare session model id has no provider and the sheet
        // would have no Model section to open anyway.
        if (agentFlavor === 'pi') {
            if (!selectedPiModel) return undefined
            return selectedPiModel.name ?? selectedPiModel.modelId
        }
        if (modelOptions.length === 0) return undefined
        const rawKey = selectedModelBase !== undefined ? selectedModelBase : model
        const normalizedKey = agentFlavor === 'cursor'
            ? (!rawKey || rawKey === 'auto' || rawKey === 'default' || rawKey === 'default[]' ? 'auto' : rawKey)
            : (!rawKey || rawKey === 'auto' || rawKey === 'default' ? null : rawKey)
        const option = modelOptions.find((candidate) => candidate.value === normalizedKey)
        return option?.label ?? rawKey ?? undefined
    }, [isNarrowViewport, onModelChange, agentFlavor, selectedPiModel, model, modelOptions, selectedModelBase])
    const effortValueLabel = useMemo(() => {
        if (isNarrowViewport) return undefined
        if (showModelReasoningEffortSettings) {
            if (!modelReasoningEffort) return t('composer.effortDefault')
            const option = codexReasoningEffortOptions.find((candidate) => candidate.value === modelReasoningEffort)
            return option?.label ?? modelReasoningEffort
        }
        if (!onEffortChange || !supportsEffort(agentFlavor)) return undefined
        if (agentFlavor === 'agy' && !availableEffortOptions?.length) return undefined
        // Pi: without a resolved catalog entry there is no capability map to
        // derive levels from; hide the button until the selected model is known.
        if (agentFlavor === 'pi') {
            if (!selectedPiModel || selectedPiModel.reasoning === false) return undefined
            const effectiveLevel = effort && isThinkingLevelSupported(effort, selectedPiModel?.thinkingLevelMap)
                ? effort
                : getHighestThinkingLevel(selectedPiModel?.thinkingLevelMap)
            return effectiveLevel
                ? (PI_THINKING_LEVEL_LABELS[effectiveLevel as PiThinkingLevel] ?? effectiveLevel)
                : undefined
        }
        if (!effort) return t('composer.effortDefault')
        const option = claudeEffortOptions.find((candidate) => candidate.value === effort)
        return option?.label ?? effort
    }, [isNarrowViewport, showModelReasoningEffortSettings, modelReasoningEffort, codexReasoningEffortOptions, t, onEffortChange, agentFlavor, selectedPiModel, effort, claudeEffortOptions, availableEffortOptions])

    // Wrapper for DOM onClick consumers: never leak the MouseEvent into the
    // `section` parameter (the gear must always open the full sheet).
    const handleGearToggle = useCallback(() => {
        handleSettingsToggle(null)
    }, [handleSettingsToggle])

    const handleModelValueToggle = useCallback(() => {
        if (modelEffortControlsDisabled) return
        handleSettingsToggle('model')
    }, [modelEffortControlsDisabled, handleSettingsToggle])

    const handleEffortValueToggle = useCallback(() => {
        if (modelEffortControlsDisabled) return
        handleSettingsToggle('effort')
    }, [modelEffortControlsDisabled, handleSettingsToggle])

    const overlayPositionClass = isExpanded
        ? 'absolute z-10 bottom-12 mb-2'
        : 'absolute z-10 bottom-[100%] mb-2'

    const overlays = useMemo(() => {
        // Unified settings sheet for every flavor (Pi included).
        // Anchored open (settingsSection): a model/effort value button expands
        // only its own area; the gear (null) expands the full sheet.
        const sheetModelAreaOn = settingsSection !== 'effort'
        const sheetEffortAreaOn = settingsSection !== 'model'
        const sheetOthersOn = settingsSection === null
        const sheetModelSettings = showModelSettings && sheetModelAreaOn
        const sheetModelEffortSettings = showModelEffortSettings && sheetModelAreaOn
        const sheetModelReasoningEffortSettings = showModelReasoningEffortSettings && sheetEffortAreaOn
        const sheetEffortSettings = showEffortSettings && sheetEffortAreaOn
        const sheetPermissionSettings = showPermissionSettings && sheetOthersOn
        const sheetFastModeSettings = showFastModeSettings && (sheetOthersOn || settingsSection === 'model')
        const sheetCollaborationSettings = showCollaborationSettings && sheetOthersOn
        const sheetCopilotAgentModeSettings = showCopilotAgentModeSettings && sheetOthersOn
        const sheetModelAreaSettings = sheetModelSettings || sheetModelEffortSettings || sheetModelReasoningEffortSettings || sheetEffortSettings
        const sheetOtherSettings = sheetFastModeSettings || sheetCollaborationSettings || sheetCopilotAgentModeSettings
        if (showSettings && (sheetCollaborationSettings || sheetCopilotAgentModeSettings || sheetPermissionSettings || sheetModelSettings || sheetModelEffortSettings || sheetModelReasoningEffortSettings || sheetEffortSettings || sheetFastModeSettings)) {
            return (
                <div ref={settingsOverlayRef} className={`${overlayPositionClass} w-full`}>
                    <FloatingOverlay maxHeight={320}>
                        {sheetModelSettings ? (
                            <div className="py-2">
                                <div className="px-3 pb-1 text-xs font-semibold text-[var(--app-hint)]">
                                    {t('misc.model')}
                                </div>
                                {agentFlavor === 'pi'
                                    ? piModelGroups?.map((group) => (
                                        <div key={group.provider}>
                                            <div className="px-3 pt-2 pb-0.5 text-xs font-medium text-[var(--app-hint)]">
                                                {group.label}
                                            </div>
                                            {group.models.map((piModel) => {
                                                const piRowSelected = piSelectedModel
                                                    ? piSelectedModel.provider === piModel.provider
                                                        && piSelectedModel.modelId === piModel.modelId
                                                    : model === piModel.modelId
                                                return (
                                                <button
                                                    key={`${piModel.provider}:${piModel.modelId}`}
                                                    type="button"
                                                    disabled={modelEffortControlsDisabled}
                                                    className={`flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors ${
                                                        modelEffortControlsDisabled
                                                            ? 'cursor-not-allowed opacity-50'
                                                            : 'cursor-pointer hover:bg-[var(--app-secondary-bg)]'
                                                    }`}
                                                    onClick={() => handleModelChange({ provider: piModel.provider, modelId: piModel.modelId })}
                                                    onMouseDown={(e) => e.preventDefault()}
                                                >
                                                    <div
                                                        className={`flex h-4 w-4 items-center justify-center rounded-full border-2 ${
                                                            piRowSelected
                                                                ? 'border-[var(--app-link)]'
                                                                : 'border-[var(--app-hint)]'
                                                    }`}
                                                    >
                                                        {piRowSelected && (
                                                            <div className="h-2 w-2 rounded-full bg-[var(--app-link)]" />
                                                        )}
                                                    </div>
                                                    <span className={piRowSelected ? 'text-[var(--app-link)]' : ''}>
                                                        {piModel.name ?? piModel.modelId}
                                                    </span>
                                                </button>
                                                )
                                            })}
                                        </div>
                                    ))
                                    : modelOptions.map((option, index) => {
                                        const isSelected = selectedModelBase !== undefined
                                            ? selectedModelBase === option.value
                                            : model === option.value
                                        const startsGroup = option.group !== undefined
                                            && option.group !== modelOptions[index - 1]?.group
                                        return (
                                        <Fragment key={option.value ?? 'auto'}>
                                        {startsGroup ? (
                                            <div className="px-3 pt-2 pb-0.5 text-xs font-medium text-[var(--app-hint)]">
                                                {option.group}
                                            </div>
                                        ) : null}
                                        <button
                                            type="button"
                                            disabled={modelEffortControlsDisabled}
                                            className={`flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors ${
                                                modelEffortControlsDisabled
                                                    ? 'cursor-not-allowed opacity-50'
                                                    : 'cursor-pointer hover:bg-[var(--app-secondary-bg)]'
                                            }`}
                                            onClick={() => {
                                                if (resolveModelVariantsForBase) {
                                                    handleCursorModelRowClick(option.value)
                                                } else {
                                                    handleModelChange(option.value)
                                                }
                                            }}
                                            onMouseDown={(e) => e.preventDefault()}
                                        >
                                            <div
                                                className={`flex h-4 w-4 items-center justify-center rounded-full border-2 ${
                                                    isSelected
                                                        ? 'border-[var(--app-link)]'
                                                        : 'border-[var(--app-hint)]'
                                                }`}
                                            >
                                                {isSelected && (
                                                    <div className="h-2 w-2 rounded-full bg-[var(--app-link)]" />
                                                )}
                                            </div>
                                            <span className={isSelected ? 'text-[var(--app-link)]' : ''}>
                                                {option.label}
                                            </span>
                                        </button>
                                        </Fragment>
                                        )
                                    })}
                            </div>
                        ) : null}

                        {sheetModelSettings && sheetModelEffortSettings ? (
                            <div className="mx-3 h-px bg-[var(--app-divider)]" />
                        ) : null}

                        {sheetModelEffortSettings ? (
                            <ModelEffortSettingsSection
                                agentFlavor={agentFlavor}
                                options={[...(visibleModelEffortOptions ?? [])]}
                                selectedValue={resolveVisibleModelEffortSelectedValue({
                                    options: visibleModelEffortOptions,
                                    selectedModelVariant,
                                    cursorDrillDownDefaultVariant,
                                    model
                                })}
                                controlsDisabled={controlsDisabled}
                                onChange={handleModelEffortChange}
                                title={cursorVariantDrillDownActive && cursorDrillDownBase
                                    ? cursorDrillDownBase
                                    : undefined}
                                onBack={cursorVariantDrillDownActive ? clearCursorDrillDown : undefined}
                            />
                        ) : null}

                        {(sheetModelSettings || sheetModelEffortSettings) && sheetModelReasoningEffortSettings ? (
                            <div className="mx-3 h-px bg-[var(--app-divider)]" />
                        ) : null}

                        {sheetModelReasoningEffortSettings ? (
                            <div className="py-2">
                                <div className="px-3 pb-1 text-xs font-semibold text-[var(--app-hint)]">
                                    {t('misc.effort')}
                                </div>
                                {codexReasoningEffortOptions.map((option) => (
                                    <button
                                        key={option.value ?? 'default'}
                                        type="button"
                                        disabled={controlsDisabled}
                                        className={`flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors ${
                                            controlsDisabled
                                                ? 'cursor-not-allowed opacity-50'
                                                : 'cursor-pointer hover:bg-[var(--app-secondary-bg)]'
                                        }`}
                                        onClick={() => handleModelReasoningEffortChange(option.value)}
                                        onMouseDown={(e) => e.preventDefault()}
                                    >
                                        <div
                                            className={`flex h-4 w-4 items-center justify-center rounded-full border-2 ${
                                                modelReasoningEffort === option.value
                                                    ? 'border-[var(--app-link)]'
                                                    : 'border-[var(--app-hint)]'
                                            }`}
                                        >
                                            {modelReasoningEffort === option.value && (
                                                <div className="h-2 w-2 rounded-full bg-[var(--app-link)]" />
                                            )}
                                        </div>
                                        <span className={modelReasoningEffort === option.value ? 'text-[var(--app-link)]' : ''}>
                                            {option.label}
                                        </span>
                                    </button>
                                ))}
                            </div>
                        ) : null}

                        {sheetModelReasoningEffortSettings && sheetEffortSettings ? (
                            <div className="mx-3 h-px bg-[var(--app-divider)]" />
                        ) : null}

                        {sheetEffortSettings ? (
                            <div className="py-2">
                                <div className="px-3 pb-1 text-xs font-semibold text-[var(--app-hint)]">
                                    {t('misc.effort')}
                                </div>
                                {claudeEffortOptions.map((option) => (
                                    <button
                                        key={option.value ?? 'auto'}
                                        type="button"
                                        disabled={modelEffortControlsDisabled}
                                        className={`flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors ${
                                            modelEffortControlsDisabled
                                                ? 'cursor-not-allowed opacity-50'
                                                : 'cursor-pointer hover:bg-[var(--app-secondary-bg)]'
                                        }`}
                                        onClick={() => handleEffortChange(
                                            agentFlavor === 'pi' && effort === option.value ? null : option.value
                                        )}
                                        onMouseDown={(e) => e.preventDefault()}
                                    >
                                        <div
                                            className={`flex h-4 w-4 items-center justify-center rounded-full border-2 ${
                                                effort === option.value
                                                    ? 'border-[var(--app-link)]'
                                                    : 'border-[var(--app-hint)]'
                                            }`}
                                        >
                                            {effort === option.value && (
                                                <div className="h-2 w-2 rounded-full bg-[var(--app-link)]" />
                                            )}
                                        </div>
                                        <span className={effort === option.value ? 'text-[var(--app-link)]' : ''}>
                                            {option.label}
                                        </span>
                                    </button>
                                ))}
                            </div>
                        ) : null}

                        {sheetModelAreaSettings && sheetPermissionSettings ? (
                            <div className="mx-3 h-px bg-[var(--app-divider)]" />
                        ) : null}

                        {sheetPermissionSettings ? (
                            <div className="py-2">
                                <div className="px-3 pb-1 text-xs font-semibold text-[var(--app-hint)]">
                                    {t('misc.permissionMode')}
                                </div>
                                {permissionModeOptions.map((option) => (
                                    <button
                                        key={option.mode}
                                        type="button"
                                        disabled={controlsDisabled}
                                        className={`flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors ${
                                            controlsDisabled
                                                ? 'cursor-not-allowed opacity-50'
                                                : 'cursor-pointer hover:bg-[var(--app-secondary-bg)]'
                                        }`}
                                        onClick={() => handlePermissionChange(option.mode)}
                                        onMouseDown={(e) => e.preventDefault()}
                                    >
                                        <div
                                            className={`flex h-4 w-4 items-center justify-center rounded-full border-2 ${
                                                permissionMode === option.mode
                                                    ? 'border-[var(--app-link)]'
                                                    : 'border-[var(--app-hint)]'
                                            }`}
                                        >
                                            {permissionMode === option.mode && (
                                                <div className="h-2 w-2 rounded-full bg-[var(--app-link)]" />
                                            )}
                                        </div>
                                        <span className={permissionMode === option.mode ? 'text-[var(--app-link)]' : ''}>
                                            {option.label}
                                        </span>
                                    </button>
                                ))}
                            </div>
                        ) : null}

                        {(sheetPermissionSettings || sheetModelAreaSettings) && sheetOtherSettings ? (
                            <div className="mx-3 h-px bg-[var(--app-divider)]" />
                        ) : null}

                        {sheetFastModeSettings ? (
                            <div className="py-2">
                                <div className="px-3 pb-1 text-xs font-semibold text-[var(--app-hint)]">
                                    {t('misc.fastMode')}
                                </div>
                                {fastModeOptions.map((option) => (
                                    <button
                                        key={option.value ?? 'standard'}
                                        type="button"
                                        disabled={controlsDisabled}
                                        className={`flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors ${
                                            controlsDisabled
                                                ? 'cursor-not-allowed opacity-50'
                                                : 'cursor-pointer hover:bg-[var(--app-secondary-bg)]'
                                        }`}
                                        onClick={() => handleServiceTierChange(option.value)}
                                        onMouseDown={(e) => e.preventDefault()}
                                    >
                                        <div
                                            className={`flex h-4 w-4 items-center justify-center rounded-full border-2 ${
                                                displayedServiceTier === option.value
                                                    ? 'border-[var(--app-link)]'
                                                    : 'border-[var(--app-hint)]'
                                            }`}
                                        >
                                            {displayedServiceTier === option.value && (
                                                <div className="h-2 w-2 rounded-full bg-[var(--app-link)]" />
                                            )}
                                        </div>
                                        <span className={displayedServiceTier === option.value ? 'text-[var(--app-link)]' : ''}>
                                            {option.label}
                                        </span>
                                    </button>
                                ))}
                            </div>
                        ) : null}

                        {sheetFastModeSettings && (sheetCollaborationSettings || sheetCopilotAgentModeSettings) ? (
                            <div className="mx-3 h-px bg-[var(--app-divider)]" />
                        ) : null}

                        {sheetCollaborationSettings ? (
                            <div className="py-2">
                                <div className="px-3 pb-1 text-xs font-semibold text-[var(--app-hint)]">
                                    {t('misc.collaborationMode')}
                                </div>
                                {collaborationModeOptions.map((option) => (
                                    <button
                                        key={option.mode}
                                        type="button"
                                        disabled={controlsDisabled}
                                        className={`flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors ${
                                            controlsDisabled
                                                ? 'cursor-not-allowed opacity-50'
                                                : 'cursor-pointer hover:bg-[var(--app-secondary-bg)]'
                                        }`}
                                        onClick={() => handleCollaborationChange(option.mode)}
                                        onMouseDown={(e) => e.preventDefault()}
                                    >
                                        <div
                                            className={`flex h-4 w-4 items-center justify-center rounded-full border-2 ${
                                                collaborationMode === option.mode
                                                    ? 'border-[var(--app-link)]'
                                                    : 'border-[var(--app-hint)]'
                                            }`}
                                        >
                                            {collaborationMode === option.mode && (
                                                <div className="h-2 w-2 rounded-full bg-[var(--app-link)]" />
                                            )}
                                        </div>
                                        <span className={collaborationMode === option.mode ? 'text-[var(--app-link)]' : ''}>
                                            {option.label}
                                        </span>
                                    </button>
                                ))}
                            </div>
                        ) : null}

                        {sheetCopilotAgentModeSettings ? (
                            <div className="py-2">
                                <div className="px-3 pb-1 text-xs font-semibold text-[var(--app-hint)]">
                                    {t('misc.copilotAgentMode')}
                                </div>
                                {copilotAgentModeOptions.map((option) => (
                                    <button
                                        key={option.mode}
                                        type="button"
                                        disabled={controlsDisabled}
                                        className={`flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors ${
                                            controlsDisabled
                                                ? 'cursor-not-allowed opacity-50'
                                                : 'cursor-pointer hover:bg-[var(--app-secondary-bg)]'
                                        }`}
                                        onClick={() => handleCopilotAgentModeChange(option.mode)}
                                        onMouseDown={(e) => e.preventDefault()}
                                    >
                                        <div
                                            className={`flex h-4 w-4 items-center justify-center rounded-full border-2 ${
                                                copilotAgentMode === option.mode
                                                    ? 'border-[var(--app-link)]'
                                                    : 'border-[var(--app-hint)]'
                                            }`}
                                        >
                                            {copilotAgentMode === option.mode && (
                                                <div className="h-2 w-2 rounded-full bg-[var(--app-link)]" />
                                            )}
                                        </div>
                                        <span className={copilotAgentMode === option.mode ? 'text-[var(--app-link)]' : ''}>
                                            {option.label}
                                        </span>
                                    </button>
                                ))}
                            </div>
                        ) : null}

                    </FloatingOverlay>
                </div>
            )
        }

        if (suggestions.length > 0) {
            return (
                <div className={`${overlayPositionClass} w-full`}>
                    <FloatingOverlay>
                        <Autocomplete
                            suggestions={suggestions}
                            selectedIndex={selectedIndex}
                            onSelect={(index) => handleSuggestionSelect(index)}
                        />
                    </FloatingOverlay>
                </div>
            )
        }

        return null
    }, [
        showSettings,
        settingsSection,
        agentFlavor,
        piModels,
        piSelectedModel,
        selectedPiModel,
        showCollaborationSettings,
        showCopilotAgentModeSettings,
        showPermissionSettings,
        showModelSettings,
        showModelEffortSettings,
        visibleModelEffortOptions,
        cursorVariantDrillDownActive,
        cursorDrillDownBase,
        cursorDrillDownDefaultVariant,
        modelEffortOptions,
        piModelGroups,
        selectedModelBase,
        selectedModelVariant,
        showModelReasoningEffortSettings,
        showEffortSettings,
        modelEffortControlsDisabled,
        showFastModeSettings,
        agentFlavor,
        modelOptions,
        codexReasoningEffortOptions,
        claudeEffortOptions,
        fastModeOptions,
        suggestions,
        selectedIndex,
        controlsDisabled,
        collaborationMode,
        permissionMode,
        model,
        modelReasoningEffort,
        effort,
        displayedServiceTier,
        collaborationModeOptions,
        copilotAgentModeOptions,
        permissionModeOptions,
        handleCollaborationChange,
        handleCopilotAgentModeChange,
        copilotAgentMode,
        handlePermissionChange,
        handleModelChange,
        handleCursorModelRowClick,
        handleModelEffortChange,
        handleModelReasoningEffortChange,
        handleEffortChange,
        handleServiceTierChange,
        clearCursorDrillDown,
        resolveModelVariantsForBase,
        handleSuggestionSelect,
        overlayPositionClass,
        t
    ])

    const shellClassName = isExpanded
        ? `z-[60] flex min-h-0 flex-col bg-[var(--app-bg)] px-3 ${bottomPaddingClass} max-sm:fixed max-sm:inset-x-0 max-sm:top-0 max-sm:h-[var(--tg-viewport-stable-height,var(--app-viewport-height,100dvh))] max-sm:pt-[calc(0.5rem+env(safe-area-inset-top))] sm:absolute sm:inset-0 sm:pt-2`
        : `bg-[var(--app-bg)] px-3 ${bottomPaddingClass} pt-2`
    const innerClassName = isExpanded
        ? 'mx-auto flex min-h-0 w-full max-w-content flex-1 flex-col'
        : 'mx-auto w-full max-w-content'
    const rootClassName = isExpanded
        ? 'relative flex min-h-0 flex-1 flex-col'
        : 'relative'
    const editorClassName = isExpanded
        ? 'h-full min-h-[1.5rem] flex-1 overflow-y-auto whitespace-pre-wrap break-words bg-transparent text-base leading-snug text-[var(--app-fg)] focus:outline-none'
        : 'max-h-[7.5rem] min-h-[1.5rem] flex-1 overflow-y-auto whitespace-pre-wrap break-words bg-transparent text-base leading-snug text-[var(--app-fg)] focus:outline-none'

    return (
        <ComposerParkingContext.Provider value={isParkingScratchlist}>
        <div className={shellClassName} data-testid="composer-shell" data-expanded={isExpanded || undefined}>
            <div className={innerClassName}>
                <ComposerPrimitive.Root className={rootClassName} onSubmit={handleSubmit}>
                    {overlays}

                    <StatusBar
                        active={active}
                        machineId={machineId}
                        thinking={thinking}
                        agentState={agentState}
                        onPendingRequestClick={onPendingRequestClick}
                        inputTranslation={inputTranslation}
                        backgroundTaskCount={backgroundTaskCount}
                        contextSize={contextSize}
                        contextCacheRead={contextCacheRead}
                        contextWindow={contextWindow}
                        contextModel={contextModel}
                        model={model}
                        modelReasoningEffort={modelReasoningEffort}
                        effort={effort}
                        serviceTier={serviceTier}
                        permissionMode={permissionMode}
                        collaborationMode={collaborationMode}
                        copilotAgentMode={copilotAgentMode}
                        agentFlavor={agentFlavor}
                        voiceStatus={effectiveVoiceStatus}
                    />

                    {dictationActive && dictation.partialTranscript ? (
                        <div
                            role="status"
                            aria-live="polite"
                            className="mb-2 max-h-20 overflow-y-auto rounded-md bg-[var(--app-subtle-bg)] px-3 py-2 text-sm text-[var(--app-fg)]"
                        >
                            {dictation.partialTranscript}
                        </div>
                    ) : null}

                    {dictationActive && dictation.error ? (
                        <div role="alert" className="mb-2 rounded-md bg-[var(--app-subtle-bg)] px-3 py-2 text-sm text-red-600">
                            {dictation.error}
                        </div>
                    ) : null}

                    {sendError ? (
                        <div
                            role="alert"
                            data-testid="composer-send-error"
                            className="mb-2 flex items-center justify-between gap-3 rounded-md bg-[var(--app-subtle-bg)] px-3 py-2 text-sm text-red-600"
                        >
                            <span className="flex-1">{sendError.message}</span>
                            {sendError.action ? (
                                <button
                                    type="button"
                                    data-testid="composer-send-error-action"
                                    onClick={sendError.action.onClick}
                                    disabled={sendError.action.pending}
                                    className="shrink-0 rounded-md border border-red-300 px-2 py-1 text-xs font-medium text-red-700 hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-60"
                                >
                                    {sendError.action.label}
                                </button>
                            ) : null}
                        </div>
                    ) : null}

                    <div
                        className={`flex overflow-hidden rounded-[20px] bg-[var(--app-secondary-bg)] ${
                            isExpanded ? 'min-h-0 flex-1' : ''
                        } ${
                            sendError ? 'ring-1 ring-red-500' : ''
                        }`}
                        data-testid="composer-card"
                    >
                        <div className={`flex min-w-0 flex-1 flex-col ${
                            isExpanded ? 'min-h-0' : ''
                        }`}>
                            {attachments.length > 0 ? (
                                <div className={`flex flex-wrap gap-2 px-4 pt-3 ${
                                    isExpanded ? 'max-h-[35%] shrink-0 overflow-y-auto' : ''
                                }`}>
                                    <SortableComposerAttachments
                                        attachments={attachments}
                                        orderedAttachmentIds={orderedAttachmentIds}
                                        disabled={controlsDisabled}
                                        onRemove={handleAttachmentRemove}
                                        onReorder={handleAttachmentReorder}
                                        attachmentOrderRef={attachmentOrderRef}
                                        retryingAttachmentIdsRef={retryingAttachmentIdsRef}
                                        onRetry={handleAttachmentRetry}
                                    />
                                </div>
                            ) : null}

                            <div data-composer-shortcut-input className={`flex px-4 py-3 ${
                                isExpanded ? 'min-h-0 flex-1 items-stretch' : 'items-center'
                            }`}>
                                {richMentionsEnabled ? (
                                    <div
                                        ref={richComposerFueAnchorRef}
                                        className="relative flex min-w-0 flex-1"
                                        data-testid="rich-composer-fue-anchor"
                                    >
                                        <RichComposerInput
                                            ref={richInputRef}
                                            value={composerText}
                                            autoFocus={!controlsDisabled && !isTouch}
                                            placeholder={t(resolveComposerPlaceholderKey({
                                                richMentionsEnabled: true,
                                                showContinueHint,
                                            }))}
                                            disabled={controlsDisabled}
                                            onValueChange={handleRichValueChange}
                                            onMirrorChange={handleRichMirrorChange}
                                            onKeyDown={handleKeyDown}
                                            onPaste={handlePaste}
                                            onFocus={() => engageRichComposerFue()}
                                            resolveSessionMentionTooltip={resolveSessionMentionTooltip}
                                            onEdit={handleRichEdit}
                                            className={editorClassName}
                                        />
                                        {richComposerFueStatus !== 'acknowledged' ? (
                                            <FueDot
                                                pulsing={richComposerFueStatus === 'unseen'}
                                                ariaLabel={t('fue.newFeatureDot')}
                                            />
                                        ) : null}
                                    </div>
                                ) : isExpanded ? (
                                    <ComposerPrimitive.Input
                                        asChild
                                        ref={textareaRef}
                                        autoFocus={!controlsDisabled && !isTouch}
                                        submitOnEnter={false}
                                        cancelOnEscape={false}
                                        onChange={handleChange}
                                        onSelect={handleSelect}
                                        onKeyDown={handleKeyDown}
                                        onPaste={handlePaste}
                                    >
                                        <textarea
                                            placeholder={t(resolveComposerPlaceholderKey({
                                                richMentionsEnabled: false,
                                                showContinueHint,
                                            }))}
                                            disabled={controlsDisabled}
                                            className="h-full min-h-0 flex-1 resize-none overflow-y-auto bg-transparent text-base leading-snug text-[var(--app-fg)] placeholder-[var(--app-hint)] focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
                                        />
                                    </ComposerPrimitive.Input>
                                ) : (
                                    <ComposerPrimitive.Input
                                        ref={textareaRef}
                                        autoFocus={!controlsDisabled && !isTouch}
                                        placeholder={t(resolveComposerPlaceholderKey({
                                            richMentionsEnabled: false,
                                            showContinueHint,
                                        }))}
                                        disabled={controlsDisabled}
                                        maxRows={5}
                                        submitOnEnter={false}
                                        cancelOnEscape={false}
                                        onChange={handleChange}
                                        onSelect={handleSelect}
                                        onKeyDown={handleKeyDown}
                                        onPaste={handlePaste}
                                        className="flex-1 resize-none bg-transparent text-base leading-snug text-[var(--app-fg)] placeholder-[var(--app-hint)] focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
                                    />
                                )}
                            </div>
                            {richMentionsEnabled && richComposerFueStatus === 'engaging' ? (
                                <FueCallout
                                    title={t('richComposer.fueTitle')}
                                    body={t('richComposer.fueBody')}
                                    onDismiss={dismissRichComposerFue}
                                    dismissLabel={t('fue.gotIt')}
                                    closeAriaLabel={t('fue.closeAriaLabel')}
                                    anchorRef={richComposerFueAnchorRef}
                                    width={288}
                                />
                            ) : null}

                            <ComposerButtons
                                canSend={canSend}
                                controlsDisabled={controlsDisabled}
                                showSettingsButton={showSettingsButton}
                                settingsButtonRef={settingsButtonRef}
                                settingsDisabled={modelEffortControlsDisabled}
                                modelValueButtonRef={modelValueButtonRef}
                                effortValueButtonRef={effortValueButtonRef}
                                onSettingsToggle={handleGearToggle}
                                expanded={isExpanded}
                                onExpandedToggle={handleExpandedToggle}
                                showTerminalButton={showTerminalButton}
                                terminalDisabled={terminalDisabled}
                                terminalLabel={terminalLabel}
                                onTerminal={onTerminal ?? (() => {})}
                                showAbortButton={showAbortButton}
                                abortDisabled={abortDisabled}
                                isAborting={isAborting}
                                onAbort={handleAbort}
                                showSwitchButton={showSwitchButton}
                                switchDisabled={switchDisabled}
                                isSwitching={isSwitching}
                                onSwitch={handleSwitch}
                                voiceEnabled={voiceEnabled}
                                dictationEnabled={dictationActive}
                                dictationCanDirectSend={dictationCanDirectSend}
                                voiceStatus={effectiveVoiceStatus}
                                voiceLabel={voiceLabel}
                                voiceMicMuted={dictationActive ? false : voiceMicMuted}
                                onVoiceToggle={effectiveVoiceToggle ?? (() => {})}
                                onVoiceMicToggle={dictationActive ? undefined : onVoiceMicToggle}
                                onSend={handleSend}
                                pendingSchedule={pendingSchedule}
                                onSchedule={handleUserSchedule}
                                onClearSchedule={onUserClearSchedule}
                                hasAttachments={blocksScheduling}
                                attachmentsEnabled={props.attachmentsEnabled}
                                modelValueLabel={modelValueLabel}
                                modelValueDisabled={modelEffortControlsDisabled}
                                modelValueOpen={showSettings && settingsSection !== 'effort'}
                                onModelValueToggle={handleModelValueToggle}
                                fastModeEnabled={displayedServiceTier === 'fast'}
                                onFastModeToggle={onServiceTierChange
                                    ? () => handleServiceTierChange(displayedServiceTier === 'fast' ? 'standard' : 'fast')
                                    : undefined}
                                effortValueLabel={effortValueLabel}
                                effortValueDisabled={modelEffortControlsDisabled}
                                effortValueOpen={showSettings && settingsSection !== 'model'}
                                onEffortValueToggle={handleEffortValueToggle}
                                scratchlistMode={props.scratchlistMode}
                                scratchlistCount={props.scratchlistCount}
                                scratchlistShortcut={shortcuts.scratchlist}
                                onScratchlistToggle={props.onScratchlistToggle}
                                omitPrimaryButton
                            />
                        </div>
                        {/* Collapsed card: fill-height primary (empty → voice; draft → Send). Expanded: compact. */}
                        <div
                            className={
                                primaryFillHeight
                                    ? 'flex shrink-0 self-stretch items-stretch'
                                    : 'flex shrink-0 items-end self-stretch py-3 pr-3'
                            }
                        >
                            <UnifiedButton
                                canSend={canSend}
                                voiceStatus={effectiveVoiceStatus}
                                voiceEnabled={voiceEnabled}
                                dictationEnabled={dictationActive}
                                dictationCanDirectSend={dictationCanDirectSend}
                                controlsDisabled={controlsDisabled}
                                onSend={handleSend}
                                onVoiceToggle={effectiveVoiceToggle ?? (() => {})}
                                voiceLabel={voiceLabel}
                                fillHeight={primaryFillHeight}
                                routesToScratchlist={routesToScratchlist}
                            />
                        </div>
                    </div>
                </ComposerPrimitive.Root>
            </div>
        </div>
        </ComposerParkingContext.Provider>
    )
}
