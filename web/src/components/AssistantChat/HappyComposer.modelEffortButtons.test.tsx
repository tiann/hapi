import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode, TextareaHTMLAttributes } from 'react'
import { useRef, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { buildCursorCatalogFromSources, buildCursorPickerState } from '@/lib/cursorPickerState'
import type { PendingSchedule } from '@/components/AssistantChat/ScheduleTimePicker'
import type { ComposerSendIntent } from '@/lib/messageDelivery'
import type { ComposerToolbarLayout } from '@/hooks/useComposerToolbarLayout'
import { HappyComposer } from './HappyComposer'

/**
 * Focused harness for the generic model/effort value buttons and the
 * settings-sheet section order. Reuses the assistant-ui mock strategy from
 * HappyComposer.sendError.test.tsx but keeps ComposerButtons unmocked so the
 * new value buttons are exercised for real.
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
    pendingSendIntentRef: { current: 'default' },
    sentIntents: [] as ComposerSendIntent[],
    narrowViewport: false,
    toolbarLayout: null as ComposerToolbarLayout | null,
    cancelRun: vi.fn(),
}))

vi.mock('@assistant-ui/react', async () => {
    const React = await import('react')
    return {
        useAui: () => ({
            composer: () => ({
                setText: (text: string) => {
                    runtime.setSnapshot!((current) => ({
                        ...current,
                        composer: { ...current.composer, text },
                    }))
                },
                send: () => {
                    const intent = runtime.pendingSendIntentRef?.current ?? 'default'
                    runtime.sentIntents.push(intent as ComposerSendIntent)
                    if (runtime.pendingSendIntentRef) runtime.pendingSendIntentRef.current = 'default'
                    runtime.setSnapshot!((current) => ({
                        ...current,
                        composer: { text: '', attachments: [] },
                    }))
                },
                addAttachment: async () => {},
            }),
            thread: () => ({ cancelRun: runtime.cancelRun }),
        }),
        useAuiState: (selector: (state: typeof runtime.snapshot) => unknown) => selector(runtime.snapshot),
        ComposerPrimitive: {
            Root: ({ children, onSubmit }: { children: ReactNode; onSubmit?: () => void }) => (
                <form onSubmit={onSubmit}>{children}</form>
            ),
            AddAttachment: ({ children }: { children: ReactNode }) => <>{children}</>,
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
                        }}
                    />
                ),
            ),
        },
    }
})
vi.mock('@/hooks/useComposerToolbarLayout', async () => {
    const actual = await import('@/hooks/useComposerToolbarLayout')
    return {
        ...actual,
        useComposerToolbarLayout: () => ({ layout: runtime.toolbarLayout ?? actual.DEFAULT_COMPOSER_TOOLBAR_LAYOUT }),
    }
})
vi.mock('@/hooks/useNarrowViewport', () => ({
    useNarrowViewport: () => runtime.narrowViewport,
}))
vi.mock('@/hooks/useComposerDraft', () => ({
    useComposerDraft: () => ({ sessionId: undefined, complete: true, restoredAny: false, hasStoredAttachments: false }),
}))
vi.mock('@/hooks/useComposerEnterBehavior', () => ({ useComposerEnterBehavior: () => ({ composerEnterBehavior: 'send' }) }))
vi.mock('@/hooks/usePlatform', () => ({ usePlatform: () => ({ haptic: { impact: () => {}, notification: () => {} }, isTouch: false }) }))
vi.mock('@/hooks/usePWAInstall', () => ({ usePWAInstall: () => ({ isStandalone: false, isIOS: false }) }))
vi.mock('@/hooks/useActiveWord', () => ({ useActiveWord: () => null }))
vi.mock('@/hooks/useActiveSuggestions', () => ({ useActiveSuggestions: () => [[], -1, () => {}, () => {}, () => {}] }))
vi.mock('@/components/ChatInput/Autocomplete', () => ({ Autocomplete: () => null }))
vi.mock('@/components/AssistantChat/StatusBar', () => ({ StatusBar: () => null }))

function renderComposer(agentFlavor: string, overrides: Partial<Parameters<typeof HappyComposer>[0]> = {}) {
    render(
        <I18nProvider>
            <HappyComposer
                sessionId="composer-test"
                disabled={false}
                agentFlavor={agentFlavor}
                model="claude-sonnet-4"
                effort="high"
                permissionMode="default"
                onModelChange={vi.fn()}
                onEffortChange={vi.fn()}
                onPermissionModeChange={vi.fn()}
                availableModelOptions={[{ value: 'claude-sonnet-4', label: 'Sonnet 4' }]}
                pendingSendIntentRef={runtime.pendingSendIntentRef as { current: ComposerSendIntent }}
                {...overrides}
            />
        </I18nProvider>
    )
}

describe('HappyComposer generic model/effort value buttons', () => {
    afterEach(() => {
        cleanup()
        vi.restoreAllMocks()
        vi.unstubAllGlobals()
        runtime.setSnapshot = null
        runtime.narrowViewport = false
        runtime.toolbarLayout = null
        runtime.snapshot.thread.isRunning = false
        runtime.cancelRun.mockClear()
        localStorage.removeItem('hapi.fue.v1.rich-composer-mentions')
        runtime.snapshot.thread.isDisabled = false
        runtime.sentIntents = []
    })

    it('shows model and effort value buttons for Claude on wide viewports', () => {
        renderComposer('claude')
        expect(screen.getByRole('button', { name: 'Sonnet 4' })).toBeTruthy()
        expect(screen.getByRole('button', { name: 'High' })).toBeTruthy()
        expect(screen.getByRole('button', { name: 'Settings' })).toBeTruthy()
    })

    it('shows the AGY model family and its available effort as separate controls', () => {
        const onEffortChange = vi.fn()
        renderComposer('agy', {
            model: 'gemini-4-argon', effort: 'medium',
            availableModelOptions: [{ value: 'gemini-4-argon', label: 'Gemini 4 Argon' }],
            availableEffortOptions: [{ value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }],
            onEffortChange,
        })
        expect(screen.getByRole('button', { name: 'Gemini 4 Argon' })).toBeTruthy()
        fireEvent.click(screen.getByRole('button', { name: 'Medium' }))
        expect(screen.queryByRole('button', { name: 'Low' })).toBeNull()
        fireEvent.click(screen.getByRole('button', { name: 'High' }))
        expect(onEffortChange).toHaveBeenCalledWith('high')
    })

    it('hides effort for a fixed AGY model even if a stale effort is stored', () => {
        renderComposer('agy', {
            model: 'gpt-oss-120b-medium', effort: 'high',
            availableModelOptions: [{ value: 'gpt-oss-120b-medium', label: 'GPT-OSS 120B (Medium)' }],
            availableEffortOptions: [],
        })
        expect(screen.getByRole('button', { name: 'GPT-OSS 120B (Medium)' })).toBeTruthy()
        expect(screen.queryByRole('button', { name: 'High' })).toBeNull()
        fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
        expect(screen.queryByText('Effort')).toBeNull()
    })

    it.each(['Sonnet 4', 'Settings'])('focuses search on keyboard activation of %s and returns on Escape', label => {
        localStorage.setItem('hapi.fue.v1.rich-composer-mentions', '1')
        renderComposer('claude')
        const trigger = screen.getByRole('button', { name: label })
        trigger.focus()
        fireEvent.click(trigger, { detail: 0 })
        const input = screen.getByRole('searchbox')
        expect(input).toHaveFocus()
        fireEvent.keyDown(input, { key: 'Escape' })
        expect(trigger).toHaveFocus()
    })

    it('filters the sheet by ID without sending the draft or changing the model on Enter', () => {
        const onModelChange = vi.fn()
        renderComposer('claude', {
            model: 'opus',
            availableModelOptions: [
                { value: 'opus', label: 'Opus' },
                { value: 'old-a', label: 'Earlier A', group: 'Other models' },
                { value: 'old-b', label: 'Earlier B', group: 'Other models' },
            ],
            onModelChange,
        })
        fireEvent.click(screen.getByRole('button', { name: 'Opus' }))
        const search = screen.getByRole('searchbox')
        fireEvent.change(search, { target: { value: 'missing' } })
        expect(screen.getByText('No matching models')).toHaveAttribute('role', 'status')
        expect(screen.queryByText('Other models')).toBeNull()
        fireEvent.change(search, { target: { value: '' } })
        expect(screen.getByRole('button', { name: 'Opus', pressed: true })).toBeInTheDocument()
        expect(screen.getByText('Earlier A')).toBeInTheDocument()
        fireEvent.change(search, { target: { value: ' OLD-B ' } })
        expect(screen.queryByText('Earlier A')).toBeNull()
        expect(screen.getByText('Other models')).toBeInTheDocument()
        expect(fireEvent.keyDown(search, { key: 'Enter' })).toBe(false)
        expect(runtime.sentIntents).toEqual([])
        expect(onModelChange).not.toHaveBeenCalled()
        fireEvent.click(screen.getByRole('button', { name: 'Earlier B (Other models)' }))
        expect(onModelChange).toHaveBeenCalledWith('old-b')
        fireEvent.click(screen.getByRole('button', { name: 'Opus' }))
        expect(screen.getByRole('searchbox')).toHaveValue('')
    })

    it('heads grouped model rows with their group name once', () => {
        renderComposer('claude', {
            model: 'opus',
            availableModelOptions: [
                { value: 'opus', label: 'Opus 5.5' },
                { value: 'claude-opus-4-7', label: 'Opus 4.7', group: 'Other models' },
                { value: 'claude-opus-4-6', label: 'Opus 4.6', group: 'Other models' },
            ],
        })
        fireEvent.click(screen.getByRole('button', { name: 'Opus 5.5' }))
        expect(screen.getAllByText('Other models')).toHaveLength(1)
        expect(screen.getByRole('button', { name: 'Opus 4.7 (Other models)' })).toBeTruthy()
    })

    it('offers only the effort levels the current Claude model accepts', () => {
        renderComposer('claude', { availableEffortOptions: [{ value: 'low' }, { value: 'high' }] })
        fireEvent.click(screen.getByRole('button', { name: 'High' }))
        expect(screen.getByRole('button', { name: 'Low' })).toBeTruthy()
        expect(screen.queryByRole('button', { name: 'Max' })).toBeNull()
        expect(screen.queryByRole('button', { name: 'XHigh' })).toBeNull()
    })

    it('shows only the model button for flavors without effort support', () => {
        renderComposer('codex')
        expect(screen.getByRole('button', { name: 'Sonnet 4' })).toBeTruthy()
        expect(screen.queryByRole('button', { name: 'High' })).toBeNull()
    })

    it('gives Codex reasoning effort the same Effort button and section as Claude', () => {
        const onModelReasoningEffortChange = vi.fn()
        renderComposer('codex', {
            effort: undefined,
            modelReasoningEffort: 'high',
            onModelReasoningEffortChange
        })
        fireEvent.click(screen.getByRole('button', { name: 'High' }))
        expect(screen.getByText('Effort')).toBeTruthy()
        expect(screen.queryByText('Model')).toBeNull()
        fireEvent.click(screen.getByRole('button', { name: 'Low' }))
        expect(onModelReasoningEffortChange).toHaveBeenCalledWith('low')
    })

    it('labels an unset effort as the default effort on every flavor', () => {
        renderComposer('claude', { effort: null })
        expect(screen.getByRole('button', { name: 'Default effort' })).toBeTruthy()
        cleanup()
        renderComposer('codex', { effort: undefined, modelReasoningEffort: null, onModelReasoningEffortChange: vi.fn() })
        expect(screen.getByRole('button', { name: 'Default effort' })).toBeTruthy()
    })

    it('hides value buttons on narrow viewports, keeping settings', () => {
        runtime.narrowViewport = true
        renderComposer('claude')
        expect(screen.queryByRole('button', { name: 'Sonnet 4' })).toBeNull()
        expect(screen.queryByRole('button', { name: 'High' })).toBeNull()
        expect(screen.getByRole('button', { name: 'Settings' })).toBeTruthy()
    })

    it('opens only the Model section from the model button (anchored open)', () => {
        renderComposer('claude')
        fireEvent.click(screen.getByRole('button', { name: 'Sonnet 4' }))
        expect(screen.getByText('Model')).toBeTruthy()
        // Anchored open: the other sections stay collapsed.
        expect(screen.queryByText('Permission Mode')).toBeNull()
        expect(screen.queryByText('Effort')).toBeNull()
    })

    it('offers Codex fast mode in the model picker', () => {
        const onServiceTierChange = vi.fn()
        renderComposer('codex', { model: 'gpt-5.6', availableModelOptions: [{ value: 'gpt-5.6', label: 'GPT-5.6' }],
            serviceTier: 'standard', onServiceTierChange })
        fireEvent.click(screen.getByRole('button', { name: 'GPT-5.6' }))
        expect(screen.getByText('Fast Mode')).toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: 'Fast' }))
        expect(onServiceTierChange).toHaveBeenCalledWith('fast')
    })

    it('toggles Codex fast mode directly from the composer toolbar', () => {
        const onServiceTierChange = vi.fn()
        renderComposer('codex', { serviceTier: 'standard', onServiceTierChange })
        const fast = screen.getByRole('button', { name: 'Fast Mode' })
        expect(fast).toHaveAttribute('aria-pressed', 'false')
        fireEvent.click(fast)
        expect(onServiceTierChange).toHaveBeenCalledWith('fast')
    })

    it('offers the fast toggle on narrow screens and turns fast off', () => {
        runtime.narrowViewport = true
        const onServiceTierChange = vi.fn()
        renderComposer('codex', { serviceTier: 'fast', onServiceTierChange })
        const fast = screen.getByRole('button', { name: 'Fast Mode' })
        expect(fast).toHaveAttribute('aria-pressed', 'true')
        fireEvent.click(fast)
        expect(onServiceTierChange).toHaveBeenCalledWith('standard')
    })

    it('does not show a fast toggle when it is unavailable', () => {
        renderComposer('codex', { onServiceTierChange: undefined })
        expect(screen.queryByRole('button', { name: 'Fast Mode' })).toBeNull()
    })

    it('opens only the Effort section from the effort button (anchored open)', () => {
        renderComposer('claude')
        fireEvent.click(screen.getByRole('button', { name: 'High' }))
        expect(screen.getByText('Effort')).toBeTruthy()
        expect(screen.queryByText('Model')).toBeNull()
        expect(screen.queryByText('Permission Mode')).toBeNull()
    })

    it('switches from the Model to the Effort section without closing the sheet', () => {
        renderComposer('claude')
        fireEvent.click(screen.getByRole('button', { name: 'Sonnet 4' }))
        expect(screen.getByText('Model')).toBeTruthy()
        fireEvent.click(screen.getByRole('button', { name: 'High' }))
        expect(screen.getByText('Effort')).toBeTruthy()
        expect(screen.queryByText('Model')).toBeNull()
    })

    it('opens the full sheet from the gear with Model before Permission', () => {
        renderComposer('claude')
        fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
        const model = screen.getByText('Model')
        const permission = screen.getByText('Permission Mode')
        expect(model.compareDocumentPosition(permission) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
        expect(screen.getByText('Effort')).toBeTruthy()
    })

    it('expands an anchored sheet to the full sheet when the gear is clicked', () => {
        renderComposer('claude')
        fireEvent.click(screen.getByRole('button', { name: 'Sonnet 4' }))
        expect(screen.queryByText('Effort')).toBeNull()
        fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
        expect(screen.getByText('Model')).toBeTruthy()
        expect(screen.getByText('Effort')).toBeTruthy()
        expect(screen.getByText('Permission Mode')).toBeTruthy()
    })

    it('shows generic value buttons for Pi with the provider-qualified model label', () => {
        renderComposer('pi', {
            piModels: [
                { provider: 'gemini', modelId: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', reasoning: true },
                { provider: 'vertex', modelId: 'gemini-2.5-pro', name: 'Vertex Gemini 2.5 Pro', reasoning: true },
            ],
            piSelectedModel: { provider: 'gemini', modelId: 'gemini-2.5-pro' },
        })
        // Pi uses the same value buttons as every other flavor.
        expect(screen.getByRole('button', { name: 'Gemini 2.5 Pro' })).toBeTruthy()
        expect(screen.getByRole('button', { name: 'High' })).toBeTruthy()
        expect(screen.getByRole('button', { name: 'Settings' })).toBeTruthy()
    })

    it('keeps the model search and scrollable results above the phone keyboard', () => {
        runtime.narrowViewport = true
        const viewport = Object.assign(new EventTarget(), { height: 700, offsetTop: 0 })
        vi.stubGlobal('visualViewport', viewport)
        const bounds = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
            .mockReturnValue(new DOMRect(0, 280, 360, 320))
        renderComposer('claude', {
            availableModelOptions: Array.from({ length: 20 }, (_, i) => ({ value: `model-${i}`, label: `Model ${i}` })),
        })
        fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
        const input = screen.getByRole('searchbox')
        const results = input.closest<HTMLElement>('.overflow-y-auto')!
        expect(results.style.maxHeight).toBe('320px')
        input.focus()
        // The bottom edge now sits 230px below the top of the visible viewport.
        bounds.mockReturnValue(new DOMRect(0, -70, 360, 320))
        viewport.height = 350
        viewport.offsetTop = 20
        act(() => { viewport.dispatchEvent(new Event('resize')) })
        expect(results.style.maxHeight).toBe('222px')
        expect(results.parentElement!.style.maxHeight).toBe('222px')
        fireEvent.change(input, { target: { value: 'model-19' } })
        expect(screen.getByRole('button', { name: 'Model 19' })).toBeVisible()
        viewport.offsetTop = 40
        act(() => { viewport.dispatchEvent(new Event('scroll')) })
        expect(results.style.maxHeight).toBe('202px')
        bounds.mockReturnValue(new DOMRect(0, 280, 360, 320))
        viewport.height = 700
        viewport.offsetTop = 0
        act(() => { viewport.dispatchEvent(new Event('resize')) })
        expect(results.style.maxHeight).toBe('320px')
        expect(input).toHaveValue('model-19')
    })

    it('keeps results reachable when a landscape keyboard leaves only 40px above the composer', () => {
        runtime.narrowViewport = true
        const viewport = Object.assign(new EventTarget(), { height: 216, offsetTop: 30 })
        vi.stubGlobal('visualViewport', viewport)
        const bounds = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
            .mockReturnValue(new DOMRect(0, -250, 640, 320))
        const onModelChange = vi.fn()
        renderComposer('claude', {
            onModelChange,
            availableModelOptions: [{ value: 'opus', label: 'Opus' }, { value: 'sonnet', label: 'Sonnet' }],
        })
        fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
        const input = screen.getByRole('searchbox')
        const results = input.closest<HTMLElement>('.overflow-y-auto')!
        const panel = results.parentElement!
        input.focus()
        fireEvent.change(input, { target: { value: 'opu' } })
        // The panel now spans y=38..238, leaving 8px clear at both viewport edges.
        expect(results.style.maxHeight).toBe('200px')
        expect(panel.style.transform).toBe('translateY(168px)')
        viewport.height = 96
        act(() => { viewport.dispatchEvent(new Event('resize')) })
        expect(results.style.maxHeight).toBe('80px')
        expect(input.parentElement).not.toHaveClass('sticky')
        bounds.mockReturnValue(new DOMRect(0, 280, 640, 320))
        viewport.height = 700
        viewport.offsetTop = 0
        act(() => { viewport.dispatchEvent(new Event('resize')) })
        expect(panel.style.transform).toBe('')
        expect(results.style.maxHeight).toBe('320px')
        expect(input).toHaveFocus()
        expect(input).toHaveValue('opu')
        bounds.mockReturnValue(new DOMRect(0, -250, 640, 320))
        viewport.height = 216
        viewport.offsetTop = 30
        act(() => { viewport.dispatchEvent(new Event('resize')) })
        expect(panel.style.transform).toBe('translateY(168px)')
        fireEvent.click(screen.getByRole('button', { name: 'Opus' }))
        expect(onModelChange).toHaveBeenCalledExactlyOnceWith('opus')
    })

    it('refits the search panel when the composer grows without a viewport change', () => {
        runtime.narrowViewport = true
        const observers = new Map<Element, () => void>()
        vi.stubGlobal('ResizeObserver', class {
            constructor(private callback: () => void) {}
            observe(target: Element) { observers.set(target, this.callback) }
            disconnect() {
                for (const [target, callback] of observers) {
                    if (callback === this.callback) observers.delete(target)
                }
            }
        })
        const bounds = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
            .mockReturnValue(new DOMRect(0, -90, 360, 320))
        renderComposer('claude')
        fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
        const input = screen.getByRole('searchbox')
        const results = input.closest<HTMLElement>('.overflow-y-auto')!
        const composer = input.closest('form')!
        expect(results.style.maxHeight).toBe('222px')
        bounds.mockReturnValue(new DOMRect(0, -60, 360, 222))
        act(() => { observers.get(composer)?.() })
        expect(results.style.maxHeight).toBe('154px')
        fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
        expect(input).not.toBeInTheDocument()
        expect(observers.has(composer)).toBe(false)
    })

    it('keeps the Pi provider when searching from the settings gear on a narrow screen', () => {
        runtime.narrowViewport = true
        const onModelChange = vi.fn()
        renderComposer('pi', {
            piModels: [
                { provider: 'first', modelId: 'same', name: 'Fast', reasoning: true },
                { provider: 'second', modelId: 'same', name: 'Fast', reasoning: true },
            ],
            piSelectedModel: { provider: 'first', modelId: 'same' },
            onModelChange,
        })
        fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
        expect(screen.getByRole('button', { name: 'Fast (First)', pressed: true })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Fast (Second)', pressed: false })).toBeInTheDocument()
        fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'second/same' } })
        expect(screen.queryByText('First')).toBeNull()
        fireEvent.click(screen.getByRole('button', { name: 'Fast (Second)' }))
        expect(onModelChange).toHaveBeenCalledWith({ provider: 'second', modelId: 'same' })
    })

    it('opens the settings sheet with provider-grouped model rows for Pi', () => {
        renderComposer('pi', {
            piModels: [
                { provider: 'gemini', modelId: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', reasoning: true },
                { provider: 'vertex', modelId: 'gemini-2.5-pro', name: 'Vertex Gemini 2.5 Pro', reasoning: true },
            ],
            piSelectedModel: { provider: 'gemini', modelId: 'gemini-2.5-pro' },
        })
        fireEvent.click(screen.getByRole('button', { name: 'Gemini 2.5 Pro' }))
        expect(screen.getByText('Model')).toBeTruthy()
        // The value button label and the matching sheet row share the model name.
        expect(screen.getAllByText('Gemini 2.5 Pro').length).toBeGreaterThan(1)
        expect(screen.getByText('Vertex Gemini 2.5 Pro')).toBeTruthy()
        // Anchored open from the model button: the Effort section stays collapsed.
        expect(screen.queryByText('Effort')).toBeNull()
    })

    it('keeps the gear reachable on narrow viewports even when the toolbar layout hides it', () => {
        runtime.narrowViewport = true
        runtime.toolbarLayout = {
            mode: 'left',
            left: ['attachment', 'expand', 'terminal'],
            right: [],
            hidden: ['settings', 'abort'],
        }
        renderComposer('claude')
        // Narrow mode collapses the value buttons into the settings sheet, so the
        // gear must stay visible regardless of the persisted layout.
        expect(screen.queryByRole('button', { name: 'Sonnet 4' })).toBeNull()
        expect(screen.getByRole('button', { name: 'Settings' })).toBeTruthy()
    })

    it('keeps the Pi settings gear live mid-turn on narrow viewports', () => {
        runtime.narrowViewport = true
        runtime.snapshot.thread.isDisabled = true
        renderComposer('pi', {
            piModels: [
                { provider: 'gemini', modelId: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', reasoning: true },
            ],
            piSelectedModel: { provider: 'gemini', modelId: 'gemini-2.5-pro' },
        })
        // Value buttons are collapsed on narrow; the gear is the only trigger and
        // must stay clickable while a Pi turn is running (#1442).
        const gear = screen.getByRole('button', { name: 'Settings' })
        expect(gear).not.toBeDisabled()
        fireEvent.click(gear)
        expect(screen.getByText('Model')).toBeTruthy()
        expect(screen.getByText('Gemini 2.5 Pro')).toBeTruthy()
    })

    it('leaves a bare Pi ID unselected when several providers offer it', () => {
        const onModelChange = vi.fn()
        const onEffortChange = vi.fn()
        renderComposer('pi', {
            model: 'shared',
            piSelectedModel: null,
            piModels: [
                { provider: 'first', modelId: 'shared', name: 'Fast', reasoning: false },
                { provider: 'second', modelId: 'shared', name: 'Fast', reasoning: true },
            ],
            onModelChange,
            onEffortChange,
        })
        fireEvent.click(screen.getByRole('button', { name: 'shared' }))
        expect(screen.getByRole('button', { name: 'Fast (First)', pressed: false })).toBeInTheDocument()
        fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'second/' } })
        fireEvent.click(screen.getByRole('button', { name: 'Fast (Second)', pressed: false }))
        expect(onModelChange).toHaveBeenCalledExactlyOnceWith({ provider: 'second', modelId: 'shared' })
        expect(onEffortChange).not.toHaveBeenCalled()
    })

    it('can identify an unambiguous bare Pi ID', () => {
        renderComposer('pi', {
            model: 'unique',
            piModels: [
                { provider: 'first', modelId: 'unique', name: 'Fast', reasoning: true },
                { provider: 'second', modelId: 'other', name: 'Other', reasoning: true },
            ],
        })
        fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
        expect(screen.getByRole('button', { name: 'Fast (First)', pressed: true })).toBeInTheDocument()
    })

    it('highlights only the matching provider row when model IDs collide across providers', () => {
        renderComposer('pi', {
            piModels: [
                { provider: 'gemini', modelId: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', reasoning: true },
                { provider: 'vertex', modelId: 'gemini-2.5-pro', name: 'Vertex Gemini 2.5 Pro', reasoning: true },
            ],
            piSelectedModel: { provider: 'vertex', modelId: 'gemini-2.5-pro' },
        })
        fireEvent.click(screen.getByRole('button', { name: 'Vertex Gemini 2.5 Pro' }))
        const geminiRow = screen.getByRole('button', { name: 'Gemini 2.5 Pro (Gemini)', pressed: false })
        const vertexRow = screen.getByRole('button', { name: 'Vertex Gemini 2.5 Pro (Vertex)', pressed: true })
        const selectedClass = 'text-[var(--app-link)]'
        expect(geminiRow.querySelector('span')!.className).not.toContain(selectedClass)
        expect(vertexRow.querySelector('span')!.className).toContain(selectedClass)
    })

    it('does not show provider-less model rows when the Pi catalog is empty', () => {
        renderComposer('pi', {
            model: 'gemini-2.5-pro',
            piModels: [],
            piSelectedModel: null,
        })
        // Without a resolved catalog there are no model or effort settings at
        // all: the gear is hidden and no provider-less fallback rows can be
        // reached (selecting one would post a bare model id the Pi runner
        // cannot resolve to a provider).
        expect(screen.queryByRole('button', { name: 'Settings' })).toBeNull()
        expect(screen.queryByText('Model')).toBeNull()
        expect(screen.queryByText('Default')).toBeNull()
    })

    it('clears Cursor variant drill-down when the sheet is closed through the value button', () => {
        renderComposer('cursor', {
            model: 'composer-2.5-fast',
            selectedModelBase: 'composer-2.5',
            availableModelOptions: [
                { value: 'composer-2.5', label: 'Composer 2.5' },
                { value: 'composer-2.5-fast', label: 'Composer 2.5 Fast' },
                { value: 'composer-2.5-mini', label: 'Composer 2.5 Mini' },
            ],
            resolveModelVariantsForBase: (base) => base === 'composer-2.5'
                ? [
                    { value: 'composer-2.5-fast', label: 'Composer 2.5 Fast' },
                    { value: 'composer-2.5-mini', label: 'Composer 2.5 Mini' },
                ]
                : [],
        })
        // Open from the value button (label resolves to the selected base).
        const valueButton = screen.getByRole('button', { name: 'Composer 2.5' })
        fireEvent.click(valueButton)
        // Drill into the multi-variant base row: the Model section is replaced
        // by the variant sub-list with a back control.
        const baseRow = screen.getAllByRole('button', { name: 'Composer 2.5' })
            .find((btn) => btn.className.includes('w-full'))!
        fireEvent.click(baseRow)
        expect(screen.queryByText('Model')).toBeNull()
        expect(screen.getByText('← Models')).toBeTruthy()
        // Close and reopen through the value button: drill-down must reset to
        // the base model list (same behavior as the gear toggle).
        fireEvent.click(valueButton)
        fireEvent.click(valueButton)
        expect(screen.queryByText('← Models')).toBeNull()
        expect(screen.getByText('Model')).toBeTruthy()
    })

    it('shows only the actionable family when searching for the active Cursor CLI variant', () => {
        runtime.narrowViewport = true
        const model = 'gpt-5.5-high-fast'
        const catalog = buildCursorCatalogFromSources({
            sessionModels: [{ modelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]' }],
            cliModelSkus: [{ modelId: 'gpt-5.5-medium' }, { modelId: model }],
        })
        const picker = buildCursorPickerState({ catalog, currentWireId: model })
        const onModelChange = vi.fn()
        renderComposer('cursor', {
            model,
            selectedModelBase: picker.baseKey,
            selectedModelVariant: model,
            availableModelOptions: picker.modelOptions,
            resolveModelVariantsForBase: base => base === picker.baseKey ? picker.effortOptions : [],
            onModelChange,
        })
        fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
        fireEvent.change(screen.getByRole('searchbox'), { target: { value: model } })
        expect(screen.queryByRole('button', { name: model })).toBeNull()
        fireEvent.click(screen.getByRole('button', { name: 'gpt-5.5', pressed: true }), { detail: 1 })
        const back = screen.getByRole('button', { name: '← Models' })
        expect(back).toBeVisible()
        fireEvent.click(back, { detail: 1 })
        expect(screen.getByRole('searchbox')).not.toHaveFocus()
        expect(onModelChange).not.toHaveBeenCalled()
    })

    it('sends nothing when a Cursor base is opened and one request when a variant is picked', () => {
        const onModelChange = vi.fn()
        const onModelEffortChange = vi.fn()
        const acpId = 'gpt-5.5[context=272k,reasoning=medium,fast=false]'
        const catalog = buildCursorCatalogFromSources({
            sessionModels: [{ modelId: 'composer-2.5' }, { modelId: acpId }],
            cliModelSkus: [{ modelId: 'gpt-5.5-medium' }, { modelId: 'gpt-5.5-high-fast' }],
        })
        renderComposer('cursor', {
            model: 'composer-2.5-fast',
            selectedModelBase: 'composer-2.5',
            selectedModelVariant: 'composer-2.5-fast',
            onModelChange,
            onModelEffortChange,
            availableModelOptions: buildCursorPickerState({ catalog }).modelOptions,
            resolveModelVariantsForBase: (base) => base === 'gpt-5.5'
                ? [
                    { value: 'gpt-5.5-medium', label: 'Medium' },
                    { value: 'gpt-5.5-high-fast', label: 'High Fast' },
                ]
                : [],
        })
        const trigger = screen.getByRole('button', { name: 'composer-2.5' })
        trigger.focus()
        fireEvent.click(trigger, { detail: 0 })
        fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'gpt-5.5-high-fast' } })
        const family = screen.getByRole('button', { name: 'gpt-5.5' })
        family.focus()
        fireEvent.click(family, { detail: 0 })
        // Browsing: no request, and no variant of the unapplied base is marked.
        expect(screen.queryByRole('searchbox')).toBeNull()
        expect(onModelChange).not.toHaveBeenCalled()
        expect(screen.getByRole('button', { name: 'Medium' }).innerHTML).not.toContain('bg-[var(--app-link)]')
        // Going back leaves the session untouched.
        const back = screen.getByRole('button', { name: '← Models' })
        expect(back).toHaveFocus()
        fireEvent.click(back, { detail: 0 })
        expect(screen.getByRole('searchbox')).toHaveFocus()
        expect(onModelChange).not.toHaveBeenCalled()
        fireEvent.change(screen.getByRole('searchbox'), { target: { value: acpId } })
        fireEvent.click(screen.getByRole('button', { name: 'gpt-5.5' }), { detail: 0 })
        const variant = screen.getByRole('button', { name: 'High Fast' })
        variant.focus()
        fireEvent.click(variant, { detail: 0 })
        expect(trigger).toHaveFocus()
        expect(onModelEffortChange).toHaveBeenCalledTimes(1)
        expect(onModelEffortChange).toHaveBeenCalledWith('gpt-5.5-high-fast')
        expect(onModelChange).not.toHaveBeenCalled()
    })

    it('exposes no effort action while the Pi catalog is unresolved mid-turn', () => {
        runtime.snapshot.thread.isDisabled = true
        renderComposer('pi', {
            model: 'gemini-2.5-pro',
            piModels: [],
            piSelectedModel: null,
        })
        // With no resolved catalog entry there is no capability map, so no
        // effort value button and no gear that could open an effort sheet
        // (the old dedicated control was disabled in this state too). The
        // model value button must not render either: a bare session id has no
        // provider and the sheet has no Model section to open.
        expect(screen.queryByRole('button', { name: 'gemini-2.5-pro' })).toBeNull()
        expect(screen.queryByRole('button', { name: 'High' })).toBeNull()
        expect(screen.queryByRole('button', { name: 'Settings' })).toBeNull()
    })

    it('clears the Pi thinking level when the selected effort row is clicked again', () => {
        const effortChanges: Array<string | null> = []
        renderComposer('pi', {
            effort: 'high',
            piModels: [
                { provider: 'gemini', modelId: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', reasoning: true },
            ],
            piSelectedModel: { provider: 'gemini', modelId: 'gemini-2.5-pro' },
            onEffortChange: (level) => effortChanges.push(level),
        })
        // Open the sheet from the 'High' value button, then re-click the 'High' row.
        fireEvent.click(screen.getByRole('button', { name: 'High' }))
        const effortRows = screen.getAllByRole('button', { name: 'High' })
        expect(effortRows.length).toBeGreaterThan(1)
        // The sheet renders before the toolbar in the DOM, so the first match is the row.
        fireEvent.click(effortRows[0])
        expect(effortChanges).toEqual([null])
    })

    it('re-evaluates the Pi sheet row disabled state when configuration controls change', () => {
        const common = {
            sessionId: 'composer-test',
            disabled: false,
            agentFlavor: 'pi' as const,
            model: 'gemini-2.5-pro',
            effort: 'high' as const,
            permissionMode: 'default' as const,
            onModelChange: vi.fn(),
            onEffortChange: vi.fn(),
            onPermissionModeChange: vi.fn(),
            piModels: [{ provider: 'gemini', modelId: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', reasoning: true }],
            piSelectedModel: { provider: 'gemini', modelId: 'gemini-2.5-pro' },
            pendingSendIntentRef: runtime.pendingSendIntentRef as { current: ComposerSendIntent },
        }
        const { rerender } = render(
            <I18nProvider>
                <HappyComposer {...common} active={true} />
            </I18nProvider>
        )
        // Open the sheet while controls are live.
        fireEvent.click(screen.getByRole('button', { name: 'Gemini 2.5 Pro' }))
        const sheetRow = () => screen.getByRole('button', { name: 'Gemini 2.5 Pro (Gemini)' })
        expect(sheetRow()).not.toBeDisabled()
        // Inactive session disables configuration controls; the sheet rows must follow.
        rerender(
            <I18nProvider>
                <HappyComposer {...common} active={false} />
            </I18nProvider>
        )
        expect(sheetRow()).toBeDisabled()
    })

    it('maps the default selection (model=null) onto the localized default option label', () => {
        renderComposer('claude', { model: null })
        expect(screen.getByRole('button', { name: 'Default' })).toBeTruthy()
        expect(screen.queryByRole('button', { name: 'Sonnet 4' })).toBeNull()
    })

    it('maps auto/default wire values onto the localized default option label', () => {
        renderComposer('claude', { model: 'auto' })
        expect(screen.getByRole('button', { name: 'Default' })).toBeTruthy()
    })

    it('toggles the settings sheet closed when the model value button is clicked again', () => {
        renderComposer('claude')
        const modelButton = screen.getAllByRole('button', { name: 'Sonnet 4' })[0]
        fireEvent.click(modelButton)
        expect(screen.getByText('Model')).toBeTruthy()
        fireEvent.click(modelButton)
        expect(screen.queryByText('Model')).toBeNull()
    })

    it('toggles the settings sheet closed when the effort value button is clicked again', () => {
        renderComposer('claude')
        const effortButton = screen.getAllByRole('button', { name: 'High' })[0]
        fireEvent.click(effortButton)
        expect(screen.getByText('Effort')).toBeTruthy()
        fireEvent.click(effortButton)
        expect(screen.queryByText('Effort')).toBeNull()
    })
    it('first-use Escape dismisses FUE before settings and never aborts the running turn', () => {
        localStorage.removeItem('hapi.fue.v1.rich-composer-mentions')
        runtime.snapshot.thread.isRunning = true
        runtime.cancelRun.mockClear()
        renderComposer('claude')
        expect(screen.getByRole('dialog')).toBeTruthy()
        fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
        fireEvent.keyDown(screen.getByRole('button', { name: 'Settings' }), { key: 'Escape' })
        expect(screen.queryByRole('dialog')).toBeNull()
        expect(screen.getByText('Permission Mode')).toBeTruthy()
        expect(runtime.cancelRun).not.toHaveBeenCalled()
        fireEvent.keyDown(screen.getByRole('button', { name: 'Settings' }), { key: 'Escape' })
        expect(screen.queryByText('Permission Mode')).toBeNull()
        expect(screen.getByRole('button', { name: 'Settings' })).toHaveFocus()
        expect(runtime.cancelRun).not.toHaveBeenCalled()
    })

    it('leaves another modal its Escape while settings are open', () => {
        localStorage.setItem('hapi.fue.v1.rich-composer-mentions', '1')
        renderComposer('claude')
        fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
        const modal = document.createElement('div')
        modal.setAttribute('role', 'dialog')
        modal.setAttribute('aria-modal', 'true')
        document.body.appendChild(modal)
        fireEvent.keyDown(modal, { key: 'Escape' })
        expect(screen.getByText('Permission Mode')).toBeTruthy()
        modal.remove()
        fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' })
        expect(screen.queryByText('Permission Mode')).toBeNull()
    })

    it.each(['trigger', 'menu', 'input'])('Escape closes settings from %s without aborting a running turn', origin => {
        localStorage.setItem('hapi.fue.v1.rich-composer-mentions', '1')
        runtime.snapshot.thread.isRunning = true
        runtime.cancelRun.mockClear()
        renderComposer('claude')
        const trigger = screen.getByRole('button', { name: 'Settings' })
        trigger.focus()
        fireEvent.click(trigger)
        const target = origin === 'trigger' ? screen.getByRole('button', { name: 'Settings' })
            : origin === 'menu' ? screen.getAllByRole('button', { name: 'Sonnet 4' }).at(-1)!
            : screen.getByRole('textbox')
        target.focus()
        fireEvent.keyDown(target, { key: 'Escape' })
        expect(screen.queryByText('Permission Mode')).toBeNull()
        expect(screen.getByRole('button', { name: 'Settings' })).toHaveFocus()
        expect(runtime.cancelRun).not.toHaveBeenCalled()
        runtime.snapshot.thread.isRunning = false
    })
    it.each(['Sonnet 4', 'High'])('returns focus to the %s settings trigger', label => {
        localStorage.setItem('hapi.fue.v1.rich-composer-mentions', '1')
        renderComposer('claude')
        const trigger = screen.getByRole('button', { name: label })
        fireEvent.click(trigger)
        fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' })
        expect(trigger).toHaveFocus()
        expect(screen.queryByText(label === 'High' ? 'Effort' : 'Model')).toBeNull()
        expect(runtime.cancelRun).not.toHaveBeenCalled()
    })

    it('disables Stop and Escape for an offline OpenCode session with a retained question', () => {
        localStorage.setItem('hapi.fue.v1.rich-composer-mentions', '1')
        renderComposer('opencode', {
            active: false,
            allowSendWhenInactive: true,
            agentState: { requests: { question: { tool: 'AskUserQuestion', arguments: {}, createdAt: 1 } } }
        })

        const stop = screen.getByRole('button', { name: 'Abort' })
        expect(stop).toBeDisabled()
        fireEvent.click(stop)
        fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' })
        expect(runtime.cancelRun).not.toHaveBeenCalled()
    })

    it('keeps settings and input focus during IME Escape', () => {
        localStorage.setItem('hapi.fue.v1.rich-composer-mentions', '1')
        runtime.snapshot.thread.isRunning = true
        renderComposer('claude')
        fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
        const input = screen.getByRole('textbox')
        input.focus()
        fireEvent.keyDown(input, { key: 'Escape', isComposing: true })
        expect(screen.getByText('Permission Mode')).toBeTruthy()
        expect(input).toHaveFocus()
        expect(runtime.cancelRun).not.toHaveBeenCalled()
        fireEvent.keyDown(input, { key: 'Escape' })
        expect(screen.queryByText('Permission Mode')).toBeNull()
    })

})

it('lets the user stop an OpenCode session that is waiting on an autonomous question', () => {
    renderComposer('opencode', {
        agentState: { requests: { question: { tool: 'AskUserQuestion', arguments: {}, createdAt: 1 } } }
    })

    const stop = screen.getByRole('button', { name: 'Abort' }) as HTMLButtonElement
    expect(stop.disabled).toBe(false)
    fireEvent.click(stop)
    expect(runtime.cancelRun).toHaveBeenCalledOnce()
})

describe('HappyComposer Claude plugin status', () => {
    afterEach(cleanup)

    it('shows it while the session is active and no terminal controls it', () => {
        const agentState = { claudePluginStatus: { ci: 'build 1' } }
        renderComposer('claude', { active: true, agentState })
        expect(screen.getByTestId('claude-plugin-status').textContent).toBe('ci: build 1')
        for (const props of [{ active: false }, { active: true, controlledByUser: true }]) {
            cleanup()
            renderComposer('claude', { ...props, agentState })
            expect(screen.queryByTestId('claude-plugin-status')).toBeNull()
        }
    })
})
