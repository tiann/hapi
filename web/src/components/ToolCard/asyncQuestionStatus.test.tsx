import { QueryClientProvider } from '@tanstack/react-query'
import { CODEX_ASYNC_QUESTION_REQUEST_PREFIX, CODEX_QUESTION_REISSUED } from '@hapi/protocol/rpcMethods'
import { createQueryClient } from '@/lib/query-client'
import { queryKeys } from '@/lib/query-keys'
import { CodexQuestionSubmissionProvider } from './CodexQuestionSubmission'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ApiError, type ApiClient } from '@/api/client'
import type { ToolCallBlock, ToolPermission } from '@/chat/types'
import { ToolCard } from './ToolCard'
import { permissionFooterContent } from './PermissionFooter'
import { I18nProvider } from '@/lib/i18n-context'

const asyncInput = { isBlocking: false, questions: [{ id: 'q', question: 'Optional question', options: [] }] }
const claudeInput = {
    questions: [{
        header: 'Database',
        multiSelect: false,
        options: [{ description: 'Local file', label: 'SQLite' }, { description: 'Server', label: 'Postgres' }],
        question: 'Which database?'
    }]
}

// A pending question keeps the 'running' tool state until its reply lands in
// the transcript (reducerTools seeds running from the pending permission), so
// the pending fixture models running with no completion time.
function question(status: ToolPermission['status'], reason?: string, name: 'request_user_input' | 'AskUserQuestion' = 'request_user_input'): ToolCallBlock {
    return {
        kind: 'tool-call', id: 'q', localId: null, createdAt: 1_000,
        tool: {
            id: 'q', name, state: status === 'pending' ? 'running' : 'completed',
            input: name === 'request_user_input' ? asyncInput : claudeInput,
            createdAt: 1_000, startedAt: 1_000, completedAt: status === 'pending' ? null : 2_000,
            execStartedAt: null, execCompletedAt: null, description: null,
            permission: { id: 'request-q', status, ...(reason ? { reason } : {}) }
        }, children: []
    }
}

function card(block: ToolCallBlock, api = {} as ApiClient) {
    return <I18nProvider>
        <ToolCard api={api} sessionId="session-1" metadata={null} terminalToolDisplayMode="compact" disabled={false} onDone={() => {}} block={block} />
    </I18nProvider>
}

describe('async question transcript status', () => {
    it('shows processing in the header after an answer is acknowledged, then shows completion', () => {
        const block = question('pending')
        block.tool.state = 'pending'
        const { rerender } = render(card(block))
        const header = () => screen.getByRole('button', { expanded: false })
        expect(header().querySelector('.text-amber-600 svg rect')).toBeInTheDocument()

        rerender(card({
            ...block,
            tool: { ...block.tool, permission: {
                ...block.tool.permission!, status: 'resolved', answerSubmitted: true, answers: { q: { answers: ['Web'] } }
            } }
        }))
        expect(screen.getByText('Answer sent. Waiting for the agent.')).toBeVisible()
        expect(header().querySelector('svg.animate-spin')).toBeInTheDocument()
        expect(header().querySelector('.text-amber-600')).not.toBeInTheDocument()

        rerender(card(question('resolved')))
        expect(header().querySelector('.text-emerald-600')).toBeInTheDocument()
        expect(header().querySelector('svg.animate-spin')).not.toBeInTheDocument()
    })

    it.each(['dismissed', 'missing', 'reissued'])('shows a closed header for a %s receipt', async (outcome) => {
        const id = `${CODEX_ASYNC_QUESTION_REQUEST_PREFIX}q`
        const instanceId = 'issuance'
        const block = question('pending')
        block.tool.state = 'pending'
        block.tool.permission = { id, instanceId, status: 'pending' }
        const api = {
            denyPermission: vi.fn().mockResolvedValue({ ok: true, acknowledgement: { requestId: id, instanceId } }),
            approvePermission: vi.fn().mockRejectedValue(outcome === 'missing'
                ? new ApiError('HTTP 404 Not Found: {"error":"Request not found"}', 404, 'Request not found', '{"error":"Request not found"}')
                : new ApiError('Question was reissued', 409, CODEX_QUESTION_REISSUED))
        } as unknown as ApiClient
        const client = createQueryClient()
        client.setQueryData(queryKeys.session('session-1'), {
            session: { id: 'session-1', agentStateVersion: 1, agentState: {
                requests: { [id]: { tool: 'request_user_input', arguments: asyncInput, instanceId } }
            } }
        })
        render(<QueryClientProvider client={client}>
            <CodexQuestionSubmissionProvider>{card(block, api)}</CodexQuestionSubmissionProvider>
        </QueryClientProvider>)
        const header = () => screen.getByRole('button', { expanded: false })
        expect(header().querySelector('.text-amber-600 svg rect')).toBeInTheDocument()

        if (outcome === 'dismissed') {
            fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
        } else {
            fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Web' } })
            fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
        }

        await waitFor(() => expect(screen.queryByRole('button', { name: 'Dismiss' })).not.toBeInTheDocument())
        if (outcome === 'dismissed') expect(screen.getByText('Canceled')).toBeVisible()
        expect(header().querySelector('.text-amber-600')).not.toBeInTheDocument()
        expect(header().querySelector('svg line')).toBeInTheDocument()
        expect(header().querySelector('svg.animate-spin')).not.toBeInTheDocument()
    })

    it('uses the closed receipt in details without a pending placeholder', async () => {
        const id = `${CODEX_ASYNC_QUESTION_REQUEST_PREFIX}q`
        const instanceId = 'issuance'
        const block = question('pending')
        block.tool.state = 'pending'
        block.tool.permission = { id, instanceId, status: 'pending' }
        const api = {
            denyPermission: vi.fn().mockResolvedValue({ ok: true, acknowledgement: { requestId: id, instanceId } })
        } as unknown as ApiClient
        const client = createQueryClient()
        client.setQueryData(queryKeys.session('session-1'), {
            session: { id: 'session-1', agentStateVersion: 1, agentState: {
                requests: { [id]: { tool: 'request_user_input', arguments: asyncInput, instanceId } }
            } }
        })
        render(<QueryClientProvider client={client}>
            <CodexQuestionSubmissionProvider>{card(block, api)}</CodexQuestionSubmissionProvider>
        </QueryClientProvider>)
        fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
        await waitFor(() => expect(screen.queryByRole('button', { name: 'Dismiss' })).not.toBeInTheDocument())

        fireEvent.click(screen.getByRole('button', { expanded: false }))
        const dialog = await screen.findByRole('dialog')
        expect(within(dialog).getAllByText('Optional question').length).toBeGreaterThan(0)
        expect(within(dialog).queryByText('Waiting for permission…')).not.toBeInTheDocument()
    })

    it('shows Canceled and removes reply controls once a dismissal settles without a reason', () => {
        const { rerender } = render(card(question('pending')))
        expect(screen.getByRole('button', { name: 'Dismiss' })).toBeVisible()

        rerender(card(question('canceled')))
        expect(screen.getByText('Canceled')).toBeVisible()
        expect(screen.getByText('Optional question')).toBeVisible()
        expect(screen.queryByRole('button', { name: 'Dismiss' })).not.toBeInTheDocument()
        expect(screen.queryByRole('button', { name: 'Submit' })).not.toBeInTheDocument()
        expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    })

    it('shows a supplied cancellation reason when loading historical questions', () => {
        render(card(question('canceled', 'Request withdrawn')))
        expect(screen.getByText('Canceled: Request withdrawn')).toBeVisible()
    })

    it('keeps other settled permissions unchanged', () => {
        expect(permissionFooterContent({ id: 'p', status: 'canceled' }, 'Bash', {})).toBeNull()
        expect(permissionFooterContent({ id: 'p', status: 'denied' }, 'Bash', {})).toBeNull()
        expect(permissionFooterContent({ id: 'p', status: 'approved' }, 'Bash', {})).toBeNull()
        expect(permissionFooterContent({ id: 'p', status: 'canceled', reason: 'Aborted' }, 'Bash', {})).toBe('reason')
        expect(permissionFooterContent({ id: 'p', status: 'resolved' }, 'request_user_input', asyncInput)).toBe('status')
    })

    it('shows the waiting sentence in the open answer area without timing labels', () => {
        render(card(question('pending')))
        expect(screen.getByText('Waiting for your reply')).toBeVisible()
        expect(screen.queryByText('Started')).toBeNull()
        expect(screen.queryByText('Duration')).toBeNull()
    })

    it('carries the waiting sentence in the open answer area, not the header', () => {
        const { container } = render(card(question('pending')))
        const waiting = screen.getByText('Waiting for your reply')
        expect(waiting.closest('div[class*="rounded-lg"]')).not.toBeNull()
        expect(waiting).toHaveClass('mb-2')
        const cardRoot = waiting.closest('div[class*="rounded-[20px]"]')
        expect(cardRoot).not.toBeNull()
        expect(cardRoot!.firstElementChild!.contains(waiting)).toBe(false)
    })

    it('counts the elapsed waiting time in the status row while pending', () => {
        const { container } = render(card(question('pending')))
        const elapsed = container.querySelector('span[title*="Duration"]')
        expect(elapsed).not.toBeNull()
        expect(elapsed!.parentElement).toHaveClass('items-center')
        expect(elapsed!.parentElement).toHaveClass('shrink-0')
    })

    it('does the same for Claude-shaped pending questions', () => {
        const { container } = render(card(question('pending', undefined, 'AskUserQuestion')))
        const waiting = screen.getByText('Waiting for your reply')
        expect(waiting.closest('div[class*="rounded-2xl"]')).not.toBeNull()
        const cardRoot = waiting.closest('div[class*="rounded-[20px]"]')
        expect(cardRoot!.firstElementChild!.contains(waiting)).toBe(false)
        expect(container.querySelector('span[title*="Duration"]')).not.toBeNull()
    })
})

// A synthesized pending question card has no transcript tool-call: the
// reducer builds it from the agentState request alone (state 'pending',
// startedAt null — reducerTools seeds exactly that shape), so the waiting
// count can only come from the permission request's own createdAt, the
// moment the question was asked.
function synthesizedPendingQuestion(createdAt: number | null): ToolCallBlock {
    return {
        kind: 'tool-call', id: 'synth-q', localId: null, createdAt: 40_000,
        tool: {
            id: 'synth-q', name: 'AskUserQuestion', state: 'pending',
            input: claudeInput,
            createdAt: 40_000, startedAt: null, completedAt: null,
            execStartedAt: null, execCompletedAt: null, description: null,
            permission: { id: 'request-synth', status: 'pending', ...(createdAt != null ? { createdAt } : {}) }
        }, children: []
    }
}

describe('synthesized pending question timing', () => {
    it('counts the wait from the permission createdAt when the transcript has not loaded', () => {
        const askedAt = Date.now() - 5_000
        const { container } = render(card(synthesizedPendingQuestion(askedAt)))
        const elapsed = container.querySelector('span[title*="Duration"]')
        expect(elapsed).not.toBeNull()
        const seconds = Number.parseFloat(elapsed!.textContent ?? '0')
        expect(seconds).toBeGreaterThanOrEqual(4)
        expect(seconds).toBeLessThanOrEqual(7)
    })

    it('shows no time when the permission carries no createdAt', () => {
        const { container } = render(card(synthesizedPendingQuestion(null)))
        expect(container.querySelector('span[title*="Duration"]')).toBeNull()
        expect(container.textContent).not.toMatch(/0\.0s/)
    })
})

    it('hides the question text from the header while pending; the open body shows it', () => {
        render(card(question('pending')))
        expect(screen.getAllByText('Optional question')).toHaveLength(1)
    })

    it('shows the question text in the header again once the question settles', () => {
        render(card(question('resolved')))
        expect(screen.getByText('Optional question')).toBeVisible()
    })

    it('keeps the timing summary once the question settles', () => {
        render(card(question('resolved')))
        expect(screen.queryByText('Waiting for your reply')).toBeNull()
    })
