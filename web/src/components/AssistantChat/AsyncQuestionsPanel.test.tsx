import { QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { createQueryClient } from '@/lib/query-client'
import { queryKeys } from '@/lib/query-keys'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ApiError, type ApiClient } from '@/api/client'
import type { AgentState } from '@/types/api'
import { CodexQuestionSubmissionProvider } from '@/components/ToolCard/CodexQuestionSubmission'
import { AsyncQuestionsPanel } from './AsyncQuestionsPanel'

vi.mock('@/hooks/usePlatform', () => ({
    usePlatform: () => ({ haptic: { notification: vi.fn(), selection: vi.fn() } })
}))
vi.mock('@/lib/use-translation', () => ({
    useTranslation: () => ({ t: (key: string) => key })
}))

function question(text: string, createdAt: number, isBlocking: unknown = false) {
    return {
        tool: 'request_user_input', toolCallId: `tool-${text}`, createdAt,
        arguments: { isBlocking, questions: [{ id: 'answer', question: text, options: [] }] }
    }
}

function receiptWrapper(requests: AgentState['requests']) {
    const client = createQueryClient()
    client.setQueryData(queryKeys.session('session-1'), { session: { id: 'session-1', agentState: { requests } } })
    return ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}><CodexQuestionSubmissionProvider>{children}</CodexQuestionSubmissionProvider></QueryClientProvider>
    )
}

function setup(requests: AgentState['requests']) {
    const approvePermission = vi.fn().mockResolvedValue(undefined)
    const denyPermission = vi.fn(async (_sessionId, requestId, options) => ({
        ok: true, acknowledgement: options?.instanceId ? { requestId, instanceId: options.instanceId } : undefined
    }))
    const props = {
        api: { approvePermission, denyPermission } as unknown as ApiClient,
        sessionId: 'session-1', requests, disabled: false, onRefresh: vi.fn()
    }
    return { ...render(<AsyncQuestionsPanel {...props} />, { wrapper: receiptWrapper(requests) }), props, approvePermission, denyPermission }
}

function expand() {
    fireEvent.click(screen.getByRole('button', { name: /chat.asyncQuestions.title/ }))
}

describe('AsyncQuestionsPanel', () => {
    it('focuses the requested answer without losing the other question draft', async () => {
        const { container, props, rerender } = setup({ first: question('First', 1), second: question('Second', 2) })
        rerender(<AsyncQuestionsPanel {...props} targetRequestId="first" targetVersion={1} focusAnswer />)
        const first = container.querySelector('[data-pending-request-id="first"] textarea')!
        await waitFor(() => expect(first).toHaveFocus())
        fireEvent.change(first, { target: { value: 'Draft for the first question' } })

        rerender(<AsyncQuestionsPanel {...props} targetRequestId="second" targetVersion={2} focusAnswer />)
        await waitFor(() => expect(container.querySelector('[data-pending-request-id="second"] textarea')).toHaveFocus())
        expect(first).toHaveValue('Draft for the first question')
    })

    it('focuses the first choice even when an answer note already exists', async () => {
        const request = question('Choose a region', 1)
        const { props, rerender } = setup({
            choose: {
                ...request,
                arguments: {
                    ...request.arguments,
                    questions: [{
                        ...request.arguments.questions[0],
                        options: [{ label: 'Europe' }, { label: 'Asia' }],
                        prefill: 'Existing note'
                    }]
                }
            }
        })
        rerender(<AsyncQuestionsPanel {...props} targetRequestId="choose" targetVersion={1} focusAnswer />)
        await waitFor(() => expect(screen.getByRole('radio', { name: 'Europe' })).toHaveFocus())
        expect(screen.getByRole('textbox')).toHaveValue('Existing note')
        expect(screen.getByRole('radio', { name: 'Europe' })).not.toBeChecked()
    })

    it('lists every optional question in time order without requiring transcript messages', () => {
        setup({
            later: question('Later question', 20),
            earlier: question('Earlier question', 10),
            blocking: question('Blocking question', 1, true),
            unknown: { tool: 'request_user_input', arguments: { questions: [] } },
            permission: { tool: 'Bash', arguments: { isBlocking: false } }
        })
        expect(screen.getByRole('button', { name: /chat.asyncQuestions.title/ })).toHaveTextContent('2')
        expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
        expand()
        expect(screen.getAllByText(/^(Earlier|Later) question$/, { selector: 'summary' }).map((node) => node.textContent))
            .toEqual(['Earlier question', 'Later question'])
        expect(screen.queryByText('Blocking question')).not.toBeInTheDocument()
        fireEvent.click(screen.getByText('Earlier question', { selector: 'summary' }))
        fireEvent.click(screen.getByText('Later question', { selector: 'summary' }))
        expect(screen.getAllByRole('button', { name: 'button.dismiss' })).toHaveLength(2)
    })

    it('preserves drafts across collapse and SSE updates, and answers using the request key', async () => {
        const { props, rerender, approvePermission } = setup({ request: question('Question', 1) })
        expand()
        fireEvent.click(screen.getByText('Question', { selector: 'summary' }))
        fireEvent.change(screen.getByRole('textbox'), { target: { value: 'My answer' } })
        expand()
        expect(screen.getByRole('button', { name: /chat.asyncQuestions.title/ })).toHaveAttribute('aria-expanded', 'false')
        expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
        rerender(<AsyncQuestionsPanel {...props} requests={structuredClone(props.requests)} />)
        expand()
        expect(screen.getByRole('textbox')).toHaveValue('My answer')
        fireEvent.click(screen.getByRole('button', { name: 'tool.submit' }))
        await waitFor(() => expect(approvePermission).toHaveBeenCalledExactlyOnceWith('session-1', 'request', {
            answers: { answer: { answers: ['user_note: My answer'] } }
        }))
        expect(props.onRefresh).toHaveBeenCalledOnce()
    })

    it('dismisses one issued request before hub removal and follows authoritative updates', async () => {
        const { props, rerender, denyPermission } = setup({ first: { ...question('First', 1), instanceId: 'first-issuance' }, second: question('Second', 2) })
        expand()
        fireEvent.click(screen.getByText('First', { selector: 'summary' }))
        fireEvent.click(within(screen.getByText('First', { selector: 'summary' }).parentElement!).getByRole('button', { name: 'button.dismiss' }))
        await waitFor(() => expect(props.onRefresh).toHaveBeenCalledOnce())
        expect(denyPermission).toHaveBeenCalledExactlyOnceWith('session-1', 'first', { instanceId: 'first-issuance' })
        expect(screen.queryByText('First')).not.toBeInTheDocument()
        rerender(<AsyncQuestionsPanel {...props} requests={{ second: question('Second', 2) }} />)
        expect(screen.queryByText('First')).not.toBeInTheDocument()
        expect(screen.getByRole('button', { name: /chat.asyncQuestions.title/ })).toHaveTextContent('1')
        rerender(<AsyncQuestionsPanel {...props} requests={{}} />)
        expect(screen.queryByRole('region')).not.toBeInTheDocument()
    })

    it.each([200, 404])('withdraws the same Codex answer form after HTTP %s while session state is stale', async (status) => {
        const requestId = 'codex-async-question:one'
        const approvePermission = status === 200
            ? vi.fn().mockResolvedValue({ ok: true, acknowledgement: { requestId, instanceId: 'first-issuance' } })
            : vi.fn().mockRejectedValue(new ApiError(
                'HTTP 404 Not Found: {"error":"Request not found"}', 404, 'Request not found', '{"error":"Request not found"}'
            ))
        const onRefresh = vi.fn()
        const other = question('Other', 2)
        const requests = { [requestId]: { ...question('Question', 1), instanceId: 'first-issuance' }, other }
        render(
            <AsyncQuestionsPanel
                api={{ approvePermission } as unknown as ApiClient}
                sessionId="session-1"
                requests={requests}
                disabled={false}
                onRefresh={onRefresh}
            />,
            { wrapper: receiptWrapper(requests) }
        )
        expand()
        const summary = screen.getByText('Question', { selector: 'summary' })
        fireEvent.click(summary)
        const form = within(summary.parentElement!)
        fireEvent.change(form.getByRole('textbox'), { target: { value: 'My answer' } })
        fireEvent.click(form.getByRole('button', { name: 'tool.submit' }))
        await waitFor(() => {
            expect(form.queryByRole('button', { name: 'tool.submit' })).not.toBeInTheDocument()
            if (status === 200) {
                expect(form.getByRole('status')).toHaveTextContent('tool.answerSentWaiting')
                expect(form.getByText('My answer')).toBeInTheDocument()
            } else {
                expect(screen.queryByText('Question', { selector: 'summary' })).not.toBeInTheDocument()
            }
        })
        expect(onRefresh).toHaveBeenCalledOnce()
        expect(screen.getByText('Other', { selector: 'summary' })).toBeVisible()

    })

    it('opens, scrolls to, focuses, and highlights a targeted live question', async () => {
        const onTargetConsumed = vi.fn()
        const requests = { first: question('First', 1), second: question('Second', 2) }
        const api = { approvePermission: vi.fn(), denyPermission: vi.fn() } as unknown as ApiClient
        const { container } = render(
            <AsyncQuestionsPanel
                api={api}
                sessionId="session-1"
                requests={requests}
                disabled={false}
                onRefresh={vi.fn()}
                targetRequestId="second"
                targetVersion={1}
                onTargetConsumed={onTargetConsumed}
            />
        )

        await waitFor(() => expect(onTargetConsumed).toHaveBeenCalledOnce())
        expect(screen.getByRole('button', { name: /chat.asyncQuestions.title/ })).toHaveAttribute('aria-expanded', 'true')
        const target = container.querySelector<HTMLDetailsElement>('[data-pending-request-id="second"]')
        expect(target).not.toBeNull()
        expect(target?.open).toBe(true)
        expect(target).toHaveFocus()
        expect(target?.className).toContain('ring-[#FF9500]/40')
    })

    it('expires the live-question highlight after the parent consumes the target', () => {
        vi.useFakeTimers()
        try {
            const api = { approvePermission: vi.fn(), denyPermission: vi.fn() } as unknown as ApiClient
            const requests = { second: question('Second', 2) }
            const onTargetConsumed = vi.fn()
            const props = {
                api,
                sessionId: 'session-1',
                requests,
                disabled: false,
                onRefresh: vi.fn(),
                onTargetConsumed,
            }
            const { container, rerender } = render(
                <AsyncQuestionsPanel {...props} targetRequestId="second" targetVersion={1} />
            )

            act(() => { vi.advanceTimersByTime(0) })
            expect(onTargetConsumed).toHaveBeenCalledOnce()
            rerender(<AsyncQuestionsPanel {...props} targetRequestId={undefined} targetVersion={1} />)

            const target = container.querySelector<HTMLDetailsElement>('[data-pending-request-id="second"]')
            expect(target?.className).toContain('ring-[#FF9500]/40')
            act(() => { vi.advanceTimersByTime(1_799) })
            expect(target?.className).toContain('ring-[#FF9500]/40')
            act(() => { vi.advanceTimersByTime(1) })
            expect(target?.className).not.toContain('ring-[#FF9500]/40')
        } finally {
            vi.useRealTimers()
        }
    })
    it('disables actions for inactive sessions and does not carry answers into another session', () => {
        const { props, rerender } = setup({ request: question('Question', 1) })
        expand()
        fireEvent.click(screen.getByText('Question', { selector: 'summary' }))
        fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Session one draft' } })
        rerender(<AsyncQuestionsPanel {...props} disabled />)
        expect(screen.getByRole('button', { name: 'tool.submit' })).toBeDisabled()
        expect(screen.getByRole('button', { name: 'button.dismiss' })).toBeDisabled()
        rerender(<AsyncQuestionsPanel {...props} sessionId="session-2" />)
        fireEvent.click(screen.getByText('Question', { selector: 'summary' }))
        expect(screen.getByRole('textbox')).toHaveValue('')
    })

    it.each([null, undefined, {}])('renders nothing with no optional requests (%s)', (requests) => {
        setup(requests)
        expect(screen.queryByRole('region')).not.toBeInTheDocument()
    })
})
