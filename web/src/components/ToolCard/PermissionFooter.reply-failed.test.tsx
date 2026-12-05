import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, ApiTimeoutError, type ApiClient } from '@/api/client'

vi.mock('@/hooks/usePlatform', () => ({
    usePlatform: () => ({ haptic: { notification: vi.fn(), selection: vi.fn() } })
}))
vi.mock('@/lib/use-translation', () => ({
    useTranslation: () => ({
        t: (key: string, params?: Record<string, string | number>) => (params ? `${key} ${JSON.stringify(params)}` : key),
    })
}))
vi.mock('@/lib/message-window-store', () => ({
    recoverWindowAfterGapResume: vi.fn(async () => {}),
}))

import { recoverWindowAfterGapResume } from '@/lib/message-window-store'
import { PermissionFooter } from './PermissionFooter'

const recover = vi.mocked(recoverWindowAfterGapResume)

function renderFooter(answerWith: unknown) {
    const api = {
        approvePermission: vi.fn().mockRejectedValueOnce(answerWith).mockResolvedValue(undefined),
        denyPermission: vi.fn().mockResolvedValue(undefined),
    }
    const onDone = vi.fn()
    render(
        <PermissionFooter
            api={api as unknown as ApiClient}
            sessionId="session-1"
            metadata={{ path: '/tmp/project', host: 'localhost', flavor: 'claude' } as never}
            tool={{
                id: 'tool-1',
                name: 'Bash',
                state: 'pending',
                input: { command: 'rm -rf /tmp/x' },
                createdAt: 1,
                startedAt: null,
                completedAt: null,
                execStartedAt: null,
                execCompletedAt: null,
                description: null,
                permission: { id: 'perm-1', status: 'pending' },
            } as never}
            disabled={false}
            onDone={onDone}
        />
    )
    return { api, onDone }
}

const gone = () => {
    const body = JSON.stringify({ error: 'Request not found' })
    return new ApiError(`HTTP 404 Not Found: ${body}`, 404, 'Request not found', body)
}

describe('PermissionFooter when the hub did not take the answer', () => {
    beforeEach(() => recover.mockClear())

    it('asks for the conversation again and says the agent is no longer waiting when the hub says the request is gone', async () => {
        const { api, onDone } = renderFooter(gone())

        fireEvent.click(screen.getByRole('button', { name: 'tool.allow' }))

        await waitFor(() => expect(screen.getByText('tool.requestGone')).toBeInTheDocument())
        expect(screen.queryByText(/HTTP 404/)).not.toBeInTheDocument()
        expect(recover).toHaveBeenCalledWith(api, 'session-1')
        expect(onDone).toHaveBeenCalled()
        // The answer can be given again all the same, should the conversation say the agent still waits.
        await waitFor(() => expect(screen.getByRole('button', { name: 'tool.allow' })).toBeEnabled())
    })

    it('asks for the conversation again and says in the page\'s words for how long it waited when the page stopped waiting', async () => {
        const { api, onDone } = renderFooter(new ApiTimeoutError('POST', 30_000))

        fireEvent.click(screen.getByRole('button', { name: 'tool.allow' }))

        await waitFor(() => expect(screen.getByText('request.noAnswer {"seconds":30}')).toBeInTheDocument())
        expect(screen.queryByText(/No answer from the hub/)).not.toBeInTheDocument()
        expect(recover).toHaveBeenCalledWith(api, 'session-1')
        expect(onDone).toHaveBeenCalled()
    })

    it('asks for the conversation again when the line failed, and does not show what fetch says of it', async () => {
        renderFooter(new TypeError('Failed to fetch'))

        fireEvent.click(screen.getByRole('button', { name: 'tool.allow' }))

        await waitFor(() => expect(screen.getByText('request.unreachable')).toBeInTheDocument())
        expect(screen.queryByText('Failed to fetch')).not.toBeInTheDocument()
        expect(recover).toHaveBeenCalledTimes(1)
    })

    it('leaves the card as it is, with the hub\'s reason, when the hub says nothing was asked of the agent', async () => {
        const body = JSON.stringify({ error: 'Session is inactive', code: 'session_inactive' })
        const { onDone } = renderFooter(new ApiError(`HTTP 409 Conflict: ${body}`, 409, 'session_inactive', body))

        fireEvent.click(screen.getByRole('button', { name: 'tool.allow' }))

        await waitFor(() => expect(screen.getByText('Session is inactive')).toBeInTheDocument())
        expect(recover).not.toHaveBeenCalled()
        expect(onDone).not.toHaveBeenCalled()
    })
})
