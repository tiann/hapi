import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { MACHINE_CAPABILITIES } from '@hapi/protocol/runnerCapabilities'
import { ApiError } from '@/api/client'
import { SessionChat } from './SessionChat'
import { AppContextProvider } from '@/lib/app-context'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider } from '@/lib/toast-context'
import type { ApiClient } from '@/api/client'
import type { DecryptedMessage, Machine, Session } from '@/types/api'
import type { ForkPreviewResponse } from '@hapi/protocol/forkBoundary'

vi.mock('@tanstack/react-router', async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    useNavigate: () => async () => {}
}))

class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
}
if (typeof globalThis.ResizeObserver === 'undefined') {
    ;(globalThis as Record<string, unknown>).ResizeObserver = ResizeObserverStub
}
if (typeof Element.prototype.scrollTo !== 'function') {
    Element.prototype.scrollTo = function scrollTo() {}
}

function userRow(id: string, seq: number, text: string): DecryptedMessage {
    return { id, seq, localId: `${id}-local`, createdAt: seq * 1000, invokedAt: seq * 1000,
        content: { role: 'user', content: { type: 'text', text } } }
}
function agentRow(id: string, seq: number, text: string): DecryptedMessage {
    return { id, seq, localId: `${id}-local`, createdAt: seq * 1000,
        content: { role: 'agent', content: { type: 'codex', data: { type: 'message', message: text } } } }
}

// Three complete rounds: anchors are u2 (round 1 kept) and u3 (rounds 1+2
// kept); the first turn has no completed round before it and the last round's
// user row is the latest boundary, which DSH does not offer (no current fork).
const baseRows: DecryptedMessage[] = [
    userRow('u1', 1, 'first question'),
    agentRow('a1', 2, 'first answer'),
    userRow('u2', 3, 'second question'),
    agentRow('a2', 4, 'second answer'),
    userRow('u3', 5, 'third question'),
    agentRow('a3', 6, 'third answer')
]

function makeSession(active: boolean): Session {
    return {
        id: 'ses-1',
        active,
        thinking: false,
        activeTurnStartedAt: null,
        metadata: {
            flavor: 'dsh',
            machineId: 'm1',
            dshSessionId: 'dsh-native-1',
            path: '/work',
            host: 'host-1'
        }
    } as unknown as Session
}

function machinesWithCapability(capability: string | null): Machine[] {
    const machine = {
        id: 'm1', namespace: 'ns', seq: 1, createdAt: 1, updatedAt: 1, active: true, activeAt: 1,
        metadata: capability ? { host: 'h', platform: 'darwin', happyCliVersion: '1', capabilities: [capability] } : null,
        metadataVersion: 1, runnerState: null, runnerStateVersion: 1
    } as unknown as Machine
    return [machine]
}

const messagePreview: ForkPreviewResponse = {
    mode: 'message',
    boundary: { v: 1, mode: 'message', messageLocalId: 'u2-local', epoch: 1, tailSeq: 6 },
    keptTail: [baseRows[0], baseRows[1]],
    excluded: baseRows.slice(2),
    counts: { kept: 2, excluded: 4 }
}

describe('DSH historical message fork in the chat', () => {
    afterEach(() => {
        cleanup()
        vi.restoreAllMocks()
    })

    function shell(options: {
        session: Session
        machines: Machine[]
        forkPreview: ReturnType<typeof vi.fn>
        fork: ReturnType<typeof vi.fn>
    }): ReactNode {
        const api = {
            forkConversation: options.fork,
            rewindConversation: vi.fn(),
            forkPreview: options.forkPreview,
            getMachines: vi.fn(async () => ({ machines: options.machines })),
            getMachineAgentQuotas: vi.fn(async () => { throw new Error('quotas unavailable') }),
            fetchTranscriptionProviders: vi.fn(async () => [])
        } as unknown as ApiClient
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        return (
            <QueryClientProvider client={queryClient}>
                <AppContextProvider value={{ api, token: 'token', baseUrl: '' }}>
                <I18nProvider>
                    <ToastProvider>
                        <SessionChat
                            api={api}
                            session={options.session}
                            messages={baseRows}
                            messagesWarning={null}
                            hasMoreMessages={false}
                            isSyncingTail={false}
                            isCatchingUpFromCache={false}
                            cachedTailFirstFrame={false}
                            isLoadingMoreMessages={false}
                            isSending={false}
                            viewMode="tail"
                            messagesVersion={0}
                            historyVersion={0}
                            tailRevision={0}
                            onBack={() => {}}
                            onRefresh={() => {}}
                            onLoadMore={async () => 'terminal-stop' as never}
                            onCancelLoadMore={() => {}}
                            onSend={async () => false}
                            onViewModeChange={() => {}}
                            onJumpToTail={() => {}}
                        />
                    </ToastProvider>
                </I18nProvider>
                </AppContextProvider>
            </QueryClientProvider>
        )
    }

    async function openPreviewFromAssistantCard(options: { session?: Session } = {}) {
        const fork = vi.fn(async () => ({ sessionId: 'ses-child' }))
        const forkPreview = vi.fn(async () => messagePreview)
        const session = options.session ?? makeSession(true)
        render(shell({ session, machines: machinesWithCapability(MACHINE_CAPABILITIES.DshHistoricalFork), forkPreview, fork }))
        // The round-1 assistant card carries the entry; its anchor is the
        // next user row (u2), so the fork keeps the complete first round.
        const forkButtons = await screen.findAllByRole('button', { name: 'Fork' })
        expect(forkButtons.length).toBe(4)
        fireEvent.click(forkButtons[0])
        await screen.findByTestId('fork-preview-thread')
        return { fork, forkPreview }
    }

    it('shows historical fork entries once the machine is online with the capability', async () => {
        const fork = vi.fn(async () => ({ sessionId: 'ses-child' }))
        const forkPreview = vi.fn(async () => messagePreview)
        render(shell({ session: makeSession(true), machines: machinesWithCapability(MACHINE_CAPABILITIES.DshHistoricalFork), forkPreview, fork }))

        // The u2/u3 user rows and the round-1/round-2 assistant cards (each
        // card maps to the next user row). No current fork anywhere — the
        // latest boundary is the last assistant card, which has no following
        // user row to anchor, and rewind is not offered for DSH.
        await waitFor(() => expect(screen.queryAllByRole('button', { name: 'Fork' })).toHaveLength(4))
        expect(screen.queryAllByRole('button', { name: 'Rewind' })).toHaveLength(0)
    })

    it('hides every entry while the runner lacks the capability flag (old runner)', async () => {
        const fork = vi.fn(async () => ({ sessionId: 'ses-child' }))
        const forkPreview = vi.fn(async () => messagePreview)
        const api = render(shell({ session: makeSession(true), machines: [], forkPreview, fork }))
        void api
        await screen.findAllByText(/first question/)
        expect(screen.queryAllByRole('button', { name: 'Fork' })).toHaveLength(0)
        expect(forkPreview).not.toHaveBeenCalled()
    })

    it('maps an assistant card action to the next user localId and confirms with the boundary token', async () => {
        const { fork, forkPreview } = await openPreviewFromAssistantCard()

        expect(forkPreview).toHaveBeenCalledWith('ses-1', 'message', 'u2-local')
        // The cut is before the selected user: the boundary box quotes u2 and
        // the DSH note explains the previous-completed-round semantics, the
        // same working directory and no file rollback.
        expect(within(screen.getByTestId('fork-preview-boundary-message')).getByText('second question')).toBeTruthy()
        expect(screen.getByTestId('fork-preview-dsh-note').textContent).toMatch(/previous completed round/)
        expect(screen.getByTestId('fork-preview-dsh-note').textContent).toMatch(/same working directory/)

        fireEvent.click(screen.getByTestId('fork-preview-confirm'))
        await waitFor(() => expect(fork).toHaveBeenCalled())
        expect(fork).toHaveBeenCalledWith('ses-1', 'u2-local', false, messagePreview.boundary)
        await waitFor(() => expect(screen.queryByTestId('fork-preview-thread')).toBeNull())
    })

    it('offers the entries on an archived dsh session while the source runner is online', async () => {
        const fork = vi.fn(async () => ({ sessionId: 'ses-child' }))
        const forkPreview = vi.fn(async () => messagePreview)
        render(shell({ session: makeSession(false), machines: machinesWithCapability(MACHINE_CAPABILITIES.DshHistoricalFork), forkPreview, fork }))

        await waitFor(() => expect(screen.queryAllByRole('button', { name: 'Fork' })).toHaveLength(4))
        fireEvent.click((await screen.findAllByRole('button', { name: 'Fork' }))[0])
        await screen.findByTestId('fork-preview-thread')
        expect(forkPreview).toHaveBeenCalledWith('ses-1', 'message', 'u2-local')
    })

    it('closes the flow and hides the entries when an old hub answers 404, without the legacy confirm', async () => {
        const fork = vi.fn(async () => ({ sessionId: 'ses-child' }))
        const forkPreview = vi.fn(async () => { throw new ApiError('HTTP 404 Not Found', 404) })
        render(shell({ session: makeSession(true), machines: machinesWithCapability(MACHINE_CAPABILITIES.DshHistoricalFork), forkPreview, fork }))

        fireEvent.click((await screen.findAllByRole('button', { name: 'Fork' }))[0])
        await waitFor(() => expect(forkPreview).toHaveBeenCalled())

        // No legacy token-less confirm dialog, no fork error dialog: the entry
        // itself was a false positive on this hub and disappears for this
        // session visit.
        await waitFor(() => expect(screen.queryAllByRole('button', { name: 'Fork' })).toHaveLength(0))
        expect(screen.queryByTestId('fork-preview-thread')).toBeNull()
        expect(screen.queryByRole('dialog', { name: 'Fork conversation' })).toBeNull()
        expect(fork).not.toHaveBeenCalled()
    })

    it('keeps hub rejections visible as an error dialog instead of hiding the entry', async () => {
        const fork = vi.fn(async () => ({ sessionId: 'ses-child' }))
        const forkPreview = vi.fn(async () => {
            throw new ApiError('HTTP 409 Conflict: {"error":"The source runner must be online and support DSH historical fork"}', 409, undefined, '{"error":"The source runner must be online and support DSH historical fork"}')
        })
        render(shell({ session: makeSession(true), machines: machinesWithCapability(MACHINE_CAPABILITIES.DshHistoricalFork), forkPreview, fork }))

        fireEvent.click((await screen.findAllByRole('button', { name: 'Fork' }))[0])
        const errorDialog = await screen.findByRole('dialog', { name: 'Fork conversation' })
        expect(within(errorDialog).getByText(/The source runner must be online/)).toBeTruthy()
        expect(screen.queryByTestId('fork-preview-thread')).toBeNull()
        // Any other 409 must stay visible and must not hide the entry: a new
        // hub answers conditions the operator can act on (runner back
        // online). The dialog's aria-hidden overlay hides the rows while it
        // is open, so dismiss it and check the entries survived.
        fireEvent.click(within(errorDialog).getByRole('button', { name: 'Close' }))
        await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Fork conversation' })).toBeNull())
        expect(screen.getAllByRole('button', { name: 'Fork' })).toHaveLength(4)
    })

    it.each([
        ['active session message-fork guard', 'Historical fork is not supported for this session', true],
        ['archived session inactive-fork guard', 'Inactive fork requires a Codex session with native history and a machine binding', false],
    ])('hides the entry when an old hub with the routes but no DSH branch answers the %s', async (_label, refusal, active) => {
        const fork = vi.fn(async () => ({ sessionId: 'ses-child' }))
        const forkPreview = vi.fn(async () => {
            throw new ApiError(`HTTP 409 Conflict: {"error":"${refusal}"}`, 409, undefined, `{"error":"${refusal}"}`)
        })
        render(shell({ session: makeSession(active), machines: machinesWithCapability(MACHINE_CAPABILITIES.DshHistoricalFork), forkPreview, fork }))

        fireEvent.click((await screen.findAllByRole('button', { name: 'Fork' }))[0])
        // Same treatment as the 404: the flow closes and the entry hides —
        // not an error dialog, not a legacy confirm.
        await waitFor(() => expect(screen.queryAllByRole('button', { name: 'Fork' })).toHaveLength(0))
        expect(screen.queryByTestId('fork-preview-thread')).toBeNull()
        expect(screen.queryByRole('dialog', { name: 'Fork conversation' })).toBeNull()
        expect(fork).not.toHaveBeenCalled()
    })

    it('closes the flow and hides the entry when the confirm is refused by an old hub without the DSH branch', async () => {
        const refusal = 'Historical fork is not supported for this session'
        const fork = vi.fn(async () => {
            throw new ApiError(`HTTP 409 Conflict: {"error":"${refusal}"}`, 409, undefined, `{"error":"${refusal}"}`)
        })
        const forkPreview = vi.fn(async () => messagePreview)
        render(shell({ session: makeSession(true), machines: machinesWithCapability(MACHINE_CAPABILITIES.DshHistoricalFork), forkPreview, fork }))

        fireEvent.click((await screen.findAllByRole('button', { name: 'Fork' }))[0])
        await screen.findByTestId('fork-preview-thread')

        fireEvent.click(screen.getByTestId('fork-preview-confirm'))
        await waitFor(() => expect(fork).toHaveBeenCalledTimes(1))
        // The confirm's old-hub refusal closes the dialog and hides the entry
        // instead of lingering as an in-dialog error.
        await waitFor(() => expect(screen.queryAllByRole('button', { name: 'Fork' })).toHaveLength(0))
        expect(screen.queryByTestId('fork-preview-thread')).toBeNull()
        expect(screen.queryByTestId('fork-preview-error')).toBeNull()
    })

    it('suppresses the entry for non-dsh flavors even when the machine has the capability', async () => {
        const fork = vi.fn(async () => ({ sessionId: 'ses-child' }))
        const forkPreview = vi.fn(async () => messagePreview)
        const session = { ...makeSession(true), metadata: { flavor: 'codex', machineId: 'm1', codexSessionId: 'codex-1' } } as unknown as Session
        render(shell({ session, machines: machinesWithCapability(MACHINE_CAPABILITIES.DshHistoricalFork), forkPreview, fork }))

        await screen.findAllByText(/first question/)
        expect(screen.queryAllByRole('button', { name: 'Fork' })).toHaveLength(0)
        expect(screen.queryAllByRole('button', { name: 'Rewind' })).toHaveLength(0)
        expect(forkPreview).not.toHaveBeenCalled()
    })
})
