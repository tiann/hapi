import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ComponentProps, ReactNode, TextareaHTMLAttributes } from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ApiClient } from '@/api/client'
import { useSessionActions } from '@/hooks/mutations/useSessionActions'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { DEFAULT_CHAT_SHORTCUTS } from '@/lib/chatShortcuts'
import { setChatShortcuts } from '@/hooks/useChatShortcuts'
import type { PendingSchedule } from '@/components/AssistantChat/ScheduleTimePicker'
import type { ComposerSendIntent } from '@/lib/messageDelivery'
import { clearDraftsAfterSend } from '@/lib/clearDraftsAfterSend'
import * as composerAttachmentDrafts from '@/lib/composer-attachment-drafts'
import {
    clearDraftAttachments,
    getDraftAttachments,
    getRestoredUploadMetadata,
    saveDraftAttachments,
} from '@/lib/composer-attachment-drafts'
import { clearDraft, getDraft, saveDraft } from '@/lib/composer-drafts'
import { recordPendingComposerSend, consumePendingComposerSend, publishComposerSendSettlement, consumeComposerSendSettlement, getComposerDraftRevision, getPendingComposerSend, resetComposerSendStateForTests } from '@/lib/composer-send-state'
import { appendFileReferenceToComposerDraft } from '@/lib/file-composer'
import { appendTerminalExcerptToComposerDraft } from '@/lib/terminal-composer'

vi.mock('@/lib/clearDraftsAfterSend', async () => {
    const actual = await vi.importActual<typeof import('@/lib/clearDraftsAfterSend')>('@/lib/clearDraftsAfterSend')
    return {
        clearDraftsAfterSend: vi.fn((...args: Parameters<typeof actual.clearDraftsAfterSend>) => {
            if (runtime.useRealDraftLifecycle) {
                actual.clearDraftsAfterSend(...args)
            }
        }),
    }
})

import { HappyComposer, type ComposerSendError } from './HappyComposer'

const mockClearDraftsAfterSend = vi.mocked(clearDraftsAfterSend)

/**
 * HappyComposer owns the recovery guard, while assistant-ui owns the live
 * composer store. This focused harness supplies the small subset of that
 * store necessary to exercise send → user interaction → delayed error races.
 */
type FakeAttachment = { id: string; file?: File; path?: string; status: { type: 'complete' } }
type MockComposerInputProps = TextareaHTMLAttributes<HTMLTextAreaElement> & {
    asChild?: boolean
    maxRows?: number
    submitOnEnter?: boolean
    cancelOnEscape?: boolean
}
type FakeRuntimeState = {
    composer: { text: string; attachments: FakeAttachment[] }
    thread: { isRunning: boolean; isDisabled: boolean }
}

const runtime = vi.hoisted(() => ({
    snapshot: {
        composer: { text: '', attachments: [] as FakeAttachment[] },
        thread: { isRunning: false, isDisabled: false },
    } as FakeRuntimeState,
    setSnapshot: null as null | ((updater: (current: FakeRuntimeState) => FakeRuntimeState) => void),
    restoredAttachmentIds: null as null | ((ids: readonly string[]) => void),
    attachmentRemove: null as null | (() => void),
    attachmentReorder: null as null | ((activeId: string, targetId: string, position: 'before' | 'after') => void),
    dictationTextChange: null as null | ((text: string) => void),
    pendingSendIntentRef: null as null | { current: ComposerSendIntent },
    sentIntents: [] as ComposerSendIntent[],
    modelChanges: [] as Array<{ provider: string; modelId: string } | string | null>,
    cancelRun: () => {},
    composerEnterBehavior: 'send' as 'send' | 'newline',
    pendingHydration: null as Promise<void> | null,
    cancelPendingPreview: null as (() => void) | null,
    useRealDraftLifecycle: false,
    dictationEnabled: false,
    dictation: { status: 'connected', supported: true, partialTranscript: '', error: null, toggle: vi.fn(), stopAndSend: vi.fn() },
}))

vi.mock('@assistant-ui/react', async () => {
    const React = await import('react')
    const api = {
        composer: () => ({
            getState: () => runtime.snapshot.composer,
            setText: (text: string) => {
                runtime.setSnapshot!((current) => ({
                    ...current,
                    composer: { ...current.composer, text },
                }))
            },
            clearAttachments: async () => {
                runtime.cancelPendingPreview?.()
                runtime.setSnapshot!((current) => ({
                    ...current,
                    composer: { ...current.composer, attachments: [] },
                }))
            },
            attachment: ({ id }: { id: string }) => ({
                getState: () => runtime.snapshot.composer.attachments.find((item) => item.id === id),
                remove: async () => {
                    runtime.setSnapshot!((current) => ({
                        ...current,
                        composer: {
                            ...current.composer,
                            attachments: current.composer.attachments.filter((item) => item.id !== id),
                        },
                    }))
                },
            }),
            send: () => {
                const intent = runtime.pendingSendIntentRef?.current ?? 'default'
                runtime.sentIntents.push(intent)
                if (runtime.pendingSendIntentRef) runtime.pendingSendIntentRef.current = 'default'
                runtime.setSnapshot!((current) => ({
                    ...current,
                    composer: { text: '', attachments: [] },
                }))
            },
            addAttachment: async (file?: File) => {
                if (!file) return
                const restored = getRestoredUploadMetadata(file)
                runtime.setSnapshot!((current) => ({
                    ...current,
                    composer: {
                        ...current.composer,
                        attachments: [
                            ...current.composer.attachments,
                            {
                                id: restored?.id ?? file.name,
                                file,
                                path: restored?.path,
                                status: { type: 'complete' },
                            },
                        ],
                    },
                }))
            },
        }),
        thread: () => ({ cancelRun: () => runtime.cancelRun() }),
    }
    return {
        useAui: () => api,
        useAuiState: (selector: (state: typeof runtime.snapshot) => unknown) => selector(runtime.snapshot),
        ComposerPrimitive: {
            Root: ({ children, onSubmit }: { children: ReactNode; onSubmit?: () => void }) => (
                <form onSubmit={onSubmit}>{children}</form>
            ),
            Input: React.forwardRef<HTMLTextAreaElement, MockComposerInputProps>(
                ({
                    asChild: _asChild,
                    onChange,
                    maxRows: _maxRows,
                    submitOnEnter: _submitOnEnter,
                    cancelOnEscape: _cancelOnEscape,
                    ...props
                }, ref) => (
                    <textarea
                        {...props}
                        ref={ref}
                        value={runtime.snapshot.composer.text}
                        onChange={(event) => {
                            runtime.setSnapshot!((current) => ({
                                ...current,
                                composer: { ...current.composer, text: event.target.value },
                            }))
                            onChange?.(event)
                        }}
                    />
                ),
            ),
            Attachments: (props: { components?: { Attachment?: React.ComponentType } }) => {
                const Attachment = props.components?.Attachment
                return Attachment ? <Attachment /> : null
            },
        },
    }
})

vi.mock('@/lib/composerSegments', () => ({
    isRichComposerMentionsEnabled: () => false,
    resolveComposerPlaceholderKey: ({ showContinueHint }: { showContinueHint: boolean }) =>
        showContinueHint ? 'misc.typeMessage' : 'misc.typeAMessage',
}))
vi.mock('@/hooks/useComposerDraft', async () => {
    const actual = await vi.importActual<typeof import('@/hooks/useComposerDraft')>('@/hooks/useComposerDraft')
    return {
        getLiveComposerDraft: actual.getLiveComposerDraft,
        useComposerDraft: (
            sessionId: string | undefined,
            composerText: string,
            attachments: readonly FakeAttachment[],
            canRestoreAttachments: boolean,
            setText: (text: string) => void,
            addAttachment: (file: File) => Promise<void>,
            onRestoredAttachmentIds?: (ids: readonly string[]) => void,
        ) => {
            if (runtime.useRealDraftLifecycle) {
                return actual.useComposerDraft(
                    sessionId,
                    composerText,
                    attachments as Parameters<typeof actual.useComposerDraft>[2],
                    canRestoreAttachments,
                    setText,
                    addAttachment,
                    onRestoredAttachmentIds,
                )
            }
            runtime.restoredAttachmentIds = onRestoredAttachmentIds ?? null
            const [complete, setComplete] = useState(runtime.pendingHydration === null)
            useEffect(() => { void runtime.pendingHydration?.then(() => setComplete(true)) }, [])
            return { sessionId, complete, restoredAny: false, hasStoredAttachments: false }
        },
    }
})
vi.mock('@/hooks/useDictation', () => ({
    useDictation: (config: { onTextChange: (text: string) => void }) => {
        runtime.dictationTextChange = config.onTextChange
        return runtime.dictation
    },
}))
vi.mock('@/hooks/useVoiceInputPreferences', () => ({
    useVoiceInputPreferences: () => ({ voiceMode: runtime.dictationEnabled ? 'dictation' : 'conversation', provider: 'openai', transcriptionMode: 'standard' }),
}))
vi.mock('@/components/AssistantChat/AttachmentItem', () => ({
    AttachmentItem: (props: { onRemove?: () => void }) => {
        runtime.attachmentRemove = props.onRemove ?? null
        return null
    },
}))
vi.mock('@/hooks/useComposerEnterBehavior', () => ({
    useComposerEnterBehavior: () => ({ composerEnterBehavior: runtime.composerEnterBehavior }),
}))
vi.mock('@/hooks/usePlatform', () => ({ usePlatform: () => ({ haptic: { impact: () => {}, notification: () => {} }, isTouch: false }) }))
vi.mock('@/hooks/usePWAInstall', () => ({ usePWAInstall: () => ({ isStandalone: false, isIOS: false }) }))
vi.mock('@/hooks/useActiveWord', () => ({ useActiveWord: () => null }))
vi.mock('@/hooks/useActiveSuggestions', () => ({ useActiveSuggestions: () => [[], -1, () => {}, () => {}, () => {}] }))
vi.mock('@/components/ChatInput/FloatingOverlay', () => ({ FloatingOverlay: ({ children }: { children: ReactNode }) => <>{children}</> }))
vi.mock('@/components/ChatInput/Autocomplete', () => ({ Autocomplete: () => null }))
vi.mock('@/components/AssistantChat/StatusBar', () => ({ StatusBar: () => null }))
vi.mock('@/components/AssistantChat/SortableComposerAttachments', () => ({
    SortableComposerAttachments: (props: {
        onRemove?: () => void
        onReorder?: (activeId: string, targetId: string, position: 'before' | 'after') => void
    }) => {
        runtime.attachmentRemove = props.onRemove ?? null
        runtime.attachmentReorder = props.onReorder ?? null
        return null
    },
}))
vi.mock('@/components/AssistantChat/ComposerButtons', () => ({
    ComposerButtons: (props: {
        onSend: () => void
        onAbort: () => void
        abortDisabled: boolean
        onSchedule: (pending: PendingSchedule) => void
        onClearSchedule: () => void
        pendingSchedule: PendingSchedule | null
        expanded: boolean
        onExpandedToggle: () => void
        modelValueLabel?: string
        modelValueDisabled?: boolean
        onModelValueToggle?: () => void
    }) => (
        <div>
            <button type="button" disabled={props.abortDisabled} onClick={props.onAbort}>Abort</button>
            <button type="button" onClick={props.onExpandedToggle}>
                {props.expanded ? 'collapse' : 'expand'}
            </button>
            <button type="button" onClick={() => props.onSchedule({ type: 'absolute', ms: 9000 })}>select schedule</button>
            <button type="button" onClick={props.onClearSchedule}>clear schedule</button>
            {props.modelValueLabel ? (
                <button type="button" disabled={props.modelValueDisabled} onClick={props.onModelValueToggle}>{props.modelValueLabel}</button>
            ) : null}
            <output data-testid="pending-schedule">{JSON.stringify(props.pendingSchedule)}</output>
        </div>
    ),
    // HappyComposer places UnifiedButton beside the card (omitPrimaryButton).
    UnifiedButton: (props: { onSend: () => void; dictationCanDirectSend?: boolean; voiceLabel?: string }) => (
        <button type="button" title={props.voiceLabel} data-direct-send={props.dictationCanDirectSend} onClick={() => props.onSend()}>send</button>
    ),
    DictationButton: () => null,
    isComposerPrimaryFillHeight: () => true,
}))

type HarnessControls = {
    setError: (error: ComposerSendError | null) => void
    addAttachment: () => void
    removeAttachments: () => void
    acceptAndClearSchedule: () => void
    remount: () => void
    programmaticSetText: (text: string) => void
    queuedEditSetText: (text: string) => void
    scratchlistPromoteSetText: (text: string) => void
    hydrateSubmittedAttachment: () => void
    hydrateReorderableAttachments: () => void
    reorderAttachments: () => void
    dictationSetText: (text: string) => void
    abortRestore: (text: string) => void
    acceptSend: (attachmentIds?: readonly string[]) => void
    setSending: (sending: boolean) => void
    setThreadDisabled: (disabled: boolean) => void
    settleSend: (error?: ComposerSendError) => void
    settleRetrySend: () => void
    settleAttachmentSendFailure: () => void
    resumeSameSession: () => void
    getClearErrorCalls: () => number
}

function ComposerHarness(props: {
    initialText: string
    initialSchedule?: PendingSchedule | null
    piRunning?: boolean
    sessionId?: string
    canRestoreAttachments?: boolean
    abortPending?: boolean
    composerOverrides?: Partial<ComponentProps<typeof HappyComposer>>
    controls: { current: HarnessControls | null }
}) {
    const [snapshot, setSnapshot] = useState<FakeRuntimeState>(() => ({
        composer: { text: props.initialText, attachments: [] },
        thread: { isRunning: props.piRunning ?? false, isDisabled: false },
    }))
    const [schedule, setSchedule] = useState<PendingSchedule | null>(props.initialSchedule ?? null)
    const [sendError, setSendError] = useState<ComposerSendError | null>(null)
    const [isSending, setIsSending] = useState(false)
    const [canRestoreAttachments, setCanRestoreAttachments] = useState(props.canRestoreAttachments ?? true)
    const [composerKey, setComposerKey] = useState('composer-a')
    const [programmaticEditRevision, setProgrammaticEditRevision] = useState(0)
    const [sendAcceptance, setSendAcceptance] = useState<{
        attemptId: string | null
        sessionId: string
        programmaticEditRevision: number
        draftRevision: number
        originalText?: string
        attachmentIds?: readonly string[]
    } | null>(null)
    const [sendSettlement, setSendSettlement] = useState<{
        attemptId: string
        sessionId: string
        text: string
        originalText?: string
        status: 'success' | 'error'
        source: 'send' | 'retry'
    } | null>(null)
    const sessionId = props.sessionId ?? 'session-a'
    const consumeSendSettlement = useCallback((attemptId: string) => {
        setSendSettlement((current) =>
            current?.attemptId === attemptId ? null : current
        )
    }, [])
    const clearErrorCallsRef = useRef(0)
    const pendingSendIntentRef = useRef<ComposerSendIntent>('default')

    runtime.snapshot = snapshot
    runtime.setSnapshot = setSnapshot
    runtime.pendingSendIntentRef = pendingSendIntentRef
    props.controls.current = {
        setError: sendError => setSendError(sendError),
        addAttachment: () => setSnapshot((current) => ({
            ...current,
            composer: {
                ...current.composer,
                attachments: [{ id: 'new-attachment', status: { type: 'complete' } }],
            },
        })),
        removeAttachments: () => {
            runtime.attachmentRemove?.()
            setSnapshot((current) => ({
                ...current,
                composer: { ...current.composer, attachments: [] },
            }))
        },
        acceptAndClearSchedule: () => setSchedule(null),
        remount: () => setComposerKey((key) => key === 'composer-a' ? 'composer-b' : 'composer-a'),
        programmaticSetText: (text) => setSnapshot((current) => ({
            ...current,
            composer: { ...current.composer, text },
        })),
        queuedEditSetText: (text) => {
            setProgrammaticEditRevision((revision) => revision + 1)
            setSnapshot((current) => ({
                ...current,
                composer: { ...current.composer, text },
            }))
        },
        scratchlistPromoteSetText: (text) => {
            setProgrammaticEditRevision((revision) => revision + 1)
            setSnapshot((current) => ({
                ...current,
                composer: { ...current.composer, text },
            }))
        },
        hydrateSubmittedAttachment: () => {
            runtime.restoredAttachmentIds?.(['new-attachment'])
            setSnapshot((current) => ({
                ...current,
                composer: {
                    ...current.composer,
                    attachments: [{ id: 'new-attachment', status: { type: 'complete' } }],
                },
            }))
        },
        hydrateReorderableAttachments: () => {
            runtime.restoredAttachmentIds?.(['new-attachment', 'second-attachment'])
            setSnapshot((current) => ({
                ...current,
                composer: {
                    ...current.composer,
                    text: 'foo',
                    attachments: [
                        { id: 'new-attachment', status: { type: 'complete' } },
                        { id: 'second-attachment', status: { type: 'complete' } },
                    ],
                },
            }))
        },
        reorderAttachments: () => runtime.attachmentReorder?.('new-attachment', 'second-attachment', 'after'),
        dictationSetText: (text) => runtime.dictationTextChange?.(text),
        abortRestore: (text) => {
            setSendError(fail(2, text, null, true))
        },
        acceptSend: (attachmentIds) => {
            setIsSending(true)
            setSendSettlement(null)
            setSendAcceptance({
                attemptId: 'attempt-1',
                sessionId,
                programmaticEditRevision,
                draftRevision: getComposerDraftRevision(sessionId),
                originalText: props.initialText,
                attachmentIds,
            })
        },
        setSending: setIsSending,
        setThreadDisabled: (disabled) => setSnapshot((current) => ({
            ...current,
            thread: { ...current.thread, isDisabled: disabled },
        })),
        settleSend: (error) => {
            if (error) setSendError(error)
            setSendSettlement({
                attemptId: 'attempt-1',
                sessionId,
                text: props.initialText.trim(),
                originalText: props.initialText,
                status: error ? 'error' : 'success',
                source: 'send',
            })
            setIsSending(false)
        },
        settleRetrySend: () => {
            setSendSettlement({
                attemptId: 'retry-1',
                sessionId,
                text: props.initialText.trim(),
                originalText: props.initialText,
                status: 'success',
                source: 'retry',
            })
            setIsSending(false)
        },
        settleAttachmentSendFailure: () => {
            setSendSettlement({
                attemptId: 'attempt-1',
                sessionId,
                text: props.initialText.trim(),
                originalText: props.initialText,
                status: 'error',
                source: 'send',
            })
            setIsSending(false)
        },
        resumeSameSession: () => {
            setCanRestoreAttachments(true)
            setSnapshot((current) => ({
                ...current,
                composer: { ...current.composer, text: props.initialText },
            }))
        },
        getClearErrorCalls: () => clearErrorCallsRef.current,
    }

    return (
        <I18nProvider>
            <HappyComposer
                key={composerKey}
                sessionId={sessionId}
                disabled={isSending}
                isAborting={props.abortPending}
                pendingSchedule={schedule}
                canRestoreAttachments={canRestoreAttachments}
                sendAcceptance={sendAcceptance}
                programmaticEditRevision={programmaticEditRevision}
                sendSettlement={sendSettlement}
                onConsumeSendSettlement={consumeSendSettlement}
                onSchedule={setSchedule}
                onClearSchedule={() => setSchedule(null)}
                sendError={sendError}
                onClearSendError={() => {
                    clearErrorCallsRef.current += 1
                    setSendError(null)
                }}
                onSuppressSendErrorRestore={(id) => setSendError((current) =>
                    current && current.id === id
                        ? { ...current, restoreSuppressed: true }
                        : current
                )}
                agentFlavor="pi"
                thinking={props.piRunning}
                model="pi-model"
                piModels={[{ provider: 'pi', modelId: 'pi-model', name: 'Pi model' }]}
                onModelChange={(model) => runtime.modelChanges.push(model)}
                pendingSendIntentRef={pendingSendIntentRef}
                {...props.composerOverrides}
            />
        </I18nProvider>
    )
}

function renderComposer(
    initialText = 'failed text',
    initialSchedule: PendingSchedule | null = { type: 'absolute', ms: 1234 },
    piRunning = false,
    sessionId = 'session-a',
    canRestoreAttachments = true,
    composerEnterBehavior: 'send' | 'newline' = 'send',
) {
    const controls: { current: HarnessControls | null } = { current: null }
    runtime.sentIntents = []
    runtime.modelChanges = []
    runtime.composerEnterBehavior = composerEnterBehavior
    render(<ComposerHarness initialText={initialText} initialSchedule={initialSchedule} piRunning={piRunning} sessionId={sessionId} canRestoreAttachments={canRestoreAttachments} controls={controls} />)
    return controls
}

function fail(
    id: number,
    text = 'failed text',
    scheduledAt: number | null = 1234,
    mutationStarted = true,
): ComposerSendError {
    return { id, text, scheduledAt, mutationStarted, restoreSuppressed: false, message: `failed-${id}` }
}

function send() {
    fireEvent.click(screen.getByRole('button', { name: 'send' }))
}

it('keeps Pi model selection available while a message is pending', () => {
    const controls = renderComposer()

    act(() => controls.current!.setThreadDisabled(true))

    // Mid-turn Pi keeps its model control live (#1442): the value button opens
    // the unified settings sheet, whose provider-grouped rows stay clickable.
    const valueButton = screen.getByRole('button', { name: 'Pi model' })
    expect(valueButton).not.toBeDisabled()
    fireEvent.click(valueButton)
    const modelRows = screen.getAllByRole('button', { name: 'Pi model' })
    expect(modelRows.length).toBeGreaterThan(1)
    // The sheet renders before the toolbar in the DOM, so the first match is the row.
    fireEvent.click(modelRows[0])
    expect(runtime.modelChanges).toEqual([{ provider: 'pi', modelId: 'pi-model' }])
})

function acceptAndClearSchedule(controls: { current: HarnessControls | null }) {
    act(() => controls.current!.acceptAndClearSchedule())
}

function setError(controls: { current: HarnessControls | null }, error: ComposerSendError) {
    act(() => controls.current!.setError(error))
}

function input(): HTMLTextAreaElement {
    return screen.getByRole('textbox') as HTMLTextAreaElement
}

describe('HappyComposer send-error atomic restore', () => {
    afterEach(() => {
        cleanup()
        setChatShortcuts(DEFAULT_CHAT_SHORTCUTS)
        runtime.setSnapshot = null
        runtime.restoredAttachmentIds = null
        runtime.attachmentRemove = null
        resetComposerSendStateForTests()
        mockClearDraftsAfterSend.mockReset()
    })

    it.each([
        { flavor: 'codex', modeProp: 'collaborationMode', handler: 'onCollaborationModeChange', workingMode: 'default' },
        { flavor: 'copilot', modeProp: 'copilotAgentMode', handler: 'onCopilotAgentModeChange', workingMode: 'interactive' },
        { flavor: 'claude', modeProp: 'permissionMode', handler: 'onPermissionModeChange', workingMode: 'default' },
        { flavor: 'agy', modeProp: 'permissionMode', handler: 'onPermissionModeChange', workingMode: 'request-review' },
    ] as const)('toggles plan mode through the $flavor mode control', ({ flavor, modeProp, handler, workingMode }) => {
        setChatShortcuts({ ...DEFAULT_CHAT_SHORTCUTS, planMode: 'alt+p' })
        const onModeChange = vi.fn()
        const renderMode = (mode: typeof workingMode | 'plan') => (
            <ComposerHarness initialText="" controls={{ current: null }} composerOverrides={{
                agentFlavor: flavor,
                [modeProp]: mode,
                [handler]: onModeChange,
            }} />
        )
        const view = render(renderMode(workingMode))
        const shortcut = { key: 'p', altKey: true }
        expect(fireEvent.keyDown(input(), shortcut)).toBe(false)
        expect(onModeChange).toHaveBeenLastCalledWith('plan')

        view.rerender(renderMode('plan'))
        expect(fireEvent.keyDown(input(), shortcut)).toBe(false)
        expect(onModeChange.mock.calls).toEqual([['plan'], [workingMode]])
    })

    it.each([
        { agentFlavor: 'claude', disabled: true },
        { agentFlavor: 'kimi', disabled: false },
    ])('leaves the plan shortcut alone for $agentFlavor when the plan control is unavailable', (overrides) => {
        setChatShortcuts({ ...DEFAULT_CHAT_SHORTCUTS, planMode: 'alt+p' })
        const onPermissionModeChange = vi.fn()
        render(<ComposerHarness initialText="" controls={{ current: null }} composerOverrides={{
            ...overrides,
            onPermissionModeChange,
        }} />)

        expect(fireEvent.keyDown(document.body, { key: 'p', altKey: true })).toBe(true)
        expect(onPermissionModeChange).not.toHaveBeenCalled()
    })

    it.each(['Tab', 'ArrowUp', 'ArrowDown'])('cycles Codex reasoning effort from the model default with Shift+%s only from the composer', (key) => {
        setChatShortcuts({ ...DEFAULT_CHAT_SHORTCUTS, permission: null, effort: `shift+${key}` })
        const onModelReasoningEffortChange = vi.fn()
        const onPermissionModeChange = vi.fn()

        function CodexComposer() {
            const [effort, setEffort] = useState<string | null>(null)
            return <ComposerHarness
                initialText=""
                controls={{ current: null }}
                composerOverrides={{
                    active: true,
                    agentFlavor: 'codex',
                    model: 'gpt-5.6',
                    modelReasoningEffort: effort,
                    defaultModelReasoningEffort: 'medium',
                    availableModelReasoningEffortOptions: [
                        { value: 'low' }, { value: 'medium' }, { value: 'high' },
                    ],
                    onModelReasoningEffortChange: (next) => {
                        onModelReasoningEffortChange(next)
                        setEffort(next)
                    },
                    onPermissionModeChange,
                }}
            />
        }

        render(<CodexComposer />)

        const shortcut = { key, shiftKey: true }
        expect(fireEvent.keyDown(document.body, shortcut)).toBe(true)
        expect(onModelReasoningEffortChange).not.toHaveBeenCalled()
        for (const effort of ['high', 'low', 'medium']) {
            expect(fireEvent.keyDown(input(), shortcut)).toBe(false)
            expect(onModelReasoningEffortChange).toHaveBeenLastCalledWith(effort)
        }
        expect(onPermissionModeChange).not.toHaveBeenCalled()
    })

    it('ignores the reasoning cycle shortcut for Cursor variants that only differ in Fast mode', () => {
        setChatShortcuts({ ...DEFAULT_CHAT_SHORTCUTS, effort: 'alt+r' })
        const model = 'composer-2.5[fast=false]'
        const onModelEffortChange = vi.fn()
        render(<ComposerHarness initialText="" controls={{ current: null }} composerOverrides={{
            active: true,
            agentFlavor: 'cursor',
            model,
            modelEffortOptions: [
                { value: model, label: 'Standard' },
                { value: 'composer-2.5[fast=true]', label: 'Fast' },
            ],
            onModelEffortChange,
        }} />)

        expect(fireEvent.keyDown(input(), { key: 'r', altKey: true })).toBe(true)
        expect(onModelEffortChange).not.toHaveBeenCalled()
    })

    it('cycles Cursor reasoning effort and wraps within variants of the same speed and context', () => {
        setChatShortcuts({ ...DEFAULT_CHAT_SHORTCUTS, effort: 'alt+r' })
        const low = 'model[reasoning=low,fast=false,context=272k]'
        const high = 'model[reasoning=high,fast=false,context=272k]'
        const options = [
            low,
            'model[reasoning=medium,fast=true,context=272k]',
            'model[reasoning=medium,fast=false,context=1m]',
            high,
        ].map((value) => ({ value, label: value }))
        const onModelEffortChange = vi.fn()
        const renderCursor = (model: string) => (
            <ComposerHarness initialText="" controls={{ current: null }} composerOverrides={{
                active: true,
                agentFlavor: 'cursor',
                model,
                modelEffortOptions: options,
                onModelEffortChange,
            }} />
        )
        const view = render(renderCursor(low))
        const shortcut = { key: 'r', altKey: true }
        expect(fireEvent.keyDown(input(), shortcut)).toBe(false)

        view.rerender(renderCursor(high))
        expect(fireEvent.keyDown(input(), shortcut)).toBe(false)
        expect(onModelEffortChange.mock.calls).toEqual([[high], [low]])
    })

    it('updates the primary dictation label when the shortcut is changed, cleared, or reset', () => {
        runtime.dictationEnabled = true
        try {
            renderComposer('')
            const button = screen.getByRole('button', { name: 'send' })
            expect(button).toHaveAttribute('title', 'Dictate (Ctrl/Cmd + Shift + D)')

            act(() => setChatShortcuts({ ...DEFAULT_CHAT_SHORTCUTS, dictation: 'alt+d' }))
            expect(button).toHaveAttribute('title', 'Dictate (Alt + D)')

            act(() => setChatShortcuts({ ...DEFAULT_CHAT_SHORTCUTS, dictation: null, model: 'mod+shift+d' }))
            expect(button).toHaveAttribute('title', 'Dictate')

            act(() => setChatShortcuts(DEFAULT_CHAT_SHORTCUTS))
            expect(button).toHaveAttribute('title', 'Dictate (Ctrl/Cmd + Shift + D)')
        } finally {
            runtime.dictationEnabled = false
        }
    })

    it('raises and lowers Codex effort by one level from the model default and stops at either end', () => {
        setChatShortcuts({ ...DEFAULT_CHAT_SHORTCUTS, effortDecrease: 'shift+ArrowDown', effortIncrease: 'shift+ArrowUp' })
        const onModelReasoningEffortChange = vi.fn()

        function CodexComposer() {
            const [effort, setEffort] = useState<string | null>(null)
            return <ComposerHarness
                initialText=""
                controls={{ current: null }}
                composerOverrides={{
                    active: true,
                    agentFlavor: 'codex',
                    modelReasoningEffort: effort,
                    defaultModelReasoningEffort: 'medium',
                    availableModelReasoningEffortOptions: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'max' }],
                    onModelReasoningEffortChange: (next) => {
                        onModelReasoningEffortChange(next)
                        setEffort(next)
                    },
                }}
            />
        }

        render(<CodexComposer />)
        const increase = { key: 'ArrowUp', shiftKey: true }
        const decrease = { key: 'ArrowDown', shiftKey: true }
        expect(fireEvent.keyDown(document.body, increase)).toBe(true)
        expect(fireEvent.keyDown(document.body, decrease)).toBe(true)
        expect(onModelReasoningEffortChange).not.toHaveBeenCalled()

        for (const shortcut of [increase, increase, increase, decrease, decrease, decrease, decrease]) {
            expect(fireEvent.keyDown(input(), shortcut)).toBe(false)
        }
        expect(onModelReasoningEffortChange.mock.calls.map(([effort]) => effort)).toEqual(['high', 'max', 'high', 'medium', 'low'])
    })

    it('collapses an expanded composer immediately when a send is submitted', () => {
        renderComposer('message', null)
        fireEvent.click(screen.getByRole('button', { name: 'expand' }))
        expect(screen.getByTestId('composer-shell')).toHaveAttribute('data-expanded', 'true')

        send()
        expect(screen.getByTestId('composer-shell')).not.toHaveAttribute('data-expanded')
    })

    it('does not collapse an editor reopened by the user while an accepted send settles', () => {
        const controls = renderComposer('original draft', null)
        fireEvent.click(screen.getByRole('button', { name: 'expand' }))
        send()
        acceptAndClearSchedule(controls)
        fireEvent.click(screen.getByRole('button', { name: 'expand' }))
        act(() => controls.current!.settleSend())
        expect(screen.getByTestId('composer-shell')).toHaveAttribute('data-expanded', 'true')
    })

    it('keeps the composer collapsed when a submitted send later fails', async () => {
        const controls = renderComposer('message', null)
        fireEvent.click(screen.getByRole('button', { name: 'expand' }))
        send()

        setError(controls, fail(1, 'message', null))

        await waitFor(() => expect(input()).toHaveValue('message'))
        expect(screen.getByTestId('composer-shell')).not.toHaveAttribute('data-expanded')
    })

    it('keeps the composer collapsed when an attachment send later fails', () => {
        const controls = renderComposer('', null)
        act(() => controls.current!.addAttachment())
        fireEvent.click(screen.getByRole('button', { name: 'expand' }))
        send()

        expect(screen.getByTestId('composer-shell')).not.toHaveAttribute('data-expanded')
        expect(screen.queryByTestId('composer-send-error')).toBeNull()
    })

    it('restores untouched text and its absolute schedule after accepted-send clear', async () => {
        const controls = renderComposer()
        send()
        acceptAndClearSchedule(controls)
        setError(controls, fail(1))

        await waitFor(() => expect(input()).toHaveValue('failed text'))
        expect(screen.getByTestId('pending-schedule')).toHaveTextContent('{"type":"absolute","ms":1234}')
    })

    it('restores text but preserves the original schedule when rejection happens before mutation acceptance', async () => {
        const controls = renderComposer()
        send()
        setError(controls, fail(1, 'failed text', 1234, false))

        await waitFor(() => expect(input()).toHaveValue('failed text'))
        expect(screen.getByTestId('pending-schedule')).toHaveTextContent('{"type":"absolute","ms":1234}')
    })

    it('waits for delayed accepted-send clear when the mutation error arrives first', async () => {
        const controls = renderComposer()
        send()
        setError(controls, fail(1))

        expect(input()).toHaveValue('')
        expect(screen.getByTestId('pending-schedule')).toHaveTextContent('{"type":"absolute","ms":1234}')

        acceptAndClearSchedule(controls)

        await waitFor(() => expect(input()).toHaveValue('failed text'))
        expect(screen.getByTestId('pending-schedule')).toHaveTextContent('{"type":"absolute","ms":1234}')
    })

    it('restores after a keyed composer remount when no new draft interaction occurs', async () => {
        const controls = renderComposer()
        send()
        acceptAndClearSchedule(controls)
        act(() => controls.current!.remount())
        setError(controls, fail(1))

        await waitFor(() => expect(input()).toHaveValue('failed text'))
        expect(screen.getByTestId('pending-schedule')).toHaveTextContent('{"type":"absolute","ms":1234}')
    })

    it('clears an untouched remounted send draft after a successful settlement', async () => {
        const controls = renderComposer('submitted text', null)
        send()
        act(() => controls.current!.acceptSend())
        act(() => controls.current!.remount())
        act(() => controls.current!.programmaticSetText('submitted text'))

        act(() => controls.current!.settleSend())

        await waitFor(() => expect(input()).toHaveValue(''))
        fireEvent.change(input(), { target: { value: 'new draft after send' } })
        expect(input()).toHaveValue('new draft after send')
    })

    it('preserves abort-restored text when a delayed send succeeds', async () => {
        const controls = renderComposer('foo', null)
        send()

        act(() => controls.current!.acceptSend())
        act(() => controls.current!.abortRestore('foo'))

        await waitFor(() => expect(input()).toHaveValue('foo'))

        act(() => controls.current!.settleSend())

        await waitFor(() => expect(input()).toHaveValue('foo'))
        expect(mockClearDraftsAfterSend).not.toHaveBeenCalled()
    })

    it('clears the visible submitted text before the attachment read finishes', async () => {
        const controls = renderComposer('foo', null)
        send()
        act(() => controls.current!.acceptSend())
        let finishHydration!: () => void
        runtime.pendingHydration = new Promise<void>(resolve => { finishHydration = resolve })
        try {
            act(() => controls.current!.remount())
            act(() => controls.current!.programmaticSetText('foo'))
            await waitFor(() => expect(input()).toHaveValue('foo'))
            act(() => controls.current!.settleSend())
            await waitFor(() => expect(input()).toHaveValue(''))
            expect(mockClearDraftsAfterSend).not.toHaveBeenCalled()
            await act(async () => finishHydration())
            await waitFor(() => expect(mockClearDraftsAfterSend).toHaveBeenCalledWith('session-a', null, 'foo'))
        } finally {
            runtime.pendingHydration = null
            finishHydration()
        }
    })

    it('clears submitted text when a simultaneous abort recovery is rejected', async () => {
        const controls = renderComposer('foo', null)
        send()
        act(() => controls.current!.acceptSend())
        act(() => controls.current!.remount())
        act(() => controls.current!.programmaticSetText('foo'))
        await waitFor(() => expect(input()).toHaveValue('foo'))

        act(() => {
            controls.current!.abortRestore('foo')
            controls.current!.settleSend()
        })

        await waitFor(() => expect(input()).toHaveValue(''))
        expect(mockClearDraftsAfterSend).toHaveBeenCalledWith('session-a', null, 'foo')
    })

    it('clears an untouched remounted send draft with surrounding whitespace', async () => {
        const controls = renderComposer(' foo\n', null)
        send()
        act(() => controls.current!.acceptSend())
        act(() => controls.current!.remount())
        act(() => controls.current!.programmaticSetText(' foo\n'))

        act(() => controls.current!.settleSend())

        await waitFor(() => expect(input()).toHaveValue(''))
        expect(mockClearDraftsAfterSend).toHaveBeenCalledWith('session-a', null, ' foo\n')
    })

    it('clears a remounted draft from the original user submission after success', async () => {
        const controls = renderComposer('submitted text', null)
        fireEvent.change(input(), { target: { value: 'submitted text' } })
        send()
        act(() => controls.current!.acceptSend())
        act(() => controls.current!.remount())
        act(() => controls.current!.programmaticSetText('submitted text'))

        act(() => controls.current!.settleSend())

        await waitFor(() => expect(input()).toHaveValue(''))
    })

    it('preserves a new user draft typed during a remounted send', async () => {
        const controls = renderComposer('submitted text', null)
        send()
        act(() => controls.current!.acceptSend())
        act(() => controls.current!.remount())
        fireEvent.change(input(), { target: { value: 'new draft while pending' } })

        act(() => controls.current!.settleSend())

        await waitFor(() => expect(input()).toHaveValue('new draft while pending'))
    })

    it('preserves a different remounted draft after a successful settlement', async () => {
        const controls = renderComposer('submitted text', null)
        send()
        act(() => controls.current!.acceptSend())
        act(() => controls.current!.remount())
        act(() => controls.current!.programmaticSetText('replacement draft'))

        act(() => controls.current!.settleSend())

        await waitFor(() => expect(input()).toHaveValue('replacement draft'))
    })

    it('preserves a same-text programmatic replacement during an accepted send', async () => {
        const controls = renderComposer('foo', null)
        send()

        act(() => controls.current!.acceptSend())
        act(() => controls.current!.queuedEditSetText('foo'))
        act(() => controls.current!.settleSend())

        await waitFor(() => expect(input()).toHaveValue('foo'))
    })

    it('preserves a same-text queued edit after the composer remounts', async () => {
        const controls = renderComposer('foo', null)
        send()

        act(() => controls.current!.acceptSend())
        act(() => controls.current!.remount())
        act(() => controls.current!.queuedEditSetText('foo'))
        act(() => controls.current!.settleSend())

        await waitFor(() => expect(input()).toHaveValue('foo'))
        expect(mockClearDraftsAfterSend).not.toHaveBeenCalled()

        act(() => controls.current!.remount())
        await waitFor(() => expect(input()).toHaveValue('foo'))
    })

    it('preserves a same-text user draft after a keyed remount', async () => {
        const controls = renderComposer('foo', null)
        send()

        act(() => controls.current!.acceptSend())
        act(() => controls.current!.remount())
        fireEvent.change(input(), { target: { value: 'foo' } })
        act(() => controls.current!.settleSend())

        await waitFor(() => expect(input()).toHaveValue('foo'))
        expect(mockClearDraftsAfterSend).not.toHaveBeenCalled()
    })

    it('clears stale text restored by a same-session resume', async () => {
        const controls = renderComposer('foo', null, false, 'session-a', false)
        send()

        act(() => controls.current!.acceptSend())
        act(() => controls.current!.resumeSameSession())
        act(() => controls.current!.settleSend())

        await waitFor(() => expect(input()).toHaveValue(''))
        await waitFor(() => expect(runtime.snapshot.composer.attachments).toHaveLength(0))
        expect(mockClearDraftsAfterSend).toHaveBeenCalledWith('session-a', null, 'foo', [])
    })

    it('preserves a same-text edit made before resumed acceptance is published', async () => {
        const controls = renderComposer('foo', null)
        act(() => controls.current!.programmaticSetText(''))
        fireEvent.change(input(), { target: { value: 'foo' } })

        act(() => controls.current!.acceptSend())
        act(() => controls.current!.settleSend())

        await waitFor(() => expect(input()).toHaveValue('foo'))
        expect(mockClearDraftsAfterSend).not.toHaveBeenCalled()
    })

    it('preserves a matching draft when an attachment is added after the send', async () => {
        const controls = renderComposer('foo', null)
        send()

        act(() => controls.current!.acceptSend())
        act(() => controls.current!.programmaticSetText('foo'))
        act(() => controls.current!.addAttachment())
        act(() => controls.current!.settleSend())

        await waitFor(() => expect(input()).toHaveValue('foo'))
        expect(mockClearDraftsAfterSend).not.toHaveBeenCalled()
    })

    it('preserves a same-text dictation draft after a remount', async () => {
        const controls = renderComposer('foo', null)
        send()

        act(() => controls.current!.acceptSend())
        act(() => controls.current!.remount())
        act(() => controls.current!.dictationSetText('foo'))
        act(() => controls.current!.settleSend())

        await waitFor(() => expect(input()).toHaveValue('foo'))
        expect(mockClearDraftsAfterSend).not.toHaveBeenCalled()
    })

    it('clears sent attachments restored by draft hydration after a remount', async () => {
        const controls = renderComposer('foo', null)
        send()

        act(() => controls.current!.acceptSend())
        act(() => controls.current!.remount())
        act(() => controls.current!.hydrateSubmittedAttachment())
        act(() => controls.current!.settleSend())

        await waitFor(() => expect(input()).toHaveValue(''))
        expect(mockClearDraftsAfterSend).toHaveBeenCalledWith('session-a', null, 'foo')
    })

    it('preserves a reordered restored attachment draft after a remount', async () => {
        const controls = renderComposer('foo', null)
        send()

        act(() => controls.current!.acceptSend())
        act(() => controls.current!.remount())
        act(() => controls.current!.hydrateReorderableAttachments())
        act(() => controls.current!.reorderAttachments())
        expect(getComposerDraftRevision('session-a')).toBe(1)
        act(() => controls.current!.settleSend())

        await waitFor(() => expect(input()).toHaveValue('foo'))
        expect(mockClearDraftsAfterSend).not.toHaveBeenCalled()
    })

    it('preserves a same-text schedule change after a remount', async () => {
        const controls = renderComposer('foo', null)
        send()

        act(() => controls.current!.acceptSend())
        act(() => controls.current!.remount())
        act(() => controls.current!.programmaticSetText('foo'))
        fireEvent.click(screen.getByRole('button', { name: 'select schedule' }))
        act(() => controls.current!.settleSend())

        await waitFor(() => expect(input()).toHaveValue('foo'))
        expect(mockClearDraftsAfterSend).not.toHaveBeenCalled()
    })

    it('preserves a same-text draft after removing a hydrated attachment', async () => {
        const controls = renderComposer('foo', null)
        send()

        act(() => controls.current!.acceptSend())
        act(() => controls.current!.remount())
        act(() => controls.current!.hydrateSubmittedAttachment())
        act(() => controls.current!.programmaticSetText('foo'))
        act(() => controls.current!.removeAttachments())
        act(() => controls.current!.settleSend())

        await waitFor(() => expect(input()).toHaveValue('foo'))
        expect(mockClearDraftsAfterSend).not.toHaveBeenCalled()
    })

    it('preserves a same-text scratchlist promotion after a remount', async () => {
        const controls = renderComposer('foo', null)
        send()

        act(() => controls.current!.acceptSend())
        act(() => controls.current!.remount())
        act(() => controls.current!.scratchlistPromoteSetText('foo'))
        act(() => controls.current!.settleSend())

        await waitFor(() => expect(input()).toHaveValue('foo'))
        expect(mockClearDraftsAfterSend).not.toHaveBeenCalled()
    })

    it('preserves a matching draft when a retry settles without composer acceptance', async () => {
        const controls = renderComposer('foo', null)

        act(() => controls.current!.settleRetrySend())

        await waitFor(() => expect(input()).toHaveValue('foo'))
    })

    it('clears the matching draft in the resolved target session after success', async () => {
        // The target session id models an inactive-session resume that retargets
        // the accepted send from its original route to this composer.
        const controls = renderComposer('foo', null, false, 'session-resolved')
        send()

        act(() => controls.current!.acceptSend())
        act(() => controls.current!.settleSend())

        await waitFor(() => expect(input()).toHaveValue(''))
        expect(mockClearDraftsAfterSend).toHaveBeenCalledWith('session-resolved', null, 'foo', [])
    })

    it('preserves an unsent attachment hydrated from storage after sending restored text', async () => {
        runtime.useRealDraftLifecycle = true
        const sessionId = 'session-delayed-attachment-hydration'
        saveDraft(sessionId, 'restored text')
        saveDraftAttachments(sessionId, [{
            id: 'unsent-attachment',
            file: new File(['image-bytes'], 'unsent.png', { type: 'image/png' }),
            path: '/tmp/unsent.png',
        }])
        const storedFiles = await getDraftAttachments(sessionId)
        let resolveAttachmentHydration: (() => void) | undefined
        const getDraftAttachmentsSpy = vi
            .spyOn(composerAttachmentDrafts, 'getDraftAttachments')
            .mockImplementation(() => new Promise<File[]>((resolve) => {
                resolveAttachmentHydration = () => resolve(storedFiles)
            }))

        try {
            const controls = renderComposer('', null, false, sessionId)

            await waitFor(() => expect(input()).toHaveValue('restored text'))
            expect(runtime.snapshot.composer.attachments).toEqual([])

            send()
            act(() => controls.current!.acceptSend())
            expect(input()).toHaveValue('')

            await act(async () => {
                resolveAttachmentHydration?.()
            })
            await waitFor(() => expect(runtime.snapshot.composer.attachments).toEqual([
                expect.objectContaining({ id: 'unsent-attachment', path: '/tmp/unsent.png' }),
            ]))

            getDraftAttachmentsSpy.mockRestore()
            act(() => controls.current!.settleSend())

            await waitFor(() => expect(mockClearDraftsAfterSend).toHaveBeenCalledWith(
                sessionId,
                null,
                '',
                [],
            ))
            expect(input()).toHaveValue('')
            expect(runtime.snapshot.composer.attachments).toEqual([
                expect.objectContaining({ id: 'unsent-attachment', path: '/tmp/unsent.png' }),
            ])
            expect(getDraft(sessionId)).toBe('')
            const remainingAttachments = await getDraftAttachments(sessionId)
            expect(remainingAttachments).toHaveLength(1)
            expect(getRestoredUploadMetadata(remainingAttachments[0])?.id).toBe('unsent-attachment')
        } finally {
            getDraftAttachmentsSpy.mockRestore()
            runtime.useRealDraftLifecycle = false
            clearDraft(sessionId)
            clearDraftAttachments(sessionId)
        }
    })

    it('preserves a newer queued edit while removing only the sent attachment on remount', async () => {
        const controls = renderComposer('submitted', null)
        act(() => controls.current!.addAttachment())
        send()
        act(() => controls.current!.acceptSend(['new-attachment']))
        act(() => controls.current!.remount())
        act(() => {
            controls.current!.hydrateSubmittedAttachment()
            runtime.restoredAttachmentIds?.(['keep-attachment'])
            runtime.setSnapshot!(current => ({
                ...current, composer: { ...current.composer, attachments: [
                    ...current.composer.attachments, { id: 'keep-attachment', status: { type: 'complete' } },
                ] },
            }))
            controls.current!.queuedEditSetText('New queued edit')
        })
        act(() => controls.current!.settleSend())
        await waitFor(() => expect(runtime.snapshot.composer.attachments.map(item => item.id)).toEqual(['keep-attachment']))
        expect(input()).toHaveValue('New queued edit')
        expect(mockClearDraftsAfterSend).toHaveBeenCalledWith('session-a', null, 'submitted', ['new-attachment'], true)
    })

    it('cleans chips from the second success while the first attempt still waits for hydration', async () => {
        const controls = renderComposer('draft', null)
        const sessionId = 'session-a'
        let finishHydration!: () => void
        runtime.pendingHydration = new Promise<void>(resolve => { finishHydration = resolve })
        try {
            act(() => controls.current!.remount())
            act(() => {
                for (const attemptId of ['first', 'second']) {
                    recordPendingComposerSend({ sessionId, attemptId, text: '', attachmentIds: [attemptId],
                        draftRevision: 0, programmaticEditRevision: 0 })
                    publishComposerSendSettlement({ sessionId, attemptId, text: '', status: 'success', source: 'send' })
                }
                runtime.restoredAttachmentIds?.(['second'])
                runtime.setSnapshot!(current => ({
                    ...current, composer: { ...current.composer, attachments: [{ id: 'second', status: { type: 'complete' } }] },
                }))
            })
            await waitFor(() => expect(runtime.snapshot.composer.attachments).toEqual([]))
            expect(input()).toHaveValue('draft')
        } finally {
            runtime.pendingHydration = null
            await act(async () => {
                for (const id of ['first', 'second']) {
                    consumePendingComposerSend(sessionId, id)
                    consumeComposerSendSettlement(sessionId, id)
                }
                finishHydration()
            })
        }
    })

    it('clears a later successful draft while an earlier success still waits for attachment hydration', async () => {
        const controls = renderComposer('Second submitted text', null)
        const sessionId = 'session-a'
        let finishHydration!: () => void
        runtime.pendingHydration = new Promise<void>(resolve => { finishHydration = resolve })
        try {
            act(() => controls.current!.remount())
            act(() => {
                for (const [attemptId, text] of [['first', 'First submitted text'], ['second', 'Second submitted text']]) {
                    recordPendingComposerSend({ sessionId, attemptId, text, attachmentIds: [attemptId],
                        draftRevision: 0, programmaticEditRevision: 0 })
                    publishComposerSendSettlement({ sessionId, attemptId, text, status: 'success', source: 'send' })
                }
                runtime.restoredAttachmentIds?.(['second'])
                runtime.setSnapshot!(current => ({
                    ...current, composer: { ...current.composer, attachments: [{ id: 'second', status: { type: 'complete' } }] },
                }))
            })
            await waitFor(() => expect(runtime.snapshot.composer.attachments).toEqual([]))
            await waitFor(() => expect(input()).toHaveValue(''))
            expect(getPendingComposerSend(sessionId, 'first')).not.toBeNull()
        } finally {
            runtime.pendingHydration = null
            await act(async () => {
                for (const id of ['first', 'second']) {
                    consumePendingComposerSend(sessionId, id)
                    consumeComposerSendSettlement(sessionId, id)
                }
                finishHydration()
            })
        }
    })

    it('cleans an earlier attempt chip that hydrates after a second submission', async () => {
        const controls = renderComposer('old text', null)
        send()
        act(() => {
            recordPendingComposerSend({ sessionId: 'session-a', attemptId: 'attempt-1', text: 'old text',
                attachmentIds: ['new-attachment'], draftRevision: 0, programmaticEditRevision: 0 })
            recordPendingComposerSend({ sessionId: 'session-a', attemptId: 'attempt-2', text: 'second text',
                attachmentIds: [], draftRevision: 0, programmaticEditRevision: 0 })
        })
        let finishHydration!: () => void
        runtime.pendingHydration = new Promise<void>(resolve => { finishHydration = resolve })
        try {
            act(() => controls.current!.remount())
            act(() => {
                controls.current!.queuedEditSetText('A newer draft')
                controls.current!.settleSend()
            })
            act(() => controls.current!.hydrateSubmittedAttachment())
            await waitFor(() => expect(runtime.snapshot.composer.attachments).toEqual([]))
            expect(input()).toHaveValue('A newer draft')
            await act(async () => finishHydration())
            expect(mockClearDraftsAfterSend).toHaveBeenCalledWith('session-a', null, 'old text', ['new-attachment'], true)
        } finally {
            runtime.pendingHydration = null
            finishHydration()
            consumePendingComposerSend('session-a', 'attempt-1')
            consumePendingComposerSend('session-a', 'attempt-2')
        }
    })

    it('removes a restored sent chip while a different attachment is still hydrating', async () => {
        const controls = renderComposer('', null)
        act(() => controls.current!.addAttachment())
        send()
        act(() => controls.current!.acceptSend(['new-attachment']))
        let finishHydration!: () => void
        runtime.pendingHydration = new Promise<void>(resolve => { finishHydration = resolve })
        try {
            act(() => controls.current!.remount())
            act(() => controls.current!.hydrateSubmittedAttachment())
            act(() => controls.current!.settleSend())
            await waitFor(() => expect(runtime.snapshot.composer.attachments).toEqual([]))
            expect(mockClearDraftsAfterSend).not.toHaveBeenCalled()
            act(() => {
                runtime.restoredAttachmentIds?.(['later-unsent'])
                runtime.setSnapshot!(current => ({
                    ...current, composer: {
                        ...current.composer, attachments: [{ id: 'later-unsent', status: { type: 'complete' } }],
                    },
                }))
            })
            await act(async () => finishHydration())
            expect(runtime.snapshot.composer.attachments.map(attachment => attachment.id)).toEqual(['later-unsent'])
            expect(mockClearDraftsAfterSend).toHaveBeenCalledWith('session-a', null, '', ['new-attachment'])
        } finally {
            runtime.pendingHydration = null
            finishHydration()
        }
    })

    it('does not cancel an in-flight preview when all visible attachments were sent', async () => {
        const controls = renderComposer('foo', null)
        act(() => controls.current!.addAttachment())
        send()
        act(() => controls.current!.acceptSend())
        act(() => controls.current!.hydrateSubmittedAttachment())
        const cancelPreview = vi.fn()
        runtime.cancelPendingPreview = cancelPreview
        try {
            act(() => controls.current!.settleSend())
            await waitFor(() => expect(runtime.snapshot.composer.attachments).toEqual([]))
            expect(cancelPreview).not.toHaveBeenCalled()
        } finally {
            runtime.cancelPendingPreview = null
        }
    })

    it('removes only submitted attachments when an unsent attachment hydrates before settlement', async () => {
        const controls = renderComposer('foo', null)
        act(() => controls.current!.addAttachment())
        send()

        act(() => controls.current!.acceptSend())
        act(() => {
            runtime.restoredAttachmentIds?.(['new-attachment', 'unsent-attachment'])
            runtime.setSnapshot!((current) => ({
                ...current,
                composer: {
                    ...current.composer,
                    attachments: [
                        { id: 'new-attachment', status: { type: 'complete' } },
                        { id: 'unsent-attachment', status: { type: 'complete' } },
                    ],
                },
            }))
        })
        act(() => controls.current!.settleSend())

        await waitFor(() => expect(runtime.snapshot.composer.attachments).toEqual([
            { id: 'unsent-attachment', status: { type: 'complete' } },
        ]))
        expect(mockClearDraftsAfterSend).toHaveBeenCalledWith(
            'session-a',
            null,
            'foo',
            ['new-attachment'],
        )
    })

    it('preserves a later same-text draft after success and a session remount', async () => {
        const controls = renderComposer('foo', null)
        fireEvent.change(input(), { target: { value: 'foo' } })
        send()

        act(() => controls.current!.acceptSend())
        act(() => controls.current!.settleSend())

        await waitFor(() => expect(input()).toHaveValue(''))

        fireEvent.change(input(), { target: { value: 'foo' } })
        act(() => controls.current!.remount())

        await waitFor(() => expect(input()).toHaveValue('foo'))
    })

    it('preserves same-text drafts created from file and terminal routes before a send settlement is consumed on remount', async () => {
        runtime.useRealDraftLifecycle = true
        const fileSessionId = 'session-file-route-draft'
        const terminalSessionId = 'session-terminal-route-draft'
        const terminalExcerpt = { kind: 'selection' as const, text: 'npm test' }
        const terminalText = '### Terminal selection\n\n```text\nnpm test\n```'

        try {
            const fileControls = renderComposer('`src/foo.ts`', null, false, fileSessionId)
            await waitFor(() => expect(input()).toHaveValue('`src/foo.ts`'))
            send()
            act(() => fileControls.current!.acceptSend())

            act(() => {
                fileControls.current!.remount()
                appendFileReferenceToComposerDraft(fileSessionId, 'src/foo.ts')
                fileControls.current!.settleSend()
            })

            await waitFor(() => expect(input()).toHaveValue('`src/foo.ts`'))
            expect(getDraft(fileSessionId)).toBe('`src/foo.ts`')
            cleanup()

            const terminalControls = renderComposer(terminalText, null, false, terminalSessionId)
            await waitFor(() => expect(input()).toHaveValue(terminalText))
            send()
            act(() => terminalControls.current!.acceptSend())

            act(() => {
                terminalControls.current!.remount()
                appendTerminalExcerptToComposerDraft(terminalSessionId, terminalExcerpt)
                terminalControls.current!.settleSend()
            })

            await waitFor(() => expect(input()).toHaveValue(terminalText))
            expect(getDraft(terminalSessionId)).toBe(terminalText)
        } finally {
            runtime.useRealDraftLifecycle = false
            clearDraft(fileSessionId)
            clearDraft(terminalSessionId)
        }
    })

    it('does not implicitly restore after a keyed remount receives a new draft interaction', async () => {
        const controls = renderComposer()
        send()
        acceptAndClearSchedule(controls)
        act(() => controls.current!.remount())
        fireEvent.change(input(), { target: { value: 'new session draft' } })
        setError(controls, fail(1))

        await waitFor(() => expect(input()).toHaveValue('new session draft'))
        expect(screen.getByTestId('pending-schedule')).toHaveTextContent('null')
    })

    it('clears a safely restored error after a programmatic text replacement so a remount preserves the replacement', async () => {
        const controls = renderComposer()
        send()
        acceptAndClearSchedule(controls)
        setError(controls, fail(1))
        await waitFor(() => expect(input()).toHaveValue('failed text'))
        expect(screen.getByTestId('composer-send-error')).toBeTruthy()

        act(() => controls.current!.programmaticSetText('queued replacement'))

        await waitFor(() => expect(screen.queryByTestId('composer-send-error')).toBeNull())
        expect(input()).toHaveValue('queued replacement')

        act(() => controls.current!.remount())
        expect(input()).toHaveValue('queued replacement')
        expect(screen.queryByTestId('composer-send-error')).toBeNull()
    })

    it('clears a safely restored error after a programmatic attachment replacement', async () => {
        const controls = renderComposer()
        send()
        acceptAndClearSchedule(controls)
        setError(controls, fail(1))
        await waitFor(() => expect(input()).toHaveValue('failed text'))

        act(() => controls.current!.addAttachment())

        await waitFor(() => expect(screen.queryByTestId('composer-send-error')).toBeNull())
    })

    it('keeps the restored error through a direct retry clear, then evaluates a new error id', async () => {
        const controls = renderComposer()
        send()
        acceptAndClearSchedule(controls)
        setError(controls, fail(1))
        await waitFor(() => expect(input()).toHaveValue('failed text'))
        const clearCallsBeforeRetry = controls.current!.getClearErrorCalls()

        send()

        await waitFor(() => expect(input()).toHaveValue(''))
        expect(screen.getByTestId('composer-send-error')).toBeTruthy()
        expect(controls.current!.getClearErrorCalls()).toBe(clearCallsBeforeRetry)

        // Simulates the A -> B -> A keyed remount during the retry. The route
        // keeps the old alert visible but marks it restore-suppressed.
        act(() => controls.current!.remount())
        expect(input()).toHaveValue('')
        expect(screen.getByTestId('composer-send-error')).toBeTruthy()

        // A route success clears the retained alert without restoring text.
        act(() => controls.current!.setError(null))
        expect(screen.queryByTestId('composer-send-error')).toBeNull()
        expect(input()).toHaveValue('')

        // A later failed retry is a new, unsuppressed id and restores normally.
        acceptAndClearSchedule(controls)
        setError(controls, fail(2, 'retry failed', 5678))

        await waitFor(() => expect(input()).toHaveValue('retry failed'))
        expect(screen.getByTestId('pending-schedule')).toHaveTextContent('{"type":"absolute","ms":5678}')
    })

    it('keeps a new text draft and does not restore the old schedule', async () => {
        const controls = renderComposer()
        send()
        acceptAndClearSchedule(controls)
        fireEvent.change(input(), { target: { value: 'new draft' } })
        setError(controls, fail(1))

        await waitFor(() => expect(input()).toHaveValue('new draft'))
        expect(screen.getByTestId('pending-schedule')).toHaveTextContent('null')
    })

    it('does not restore after a user types then deletes back to empty', async () => {
        const controls = renderComposer()
        send()
        acceptAndClearSchedule(controls)
        fireEvent.change(input(), { target: { value: 'replacement' } })
        fireEvent.change(input(), { target: { value: '' } })
        setError(controls, fail(1))

        await waitFor(() => expect(input()).toHaveValue(''))
        expect(screen.getByTestId('pending-schedule')).toHaveTextContent('null')
    })

    it('does not restore after a new attachment is added then removed', async () => {
        const controls = renderComposer()
        send()
        acceptAndClearSchedule(controls)
        act(() => controls.current!.addAttachment())
        act(() => controls.current!.removeAttachments())
        setError(controls, fail(1))

        await waitFor(() => expect(input()).toHaveValue(''))
        expect(screen.getByTestId('pending-schedule')).toHaveTextContent('null')
    })

    it('handles an attachments-only failed send without restoring text or a schedule', async () => {
        const controls = renderComposer('', null)
        act(() => controls.current!.addAttachment())
        send()
        setError(controls, fail(1, '', null))

        await waitFor(() => expect(input()).toHaveValue(''))
        expect(screen.getByTestId('pending-schedule')).toHaveTextContent('null')
    })

    it('does not restore after the user selects then clears a new schedule', async () => {
        const controls = renderComposer()
        send()
        acceptAndClearSchedule(controls)
        fireEvent.click(screen.getByRole('button', { name: 'select schedule' }))
        fireEvent.click(screen.getByRole('button', { name: 'clear schedule' }))
        setError(controls, fail(1))

        await waitFor(() => expect(input()).toHaveValue(''))
        expect(screen.getByTestId('pending-schedule')).toHaveTextContent('null')
    })

    it('evaluates a later error id against a new send instead of deduping matching text', async () => {
        const controls = renderComposer()
        send()
        acceptAndClearSchedule(controls)
        setError(controls, fail(1, 'same text', 1234))
        await waitFor(() => expect(input()).toHaveValue('same text'))

        send()
        acceptAndClearSchedule(controls)
        setError(controls, fail(2, 'same text', 5678))

        await waitFor(() => expect(input()).toHaveValue('same text'))
        expect(screen.getByTestId('pending-schedule')).toHaveTextContent('{"type":"absolute","ms":5678}')
    })

    it('restores text alone for an immediate failed send', async () => {
        const controls = renderComposer('immediate', null)
        send()
        setError(controls, fail(1, 'immediate', null))

        await waitFor(() => expect(input()).toHaveValue('immediate'))
        expect(screen.getByTestId('pending-schedule')).toHaveTextContent('null')
    })
})

describe('HappyComposer send intent gestures', () => {
    afterEach(() => {
        cleanup()
        runtime.pendingSendIntentRef = null
        runtime.sentIntents = []
    })

    it('ignores Alt/Option+Enter (the old explicit-queue gesture) entirely', () => {
        renderComposer('follow-up', null, true)

        fireEvent.keyDown(input(), { key: 'Enter', altKey: true })

        // Every send now queues by default (issue #1466); the Alt+Enter
        // gesture was removed with the Pi automatic steer.
        expect(runtime.sentIntents).toEqual([])
        expect(runtime.pendingSendIntentRef?.current).toBe('default')
    })

    it('uses default intent for the configured normal Enter send', () => {
        renderComposer('ordinary send', null, true)

        fireEvent.keyDown(input(), { key: 'Enter' })

        expect(runtime.sentIntents).toEqual(['default'])
        expect(runtime.pendingSendIntentRef?.current).toBe('default')
    })

    it('sends with Alt+S regardless of the configured Enter behavior', () => {
        renderComposer('shortcut send', null, true, 'newline')

        fireEvent.keyDown(input(), { key: 's', code: 'KeyS', altKey: true })

        expect(runtime.sentIntents).toEqual(['default'])
        expect(runtime.pendingSendIntentRef?.current).toBe('default')
    })

    it('matches the logical S key across keyboard layouts', () => {
        renderComposer('shortcut send', null, true)

        fireEvent.keyDown(input(), { key: 's', code: 'KeyO', altKey: true })

        expect(runtime.sentIntents).toEqual(['default'])
        expect(runtime.pendingSendIntentRef?.current).toBe('default')
    })

    it('does not send Alt+S while an IME composition is active', () => {
        renderComposer('shortcut send', null, true)

        fireEvent.keyDown(input(), { key: 's', code: 'KeyS', altKey: true, isComposing: true })

        expect(runtime.sentIntents).toEqual([])
        expect(runtime.pendingSendIntentRef?.current).toBe('default')
    })

    it('does not treat modified Alt+S combinations as the send shortcut', () => {
        renderComposer('shortcut send', null, true)

        fireEvent.keyDown(input(), { key: 's', code: 'KeyS', altKey: true, shiftKey: true })

        expect(runtime.sentIntents).toEqual([])
        expect(runtime.pendingSendIntentRef?.current).toBe('default')
    })

    it('preserves printable Option characters that share the physical S key', () => {
        renderComposer('shortcut send', null, true)

        fireEvent.keyDown(input(), { key: 'ß', code: 'KeyS', altKey: true })

        expect(runtime.sentIntents).toEqual([])
        expect(runtime.pendingSendIntentRef?.current).toBe('default')
    })

    it('consumes a restored queue retry mark before resetting the shared ref', () => {
        renderComposer('retry queue', null, true)
        runtime.pendingSendIntentRef!.current = 'queue'

        fireEvent.keyDown(input(), { key: 'Enter' })

        expect(runtime.sentIntents).toEqual(['queue'])
        expect(runtime.pendingSendIntentRef?.current).toBe('default')
    })

    it('keeps Alt/Option+Enter inert when Pi is idle or a schedule is active', () => {
        const idle = renderComposer('idle', null, false)
        fireEvent.keyDown(input(), { key: 'Enter', altKey: true })
        expect(runtime.sentIntents).toEqual([])
        expect(idle.current).not.toBeNull()

        cleanup()
        renderComposer('scheduled', { type: 'absolute', ms: 1234 }, true)
        fireEvent.keyDown(input(), { key: 'Enter', altKey: true })
        expect(runtime.sentIntents).toEqual([])
        expect(runtime.pendingSendIntentRef?.current).toBe('default')
    })
})


describe('HappyComposer Abort request settlement', () => {
    it.each(['success', 'failure'] as const)('allows a second Stop after %s without an idle render', async (outcome) => {
        let resolve!: () => void
        let reject!: (error: Error) => void
        const deferred = new Promise<void>((res, rej) => { resolve = res; reject = rej })
        const abort = vi.fn().mockImplementationOnce(() => deferred).mockResolvedValue(undefined)
        const api = { abortSession: abort } as unknown as ApiClient
        const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
        let settled: Promise<Error | null> | undefined
        function StopHarness() {
            const actions = useSessionActions(api, 'session-stop', 'opencode')
            runtime.cancelRun = () => {
                // assistant-ui cancelRun is void and observes its onCancel promise.
                settled = actions.abortSession().then(() => null, (error: Error) => error)
            }
            return <ComposerHarness initialText="" piRunning abortPending={actions.isAborting} controls={{ current: null }} />
        }
        render(<QueryClientProvider client={client}><StopHarness /></QueryClientProvider>)
        const stop = screen.getByRole('button', { name: 'Abort' })
        expect(stop).toBeEnabled()
        fireEvent.click(stop)
        await waitFor(() => expect(stop).toBeDisabled())
        expect(abort).toHaveBeenCalledExactlyOnceWith('session-stop')
        fireEvent.click(stop)
        expect(abort).toHaveBeenCalledTimes(1)
        const failure = new Error('Abort RPC failed')
        await act(async () => {
            if (outcome === 'success') resolve()
            else reject(failure)
            expect(await settled).toBe(outcome === 'success' ? null : failure)
        })
        await waitFor(() => expect(stop).toBeEnabled())
        expect(runtime.snapshot.thread.isRunning).toBe(true)
        fireEvent.click(stop)
        await waitFor(() => expect(abort).toHaveBeenCalledTimes(2))
        await act(async () => { expect(await settled).toBeNull() })
        client.clear()
    })
})

it('refreshes voice Send after empty attachment hydration completes', async () => {
    let hydrate: (() => void) | undefined
    runtime.pendingHydration = new Promise<void>(resolve => { hydrate = resolve })
    runtime.dictationEnabled = true
    runtime.dictation.stopAndSend.mockClear()
    runtime.dictation.toggle.mockClear()
    const resolveSessionIdForVoice = vi.fn(async () => ({ sessionId: 'voice-resumed', resumed: true }))
    try {
        runtime.snapshot = { composer: { text: '', attachments: [] }, thread: { isRunning: false, isDisabled: false } }
        runtime.setSnapshot = vi.fn()
        render(<I18nProvider><HappyComposer sessionId="voice-inactive" active={false} resolveSessionIdForVoice={resolveSessionIdForVoice} /></I18nProvider>)
        expect(screen.getByRole('button', { name: 'send' })).toHaveAttribute('data-direct-send', 'false')
        await act(async () => { hydrate?.() })
        expect(screen.getByRole('button', { name: 'send' })).toHaveAttribute('data-direct-send', 'true')
        send()
        await waitFor(() => expect(runtime.dictation.stopAndSend).toHaveBeenCalledWith('voice-inactive', '', 'queue', {
            resolveSessionId: resolveSessionIdForVoice,
            onSessionResolved: undefined,
        }))
        expect(runtime.dictation.toggle).not.toHaveBeenCalled()
    } finally {
        cleanup()
        runtime.pendingHydration = null
        runtime.dictationEnabled = false
        runtime.setSnapshot = null
    }
})
