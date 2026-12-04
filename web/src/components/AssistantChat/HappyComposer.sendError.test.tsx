import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ComponentProps, ReactNode, TextareaHTMLAttributes } from 'react'
import { useEffect, useRef, useState } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ApiClient } from '@/api/client'
import { useSessionActions } from '@/hooks/mutations/useSessionActions'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { DEFAULT_CHAT_SHORTCUTS } from '@/lib/chatShortcuts'
import { setChatShortcuts } from '@/hooks/useChatShortcuts'
import type { PendingSchedule } from '@/components/AssistantChat/ScheduleTimePicker'
import type { ComposerSendIntent } from '@/lib/messageDelivery'
import { HappyComposer, type ComposerSendError } from './HappyComposer'

/**
 * HappyComposer owns the recovery guard, while assistant-ui owns the live
 * composer store. This focused harness supplies the small subset of that
 * store necessary to exercise send → user interaction → delayed error races.
 */
type FakeAttachment = { id: string; status: { type: 'complete' } }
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
    pendingSendIntentRef: null as null | { current: ComposerSendIntent },
    sentIntents: [] as ComposerSendIntent[],
    modelChanges: [] as Array<{ provider: string; modelId: string } | string | null>,
    cancelRun: () => {},
    composerEnterBehavior: 'send' as 'send' | 'newline',
    pendingHydration: null as Promise<void> | null,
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
            send: () => {
                const intent = runtime.pendingSendIntentRef?.current ?? 'default'
                runtime.sentIntents.push(intent)
                if (runtime.pendingSendIntentRef) runtime.pendingSendIntentRef.current = 'default'
                runtime.setSnapshot!((current) => ({
                    ...current,
                    composer: { text: '', attachments: [] },
                }))
            },
            addAttachment: async () => {},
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
            Attachments: () => null,
        },
    }
})

vi.mock('@/lib/composerSegments', () => ({
    isRichComposerMentionsEnabled: () => false,
    resolveComposerPlaceholderKey: ({ showContinueHint }: { showContinueHint: boolean }) =>
        showContinueHint ? 'misc.typeMessage' : 'misc.typeAMessage',
}))
vi.mock('@/hooks/useComposerDraft', () => ({
    useComposerDraft: (sessionId: string | undefined) => {
        const [complete, setComplete] = useState(runtime.pendingHydration === null)
        useEffect(() => { void runtime.pendingHydration?.then(() => setComplete(true)) }, [])
        return { sessionId, complete, restoredAny: false, hasStoredAttachments: false }
    },
}))
vi.mock('@/hooks/useDictation', () => ({ useDictation: () => runtime.dictation }))
vi.mock('@/hooks/useVoiceInputPreferences', () => ({
    useVoiceInputPreferences: () => ({ voiceMode: runtime.dictationEnabled ? 'dictation' : 'conversation', provider: 'openai', transcriptionMode: 'standard' }),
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
    SortableComposerAttachments: () => null,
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
    setSending: (sending: boolean) => void
    setThreadDisabled: (disabled: boolean) => void
    getClearErrorCalls: () => number
}

function ComposerHarness(props: {
    initialText: string
    initialSchedule?: PendingSchedule | null
    piRunning?: boolean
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
    const [composerKey, setComposerKey] = useState('composer-a')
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
        removeAttachments: () => setSnapshot((current) => ({
            ...current,
            composer: { ...current.composer, attachments: [] },
        })),
        acceptAndClearSchedule: () => setSchedule(null),
        remount: () => setComposerKey((key) => key === 'composer-a' ? 'composer-b' : 'composer-a'),
        programmaticSetText: (text) => setSnapshot((current) => ({
            ...current,
            composer: { ...current.composer, text },
        })),
        setSending: setIsSending,
        setThreadDisabled: (disabled) => setSnapshot((current) => ({
            ...current,
            thread: { ...current.thread, isDisabled: disabled },
        })),
        getClearErrorCalls: () => clearErrorCallsRef.current,
    }

    return (
        <I18nProvider>
            <HappyComposer
                key={composerKey}
                sessionId={composerKey}
                disabled={isSending}
                isAborting={props.abortPending}
                pendingSchedule={schedule}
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
    composerEnterBehavior: 'send' | 'newline' = 'send',
    extra: { composerOverrides?: Partial<ComponentProps<typeof HappyComposer>> } = {},
) {
    const controls: { current: HarnessControls | null } = { current: null }
    runtime.sentIntents = []
    runtime.modelChanges = []
    runtime.composerEnterBehavior = composerEnterBehavior
    render(<ComposerHarness initialText={initialText} initialSchedule={initialSchedule} piRunning={piRunning} controls={controls} {...extra} />)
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

    it('tells whoever sent it when a new draft keeps the failed text from coming back, so the message is not lost with the error', async () => {
        const onSendErrorNotRestored = vi.fn()
        const controls = renderComposer('failed text', { type: 'absolute', ms: 1234 }, false, 'send', { composerOverrides: { onSendErrorNotRestored } })
        send()
        acceptAndClearSchedule(controls)
        fireEvent.change(input(), { target: { value: 'new draft' } })
        setError(controls, fail(1))

        await waitFor(() => expect(input()).toHaveValue('new draft'))
        await waitFor(() => expect(onSendErrorNotRestored).toHaveBeenCalledWith(fail(1)))
        // The error itself is dropped, as before: the draft is what the composer shows.
        expect(screen.queryByText('failed-1')).toBeNull()
    })

    it('says nothing of the kind when it takes the text back', async () => {
        const onSendErrorNotRestored = vi.fn()
        const controls = renderComposer('failed text', { type: 'absolute', ms: 1234 }, false, 'send', { composerOverrides: { onSendErrorNotRestored } })
        send()
        acceptAndClearSchedule(controls)
        setError(controls, fail(1))

        await waitFor(() => expect(input()).toHaveValue('failed text'))
        expect(onSendErrorNotRestored).not.toHaveBeenCalled()
    })

    it('and tells whoever sent it once it holds the text put back, so that the sender stops carrying the message', async () => {
        // Until it does, the sender keeps the message, as one that may have to be brought back as a
        // failed row should the page go before the composer has it.
        const onSendErrorRestored = vi.fn()
        const controls = renderComposer('failed text', { type: 'absolute', ms: 1234 }, false, 'send', { composerOverrides: { onSendErrorRestored } })
        send()
        acceptAndClearSchedule(controls)
        setError(controls, fail(1))

        await waitFor(() => expect(input()).toHaveValue('failed text'))
        await waitFor(() => expect(onSendErrorRestored).toHaveBeenCalledTimes(1))
        expect(onSendErrorRestored).toHaveBeenCalledWith(fail(1))
        // Once: later changes to the composer are not news of it.
        fireEvent.change(input(), { target: { value: 'failed text, edited' } })
        expect(onSendErrorRestored).toHaveBeenCalledTimes(1)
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

describe('HappyComposer with a full outbox', () => {
    it('keeps a message in the composer, and tells whoever listens, while the page already carries as many unsent sends as it keeps', async () => {
        // Another send could only be carried by letting the oldest unsent one go, which may be a
        // message the user has no other copy of: it is refused before the editor lets it go.
        const { forgetSend, rememberSend, resetSendOutbox } = await import('@/lib/sendOutbox')
        resetSendOutbox()
        try {
            for (let at = 0; at < 50; at++) {
                rememberSend({ sessionId: 'elsewhere', text: `still unsent ${at}`, localId: `kept-${at}`, createdAt: 1_000, deliveryMode: 'queue', live: true, draftWrites: [] })
            }
            const onSendRefused = vi.fn()
            renderComposer('', null, false, 'send', { composerOverrides: { onSendRefused } })
            fireEvent.change(input(), { target: { value: 'one more' } })
            send()
            expect(input()).toHaveValue('one more')
            expect(runtime.sentIntents).toEqual([])
            expect(onSendRefused).toHaveBeenCalledWith('outbox-full')
            // Nothing carried was let go of to make room.
            expect(JSON.parse(sessionStorage.getItem('hapi:send-outbox:v1') ?? '[]')).toHaveLength(50)
            // Once one of them has gone there is room again, and the send goes through.
            act(() => { forgetSend('elsewhere', 'kept-0') })
            send()
            expect(runtime.sentIntents).toEqual(['default'])
            expect(input()).toHaveValue('')
        } finally {
            resetSendOutbox()
        }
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
        await waitFor(() => expect(runtime.dictation.stopAndSend).toHaveBeenCalledWith('voice-inactive', '', undefined, {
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
