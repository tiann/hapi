import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/lib/i18n-context'
import { CHAT_SHORTCUTS_STORAGE_KEY } from '@/lib/chatShortcuts'
import SettingsHubPage from './index'
import SettingsGeneralPage from './general'
import SettingsDisplayPage from './display'
import SettingsChatPage from './chat'
import SettingsShortcutsPage from './shortcuts'
import SettingsAboutPage from './about'
import SettingsVoicePage from './voice'
import SettingsVoiceVoicesPage from './voice-voices'
import SettingsVoiceAdvancedPage from './voice-advanced'
import SettingsUsagePage from './usage'

const { context, navigate, setAppearance, setColorTheme, setFontScale, setTerminalFontSize, setComposerEnterBehavior, setCodexExplorationCollapsed, setVoice, setSessionHeaderMetadata, setAppBadgeEnabled } = vi.hoisted(() => ({
    context: { token: '', baseUrl: '' },
    navigate: vi.fn(),
    setAppearance: vi.fn(),
    setColorTheme: vi.fn(),
    setFontScale: vi.fn(),
    setTerminalFontSize: vi.fn(),
    setComposerEnterBehavior: vi.fn(),
    setCodexExplorationCollapsed: vi.fn(),
    setVoice: vi.fn(),
    setSessionHeaderMetadata: vi.fn(),
    setAppBadgeEnabled: vi.fn(),
}))

const hubSettingsFixture = {
    sessionSummaryContract: false,
    sessionSummaryInChat: false,
    autoBridgeTransientModelErrors: false,
    agentTitlePolicy: 'allow_rename' as const,
    peerSpawnDefaults: {
        agent: 'claude' as const,
        permissionMode: 'bypassPermissions' as const,
        models: { claude: 'sonnet' }
    }
}
const getHubSettings = vi.fn().mockResolvedValue(hubSettingsFixture)
const updateHubSettings = vi.fn().mockResolvedValue({
    ...hubSettingsFixture,
    sessionSummaryContract: true
})
const getAiSearchAgents = vi.fn().mockRejectedValue(new Error('unavailable'))
const getUsageSummary = vi.fn().mockResolvedValue({
    range: { from: null, to: null },
    totals: {
        inputTokens: 1000,
        outputTokens: 200,
        cacheReadTokens: 800,
        cacheCreationTokens: 0,
        totalTokens: 1200,
        uncachedTokens: 400,
        requests: 3,
        sessions: 1
    },
    daily: [],
    byAgent: [],
    byModel: [],
    updatedAt: 1700000000000
})
const getUsageQuotas = vi.fn().mockResolvedValue({
    machines: [
        {
            machineId: 'machine-1',
            machineName: 'Dev Box',
            supported: true,
            fetchedAt: 1700000000000,
            accounts: [
                {
                    agent: 'codex',
                    available: true,
                    status: 'ok',
                    accountLabel: 'dev@example.com',
                    planLabel: 'Pro',
                    creditsLabel: '500 credits · 1 free reset',
                    buckets: [
                        {
                            id: 'codex-primary',
                            label: 'Weekly (7d)',
                            group: null,
                            window: 'weekly',
                            usedPercent: 18,
                            remainingPercent: 82,
                            resetsAt: 1700600000000
                        }
                    ],
                    updatedAt: 1700000000000
                },
                {
                    agent: 'claude',
                    available: true,
                    status: 'custom_provider',
                    accountLabel: 'https://any.s6o.org',
                    planLabel: 'apiKeyHelper',
                    buckets: [],
                    note: 'Endpoint: https://any.s6o.org · Auth: apiKeyHelper',
                    updatedAt: 1700000000000
                }
            ]
        }
    ],
    updatedAt: 1700000000000
})

vi.mock('@/hooks/useColorTheme', () => ({
    useColorTheme: () => ({ colorTheme: 'default', setColorTheme }),
    getColorThemeOptions: () => [
        { value: 'default', labelKey: 'settings.display.colorTheme.default' },
        { value: 'nord', labelKey: 'settings.display.colorTheme.nord' },
    ],
    getColorThemePreview: (theme: string) => theme === 'nord'
        ? { light: '#eceff4', dark: '#2e3440', accent: '#88c0d0' }
        : { light: '#ffffff', dark: '#1c1c1e', accent: '#111827' },
}))

vi.mock('@tanstack/react-router', () => ({
    useNavigate: () => navigate,
}))

vi.mock('@hapi/protocol', async (importOriginal) => ({
    ...await importOriginal<typeof import('@hapi/protocol')>(),
    PROTOCOL_VERSION: 1,
}))

vi.mock('@/hooks/useTheme', () => ({
    useAppearance: () => ({ appearance: 'system', setAppearance }),
    getAppearanceOptions: () => [
        { value: 'system', labelKey: 'settings.display.appearance.system' },
        { value: 'dark', labelKey: 'settings.display.appearance.dark' },
        { value: 'oled', labelKey: 'settings.display.appearance.oled' },
        { value: 'light', labelKey: 'settings.display.appearance.light' },
    ],
}))

vi.mock('@/hooks/useFontScale', () => ({
    useFontScale: () => ({ fontScale: 1, setFontScale }),
    getFontScaleOptions: () => [
        { value: 0.8, label: '80%' }, { value: 0.9, label: '90%' }, { value: 1, label: '100%' },
        { value: 1.1, label: '110%' }, { value: 1.2, label: '120%' },
    ],
}))

vi.mock('@/hooks/useTerminalFontSize', () => ({
    useTerminalFontSize: () => ({ terminalFontSize: 13, setTerminalFontSize }),
    getTerminalFontSizeOptions: () => [
        { value: 9, label: '9px' }, { value: 11, label: '11px' }, { value: 13, label: '13px' },
        { value: 15, label: '15px' }, { value: 17, label: '17px' },
    ],
}))

vi.mock('@/hooks/useSessionListStatusMode', () => ({
    useSessionListStatusMode: () => ({ sessionListStatusMode: 'standard', setSessionListStatusMode: vi.fn() }),
    getSessionListStatusModeOptions: () => [
        { value: 'standard', labelKey: 'settings.display.sessionListStatus.standard' },
        { value: 'detailed', labelKey: 'settings.display.sessionListStatus.detailed' },
    ],
}))

vi.mock('@/hooks/usePinInProgressSessions', () => ({
    usePinInProgressSessions: () => ({
        pinInProgressMode: 'off' as const,
        setPinInProgressMode: vi.fn(),
        pinInProgressSessions: false,
        setPinInProgressSessions: vi.fn(),
    }),
}))

vi.mock('@/hooks/useKeepUnreadSessionsVisible', () => ({
    useKeepUnreadSessionsVisible: () => ({ keepUnreadSessionsVisible: true, setKeepUnreadSessionsVisible: vi.fn() }),
}))

vi.mock('@/hooks/useAppBadgePreference', () => ({
    useAppBadgePreference: () => ({ appBadgeEnabled: false, setAppBadgeEnabled }),
}))

vi.mock('@/hooks/useSessionHeaderMetadata', () => ({
    useSessionHeaderMetadata: () => ({
        preferences: {
            showLabels: true,
            agent: true,
            agentIcon: true,
            project: true,
            model: true,
            reasoning: true,
            fastMode: true,
            machine: true,
            lastActive: true,
            createdAt: false,
            updatedAt: false,
            worktree: true,
        },
        setPreference: setSessionHeaderMetadata,
    }),
}))

vi.mock('@/hooks/useSessionPreviewLimit', () => ({
    DEFAULT_SESSION_PREVIEW_LIMIT: 8,
    MIN_SESSION_PREVIEW_LIMIT: 1,
    MAX_SESSION_PREVIEW_LIMIT: 99,
    normalizeSessionPreviewLimit: (value: number) => Math.max(1, Math.min(99, Math.round(value))),
    useSessionPreviewLimit: () => ({ sessionPreviewLimit: 8, setSessionPreviewLimit: vi.fn() }),
}))

vi.mock('@/hooks/useThemeColors', () => ({
    useThemeColors: () => ({
        keys: [],
        getPickerValue: vi.fn(),
        isCustomized: vi.fn(() => false),
        hasAnyCustom: false,
        setColor: vi.fn(),
        resetColor: vi.fn(),
        resetAll: vi.fn(),
    }),
}))

vi.mock('@/hooks/useComposerEnterBehavior', () => ({
    useComposerEnterBehavior: () => ({ composerEnterBehavior: 'send', setComposerEnterBehavior }),
    getComposerEnterBehaviorOptions: () => [
        { value: 'send', labelKey: 'settings.chat.enterBehavior.send' },
        { value: 'newline', labelKey: 'settings.chat.enterBehavior.newline' },
    ],
}))

vi.mock('@/hooks/useCodexExplorationCollapse', () => ({
    useCodexExplorationCollapse: () => ({ codexExplorationCollapsed: true, setCodexExplorationCollapsed }),
}))

vi.mock('@/hooks/useChatSurfaceColors', () => ({
    useChatSurfaceColors: () => ({
        toolGroupBackground: 'default',
        userMessageBackground: 'preset:soft-blue',
        setToolGroupBackground: vi.fn(),
        setUserMessageBackground: vi.fn(),
    }),
    getChatSurfaceColorPresetOptions: () => [
        { value: 'default', labelKey: 'settings.chat.surfaceColor.default' },
        { value: 'soft-blue', labelKey: 'settings.chat.surfaceColor.softBlue' },
    ],
    getChatSurfaceColorPickerValue: () => '#7db7ff',
    toPresetChatSurfaceColorPreference: (value: string) => value === 'default' ? 'default' : `preset:${value}`,
    toCustomChatSurfaceColorPreference: (value: string) => `custom:${value}`,
}))

vi.mock('@/lib/app-context', () => ({
    useAppContext: () => ({
        api: {
            getHubSettings,
            updateHubSettings,
            getAiSearchAgents,
            getMachines: vi.fn().mockResolvedValue({ machines: [] }),
            getUsageSummary,
            getUsageQuotas,
            getSessions: vi.fn().mockResolvedValue({ sessions: [] }),
            listPasskeys: vi.fn().mockResolvedValue({
                passkeys: [{ id: 'pk1', name: 'Chrome on macOS', rpId: 'hub.example.com', createdAt: 1, lastUsedAt: null, valid: false }]
            }),
            deletePasskey: vi.fn()
        },
        baseUrl: context.baseUrl,
        token: context.token,
    }),
}))

vi.mock('@/hooks/queries/useFeatures', () => ({
    useFeatures: () => ({
        features: {
            githubPrAwareness: { enabled: false, source: 'default' },
            prChipDisplay: {
                staleMs: 7_200_000,
                forge: {},
                estateCodes: {}
            },
        },
        isLoading: false,
    }),
    usePatchFeatures: () => ({
        setGithubPrAwareness: vi.fn(),
        isPending: false,
    }),
}))

vi.mock('@/components/settings/CompanionPairing', () => ({
    CompanionPairing: () => <div>Companion pairing</div>,
}))

vi.mock('@/components/settings/VoiceAdvancedControls', () => ({
    VoiceRespondsControls: () => <div>Response length controls</div>,
    VoiceSoundsControls: () => <div>Sound controls</div>,
    VoicePersonaControls: () => <div>Persona controls</div>,
    VoiceDiagnosticsControls: () => <div>Diagnostics controls</div>,
}))

vi.mock('./useVoiceSettings', () => ({
    useVoiceSettings: () => ({
        voiceMode: 'assistant',
        setVoiceMode: vi.fn(),
        providers: [],
        provider: null,
        setProvider: vi.fn(),
        transcriptionMode: 'standard',
        setTranscriptionMode: vi.fn(),
        modes: ['standard'],
        configuredBackends: ['elevenlabs'],
        backend: 'elevenlabs',
        setBackend: vi.fn(),
        voiceId: null,
        setVoice,
        voices: [
            { id: 'voice-1', name: 'Jessica', description: 'Warm', previewUrl: 'https://example.test/voice.mp3', category: 'premade' },
        ],
        voiceLanguage: null,
        setVoiceLanguage: vi.fn(),
        voiceLanguages: [{ code: null, name: 'Auto-detect' }, { code: 'en', name: 'English' }],
        playingVoiceId: null,
        previewVoice: vi.fn(),
    }),
}))

function createQueryClient() {
    return new QueryClient({ defaultOptions: { queries: { retry: false } } })
}

function renderPage(page: React.ReactElement, queryClient = createQueryClient()) {
    return render(
        <QueryClientProvider client={queryClient}>
            <I18nProvider>{page}</I18nProvider>
        </QueryClientProvider>,
    )
}

describe('responsive settings pages', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        localStorage.clear()
        getHubSettings.mockResolvedValue(hubSettingsFixture)
        updateHubSettings.mockResolvedValue({
            ...hubSettingsFixture,
            sessionSummaryContract: true
        })
        context.token = `x.${btoa(JSON.stringify({ ns: 'default' }))}.x`
        context.baseUrl = 'http://127.0.0.1:3006'
    })

    it('renders the mobile hub categories with current summaries', () => {
        renderPage(<SettingsHubPage />)
        expect(screen.getByText('General')).toBeInTheDocument()
        expect(screen.getAllByText('Display').length).toBeGreaterThan(0)
        expect(screen.getByText('Voice, language, and behavior')).toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Keyboard shortcuts' })).toBeInTheDocument()
        expect(screen.getByText(`v${__APP_VERSION__}`)).toBeInTheDocument()
    })

    it('checks conflicts, saves shortcuts across mounts, and restores defaults', () => {
        const view = renderPage(<SettingsShortcutsPage />)
        const effort = screen.getByRole('button', { name: 'Cycle reasoning effort · Unassigned' })
        const plan = screen.getByRole('button', { name: 'Toggle plan mode · Unassigned' })
        const shiftTab = { key: 'Tab', shiftKey: true }

        fireEvent.click(effort)
        fireEvent.keyDown(effort, shiftTab)
        expect(screen.getByRole('alert')).toHaveTextContent('Already assigned to Cycle permission mode.')
        fireEvent.keyDown(effort, { key: 'Escape' })

        fireEvent.click(screen.getByRole('button', { name: 'Clear · Cycle permission mode' }))
        fireEvent.click(effort)
        fireEvent.keyDown(effort, shiftTab)
        fireEvent.click(plan)
        fireEvent.keyDown(plan, { key: 'p', altKey: true })
        view.unmount()

        renderPage(<SettingsShortcutsPage />)
        expect(screen.getByRole('button', { name: 'Cycle reasoning effort · Shift + Tab' })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Cycle permission mode · Unassigned' })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Toggle plan mode · Alt + P' })).toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: 'Restore defaults' }))
        expect(screen.getByRole('button', { name: 'Cycle permission mode · Shift + Tab' })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Cycle reasoning effort · Unassigned' })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Toggle plan mode · Unassigned' })).toBeInTheDocument()
    })

    it('records Shift with arrow keys and restores the bindings on remount', () => {
        const view = renderPage(<SettingsShortcutsPage />)
        const increase = screen.getByRole('button', { name: 'Increase reasoning effort · Unassigned' })
        const decrease = screen.getByRole('button', { name: 'Decrease reasoning effort · Unassigned' })

        fireEvent.click(increase)
        fireEvent.keyDown(increase, { key: 'ArrowUp' })
        expect(screen.getByRole('alert')).toBeInTheDocument()
        fireEvent.keyDown(increase, { key: 'ArrowUp', shiftKey: true })
        fireEvent.click(decrease)
        fireEvent.keyDown(decrease, { key: 'ArrowUp', shiftKey: true })
        expect(screen.getByRole('alert')).toHaveTextContent('Already assigned to Increase reasoning effort.')
        fireEvent.keyDown(decrease, { key: 'ArrowDown', shiftKey: true })
        view.unmount()

        renderPage(<SettingsShortcutsPage />)
        expect(screen.getByRole('button', { name: 'Increase reasoning effort · Shift + ↑' })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Decrease reasoning effort · Shift + ↓' })).toBeInTheDocument()
        expect(screen.getAllByText(/Works only while the chat input is focused\./)).toHaveLength(3)
    })

    it.each([
        ['Ctrl', { ctrlKey: true }],
        ['Cmd', { metaKey: true }],
    ] as const)('reserves %s+Shift+Y for composer redo when recording', (_modifier, modifiers) => {
        renderPage(<SettingsShortcutsPage />)
        const send = screen.getByRole('button', { name: 'Send message · Alt + S' })
        fireEvent.click(send)
        fireEvent.keyDown(send, { key: 'Y', shiftKey: true, ...modifiers })

        expect(screen.getByRole('alert')).toBeInTheDocument()
        expect(localStorage.getItem(CHAT_SHORTCUTS_STORAGE_KEY)).toBeNull()
    })

    it('ignores a previously saved composer redo shortcut when loading the settings', () => {
        localStorage.setItem(CHAT_SHORTCUTS_STORAGE_KEY, JSON.stringify({ send: 'mod+shift+y', model: 'alt+m' }))
        renderPage(<SettingsShortcutsPage />)

        expect(screen.getByRole('button', { name: 'Send message · Alt + S' })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Cycle model · Alt + M' })).toBeInTheDocument()
    })

    it('navigates from the hub to a category route', () => {
        renderPage(<SettingsHubPage />)
        fireEvent.click(screen.getByRole('button', { name: /General/ }))
        expect(navigate).toHaveBeenCalledWith({ to: '/settings/general' })
    })

    it('hides Hub storage from tenant namespaces', () => {
        context.token = `x.${btoa(JSON.stringify({ ns: 'tenant' }))}.x`
        renderPage(<SettingsHubPage />)
        expect(screen.queryByText('Hub database usage')).not.toBeInTheDocument()
    })

    it('changes the application language inline', async () => {
        renderPage(<SettingsGeneralPage />)
        expect(screen.getByText('Companion')).toBeInTheDocument()
        expect(screen.getByText('Companion pairing')).toBeInTheDocument()
        expect(screen.getByText('Passkeys')).toBeInTheDocument()
        expect(await screen.findByText('Chrome on macOS')).toBeInTheDocument()
        expect(screen.getByText('Inactive: the access token was rotated after this passkey was added.')).toBeInTheDocument()
        expect(await screen.findByRole('checkbox', { name: 'Emit status summaries' })).toBeInTheDocument()
        expect(screen.getByRole('checkbox', { name: 'Show status summaries in chat' })).toBeInTheDocument()
        fireEvent.click(screen.getByRole('radio', { name: '简体中文' }))
        expect(localStorage.getItem('hapi-lang')).toBe('zh-CN')
        expect(screen.getByText('选择是否让受支持的智能体输出状态摘要，以及是否在聊天中显示。')).toBeInTheDocument()
    })

    it('restores automatic AI-search ranker selection after a disconnected pin', async () => {
        getHubSettings.mockResolvedValue({ ...hubSettingsFixture, aiSearchAgent: 'pi' })
        updateHubSettings.mockResolvedValue({ ...hubSettingsFixture, aiSearchAgent: 'auto' })
        getAiSearchAgents.mockResolvedValue({
            configuredAgent: 'pi', resolvedAgent: null,
            agents: [{ agent: 'provider', available: false }, { agent: 'claude', available: false }, { agent: 'pi', available: false }]
        })
        renderPage(<SettingsGeneralPage />)

        const pinned = await screen.findByRole('radio', { name: 'pi (unavailable)' })
        expect(pinned).toHaveAttribute('aria-checked', 'true')
        fireEvent.click(within(pinned.closest<HTMLElement>('[role="radiogroup"]')!).getByRole('radio', { name: 'Auto' }))
        await waitFor(() => expect(updateHubSettings).toHaveBeenCalledWith({ aiSearchAgent: 'auto' }))
    })

    it('can undo an offline AI search machine when no ranker is left', async () => {
        getHubSettings.mockResolvedValue({ ...hubSettingsFixture, aiSearchMachineId: 'gone' })
        updateHubSettings.mockResolvedValue({ ...hubSettingsFixture, aiSearchMachineId: null })
        getAiSearchAgents.mockResolvedValue({
            configuredAgent: 'auto', resolvedAgent: null, configuredMachineId: 'gone', machines: [],
            agents: [{ agent: 'codex', available: false, reason: 'machine_unavailable' }]
        })
        renderPage(<SettingsGeneralPage />)

        fireEvent.change(await screen.findByTestId('ai-search-machine'), { target: { value: '' } })
        await waitFor(() => expect(updateHubSettings).toHaveBeenCalledWith({ aiSearchMachineId: null }))
    })

    it('restores the saved AI search model and says so when a save fails', async () => {
        const saved = { ...hubSettingsFixture, aiSearchAgent: 'provider', aiSearchModels: { provider: 'old-model' } }
        getHubSettings.mockResolvedValue(saved)
        getAiSearchAgents.mockResolvedValue({
            configuredAgent: 'provider', resolvedAgent: 'provider', resolvedModel: 'old-model',
            agents: [{ agent: 'provider', available: true, model: 'old-model' }]
        })
        updateHubSettings.mockRejectedValueOnce(new Error('offline'))
        renderPage(<SettingsGeneralPage />)
        // Where Auto sends session history has to be visible next to the choice.
        expect(await screen.findByText(/Auto uses the hub provider if one is configured/)).toBeInTheDocument()
        const editModel = async () => {
            const input = await screen.findByTestId('ai-search-model-provider')
            fireEvent.change(input, { target: { value: 'new-model' } })
            fireEvent.blur(input)
        }

        await editModel()
        expect(await screen.findByRole('alert')).toHaveTextContent('Could not save this change')
        await waitFor(() => expect(screen.getByTestId('ai-search-model-provider')).toHaveValue('old-model'))

        updateHubSettings.mockResolvedValue({ ...saved, aiSearchModels: { provider: 'new-model' } })
        await waitFor(() => expect(screen.getByTestId('ai-search-model-provider')).toBeEnabled())
        await editModel()
        await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
        expect(updateHubSettings).toHaveBeenCalledTimes(2)
        await waitFor(() => expect(screen.getByTestId('ai-search-model-provider')).toHaveValue('new-model'))
    })

    it('explains and keeps summary generation separate from chat display', async () => {
        updateHubSettings.mockImplementation(async (patch: { sessionSummaryContract?: boolean; sessionSummaryInChat?: boolean }) => ({
            sessionSummaryContract: patch.sessionSummaryContract ?? false,
            sessionSummaryInChat: patch.sessionSummaryInChat ?? false,
        }))

        renderPage(<SettingsGeneralPage />)

        expect(await screen.findByRole('heading', { name: 'Session status summaries' })).toBeInTheDocument()
        expect(screen.getByText('Choose whether supported agents emit status summaries and whether they appear in chat.')).toBeInTheDocument()
        expect(await screen.findByRole('checkbox', { name: 'Emit status summaries' })).toBeInTheDocument()
        expect(screen.getByText('Off by default. When enabled, supported agents are asked to add a trailing AGENT_NOTIFY_SUMMARY line after each turn for notifications and background work records. Applies to new/resumed sessions. (Supported: Claude, Codex, OpenCode, remote Grok, Cursor ACP; not yet supported: local Grok)')).toBeInTheDocument()
        expect(screen.queryByRole('heading', { name: 'Chat display', level: 3 })).not.toBeInTheDocument()
        expect(screen.getByText('Only affects display in chat and copied content; it does not affect summary generation, notifications, or background work records. When on, a status row is shown; when off, it is hidden. Stored messages remain unchanged.')).toBeInTheDocument()

        fireEvent.click(screen.getByRole('checkbox', { name: 'Emit status summaries' }))
        await waitFor(() => {
            expect(updateHubSettings).toHaveBeenCalledWith({ sessionSummaryContract: true })
        })

        fireEvent.click(screen.getByRole('checkbox', { name: 'Show status summaries in chat' }))
        await waitFor(() => {
            expect(updateHubSettings).toHaveBeenCalledWith({ sessionSummaryInChat: true })
        })
    })

    it('sends hub settings saves one at a time, in edit order', async () => {
        let resolveFirst!: (value: unknown) => void
        updateHubSettings.mockReset()
        updateHubSettings.mockImplementationOnce(() => new Promise((done) => { resolveFirst = done }))
        updateHubSettings.mockResolvedValue(hubSettingsFixture)

        renderPage(<SettingsGeneralPage />)
        for (const flavor of ['codex', 'grok']) {
            const input = await screen.findByRole('textbox', { name: `Default models: ${flavor}` })
            fireEvent.focus(input)
            fireEvent.change(input, { target: { value: `${flavor}-next` } })
            fireEvent.blur(input)
        }

        // Give an unqueued second PUT the chance to start before counting.
        await act(() => new Promise((done) => setTimeout(done, 20)))
        expect(updateHubSettings).toHaveBeenCalledTimes(1)
        await act(async () => { resolveFirst(hubSettingsFixture) })
        await waitFor(() => expect(updateHubSettings).toHaveBeenLastCalledWith({ peerSpawnDefaults: { models: { grok: 'grok-next' } } }))
    })

    it('renders compact display controls without dropdown popovers', () => {
        renderPage(<SettingsDisplayPage />)
        expect(screen.getByRole('radio', { name: 'OLED Black' })).toBeInTheDocument()
        fireEvent.click(screen.getByRole('radio', { name: 'Nord' }))
        expect(setColorTheme).toHaveBeenCalledWith('nord')
        expect(screen.getByRole('radio', { name: '120%' })).toBeInTheDocument()
        expect(screen.getByRole('spinbutton', { name: 'Sessions Before Folding' })).toHaveValue(8)
        const appBadgeToggle = screen.getByRole('checkbox', { name: 'Taskbar unread badge' })
        expect(appBadgeToggle).not.toBeChecked()
        fireEvent.click(appBadgeToggle)
        expect(setAppBadgeEnabled).toHaveBeenCalledWith(true)
        expect(screen.getByRole('checkbox', { name: 'Show field labels' })).toBeChecked()
        expect(screen.getByRole('checkbox', { name: 'Agent icon' })).toBeChecked()
        expect(screen.getByRole('checkbox', { name: 'Project' })).toBeChecked()
        expect(screen.getByRole('checkbox', { name: 'Effort' })).toBeChecked()
        expect(screen.getByRole('checkbox', { name: 'Machine' })).toBeChecked()
        expect(screen.getByRole('checkbox', { name: 'Active time' })).toBeChecked()
        expect(screen.getByRole('checkbox', { name: 'Created time' })).not.toBeChecked()
        expect(screen.getByRole('checkbox', { name: 'Updated time' })).not.toBeChecked()
        fireEvent.click(screen.getByRole('checkbox', { name: 'Agent icon' }))
        expect(setSessionHeaderMetadata).toHaveBeenCalledWith('agentIcon', false)
        expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
        // Fixed session order removed — SessionListView owns list order (#2263).
        expect(screen.queryByRole('checkbox', { name: 'Fixed session order' })).not.toBeInTheDocument()
        expect(screen.getByRole('radio', { name: 'Long-running jobs' })).toBeInTheDocument()
    })

    it('keeps the session status description visible with its choice group', () => {
        renderPage(<SettingsDisplayPage />)

        const description = screen.getByText('Choose which status hints appear in the session list. Basic shows runtime state; Extended also shows permission, input, background-task, new-activity, and scheduled-message hints (clock icon).')
        const choices = screen.getByRole('radiogroup', { name: 'Session list status hints' })
        expect(screen.getByRole('radio', { name: 'Basic' })).toBeInTheDocument()
        expect(screen.getByRole('radio', { name: 'Extended' })).toBeInTheDocument()
        expect(description.parentElement?.parentElement).toBe(choices.parentElement)
        expect(description.compareDocumentPosition(choices) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    })

    it('keeps chat enum choices inline', async () => {
        renderPage(<SettingsChatPage />)
        fireEvent.click(screen.getByRole('radio', { name: 'Insert newline' }))
        expect(setComposerEnterBehavior).toHaveBeenCalledWith('newline')
        expect(screen.getByText('Combined Tool Use Background')).toBeInTheDocument()
        expect(await screen.findByRole('checkbox', { name: 'Automatically bridge transient model errors' })).toBeInTheDocument()
    })

    it('hides the auto-bridge setting from tenant namespaces', () => {
        context.token = `x.${btoa(JSON.stringify({ ns: 'tenant' }))}.x`
        renderPage(<SettingsChatPage />)
        expect(screen.queryByRole('checkbox', { name: 'Automatically bridge transient model errors' })).not.toBeInTheDocument()
        expect(getHubSettings).not.toHaveBeenCalled()
    })

    it('shows one three-level tool card control with a persistent live preview', () => {
        renderPage(<SettingsChatPage />)
        fireEvent.click(screen.getByRole('radio', { name: 'Insert newline' }))
        expect(setComposerEnterBehavior).toHaveBeenCalledWith('newline')

        expect(screen.getByRole('radiogroup', { name: 'Display Style' })).toBeInTheDocument()
        expect(screen.getByRole('radio', { name: 'Combined' })).toBeInTheDocument()
        expect(screen.getByRole('radio', { name: 'Combined' })).toBeChecked()
        expect(screen.getByRole('radio', { name: 'Compact' })).toBeInTheDocument()
        expect(screen.getByRole('radio', { name: 'Detailed' })).toBeInTheDocument()
        expect(screen.getByText('Combine consecutive tool calls into one card')).toBeInTheDocument()
        expect(screen.getByText('Edit project files')).toBeInTheDocument()
        expect(screen.getByText('Edit 2')).toBeInTheDocument()
        const groupedPreview = screen.getByTestId('tool-card-display-preview')
        const groupedPreviewContent = screen.getByTestId('tool-card-display-preview-content')
        expect(groupedPreview.className).toContain('bg-[var(--app-bg)]')
        expect(groupedPreviewContent.className).not.toContain('min-h-')
        expect(groupedPreviewContent).not.toHaveAttribute('inert')
        expect(groupedPreviewContent).not.toHaveAttribute('aria-hidden')

        fireEvent.click(within(groupedPreviewContent).getByText('Edit project files'))
        expect(within(groupedPreviewContent).getAllByText('Apply changes')).toHaveLength(2)

        fireEvent.click(screen.getByRole('radio', { name: 'Compact' }))
        expect(screen.getByText('Show each tool separately; terminal cards show commands only')).toBeInTheDocument()
        expect(screen.getByText('bun run test:web -- toolGroups.test.ts')).toBeInTheDocument()
        expect(screen.getByText('git diff --stat')).toBeInTheDocument()
        expect(screen.queryByText('12 tests passed')).not.toBeInTheDocument()

        fireEvent.click(screen.getByRole('radio', { name: 'Detailed' }))
        expect(screen.getByText('Show each tool separately; terminal cards include an output preview')).toBeInTheDocument()
        const detailedPreview = within(screen.getByTestId('tool-card-display-preview-content'))
        expect(detailedPreview.getByText('Input')).toBeInTheDocument()
        expect(detailedPreview.getByText('Result')).toBeInTheDocument()
        expect(detailedPreview.getByText('12 tests passed')).toBeInTheDocument()
        expect(screen.getByText('Combined Tool Use Background')).toBeInTheDocument()
    })

    it('only enables the Codex exploration collapse switch outside grouped mode', () => {
        renderPage(<SettingsChatPage />)

        const toggle = screen.getByRole('checkbox', { name: 'Collapse explored tool groups' })
        expect(toggle).toBeChecked()
        expect(toggle).toBeDisabled()
        expect(screen.getByText('Collapse Codex read and search activity; click to view details.')).toBeInTheDocument()

        fireEvent.click(screen.getByRole('radio', { name: 'Compact' }))
        expect(toggle).toBeEnabled()
        fireEvent.click(toggle)
        expect(setCodexExplorationCollapsed).toHaveBeenCalledWith(false)
    })

    it('renders the collapse-reasoning switch with its streaming behavior', () => {
        renderPage(<SettingsChatPage />)
        expect(screen.getByRole('checkbox', { name: 'Collapse reasoning by default' })).not.toBeChecked()
        expect(screen.getByText('Keep AI reasoning messages collapsed, including while streaming.')).toBeInTheDocument()
    })

    it('renders the updated collapse-reasoning copy in Chinese', () => {
        localStorage.setItem('hapi-lang', 'zh-CN')
        renderPage(<SettingsChatPage />)
        expect(screen.getByRole('checkbox', { name: '思考默认折叠' })).not.toBeChecked()
        expect(screen.getByText('AI 思考内容默认保持折叠，流式输出期间也不会自动展开。')).toBeInTheDocument()
    })

    it('renders About metadata on its own route page', () => {
        renderPage(<SettingsAboutPage />)
        expect(screen.queryByText('Companion')).not.toBeInTheDocument()
        expect(screen.getByText('App Version')).toBeInTheDocument()
        expect(screen.getByText(String(__APP_VERSION__))).toBeInTheDocument()
        expect(screen.getByText('Protocol Version')).toBeInTheDocument()
        expect(screen.getByRole('link', { name: 'hapi.run' })).toHaveAttribute('rel', 'noopener noreferrer')
    })

    it('reports an invalid settings import file and keeps current settings', async () => {
        localStorage.setItem('hapi-appearance', 'dark')
        const { container } = renderPage(<SettingsAboutPage />)
        expect(screen.getByRole('button', { name: 'Export' })).toBeInTheDocument()
        const input = container.querySelector('input[type="file"]') as HTMLInputElement
        fireEvent.change(input, { target: { files: [new File(['{}'], 'other.json', { type: 'application/json' })] } })
        expect(await screen.findByRole('alert')).toHaveTextContent('not a HAPI settings export')
        expect(localStorage.getItem('hapi-appearance')).toBe('dark')
    })

    it('links common voice settings to full-page voices and advanced pages', () => {
        renderPage(<SettingsVoicePage />)
        fireEvent.click(screen.getByRole('button', { name: /Voice/ }))
        expect(navigate).toHaveBeenCalledWith({ to: '/settings/voice/voices' })
        fireEvent.click(screen.getByRole('button', { name: /Advanced voice settings/ }))
        expect(navigate).toHaveBeenCalledWith({ to: '/settings/voice/advanced' })
    })

    it('selects a voice from the full-page picker', () => {
        renderPage(<SettingsVoiceVoicesPage />)
        fireEvent.click(screen.getByRole('radio', { name: /Jessica/ }))
        expect(setVoice).toHaveBeenCalledWith('voice-1')
    })

    it('keeps persona, tuning, and diagnostics on the advanced route page', () => {
        renderPage(<SettingsVoiceAdvancedPage />)
        expect(screen.getByText('Persona controls')).toBeInTheDocument()
        expect(screen.getByText('Sound controls')).toBeInTheDocument()
        expect(screen.getByText('Diagnostics controls')).toBeInTheDocument()
    })

    it('renders CLI account quotas and supports manual quota refresh on the usage page', async () => {
        renderPage(<SettingsUsagePage />)

        expect(await screen.findByText('CLI account quotas')).toBeInTheDocument()
        expect(await screen.findByText('dev@example.com')).toBeInTheDocument()
        expect(screen.getByText('Pro')).toBeInTheDocument()
        expect(screen.getByText('500 credits · 1 free reset')).toBeInTheDocument()
        expect(screen.getByText('82% remaining (18% used)')).toBeInTheDocument()
        expect(screen.getByText('Endpoint: https://any.s6o.org · Auth: apiKeyHelper')).toBeInTheDocument()

        fireEvent.click(screen.getByRole('button', { name: 'Refresh quotas' }))
        await waitFor(() => {
            expect(getUsageQuotas).toHaveBeenCalledWith(true)
        })
    })

    it('renders quota errors instead of the empty state and preserves existing quota cards when refresh fails', async () => {
        getUsageQuotas.mockRejectedValueOnce(new Error('Quota endpoint unreachable'))
        const firstRender = renderPage(<SettingsUsagePage />)

        expect(await screen.findByText('Quota endpoint unreachable')).toBeInTheDocument()
        expect(screen.queryByText('No online machines with installed CLI accounts')).not.toBeInTheDocument()
        firstRender.unmount()

        renderPage(<SettingsUsagePage />)
        expect(await screen.findByText('dev@example.com')).toBeInTheDocument()

        getUsageQuotas.mockRejectedValueOnce(new Error('Refresh quota timeout'))
        fireEvent.click(screen.getByRole('button', { name: 'Refresh quotas' }))

        expect(await screen.findByText('Refresh quota timeout')).toBeInTheDocument()
        expect(screen.getByText('dev@example.com')).toBeInTheDocument()
    })

    it('does not show or refetch the previous owner\'s cached usage after a same-tab account change', async () => {
        const queryClient = createQueryClient()
        const ownerPage = renderPage(<SettingsUsagePage />, queryClient)
        expect(await screen.findByText('dev@example.com')).toBeInTheDocument()
        expect(await screen.findByText('Processed tokens (cache included)')).toBeInTheDocument()
        ownerPage.unmount()

        context.token = `x.${btoa(JSON.stringify({ ns: 'tenant' }))}.x`
        renderPage(<SettingsUsagePage />, queryClient)

        expect(screen.queryByText('dev@example.com')).not.toBeInTheDocument()
        expect(screen.queryByText('Processed tokens (cache included)')).not.toBeInTheDocument()
        expect(screen.getByText('Only the hub owner can view this page.')).toBeInTheDocument()
        expect(getUsageSummary).toHaveBeenCalledTimes(1)
        expect(getUsageQuotas).toHaveBeenCalledTimes(1)
        const ownerKeys = queryClient.getQueryCache().getAll().filter((query) => query.state.data).map((query) => query.queryKey)
        expect(ownerKeys).toHaveLength(2)
        for (const key of ownerKeys) expect(key.slice(-2)).toEqual(['default', 'http://127.0.0.1:3006'])
    })

    it('keeps a quota refresh that outlives a hub switch out of the new hub\'s page', async () => {
        const queryClient = createQueryClient()
        const firstHubPage = renderPage(<SettingsUsagePage />, queryClient)
        expect(await screen.findByText('dev@example.com')).toBeInTheDocument()
        const firstHubQuotas = await getUsageQuotas.mock.results[0].value

        let finishRefresh: (quotas: unknown) => void = () => {}
        getUsageQuotas.mockReturnValueOnce(new Promise((resolve) => { finishRefresh = resolve }))
        fireEvent.click(screen.getByRole('button', { name: 'Refresh quotas' }))
        firstHubPage.unmount()

        // App.tsx clears the cache on a hub switch, which does not cancel the refresh.
        queryClient.clear()
        context.baseUrl = 'http://other-hub.local'
        getUsageQuotas.mockResolvedValueOnce({ machines: [], updatedAt: 1700000000000 })
        renderPage(<SettingsUsagePage />, queryClient)
        expect(await screen.findByText('No online machines with installed CLI accounts.')).toBeInTheDocument()

        await act(async () => {
            finishRefresh(firstHubQuotas)
            await new Promise((resolve) => setTimeout(resolve, 0))
        })
        expect(screen.queryByText('dev@example.com')).not.toBeInTheDocument()
    })
})
