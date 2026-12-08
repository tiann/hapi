import { describe, expect, it, vi } from 'vitest'
import { ApiError, ApiTimeoutError, type ApiClient } from '@/api/client'

vi.mock('@/lib/message-window-store', () => ({
    recoverWindowAfterGapResume: vi.fn(async () => {}),
}))

import { recoverWindowAfterGapResume } from '@/lib/message-window-store'
import { permissionReplyFailed } from './permissionReply'

const recover = vi.mocked(recoverWindowAfterGapResume)
const t = (key: string, params?: Record<string, string | number>) => (
    key === 'request.noAnswer' ? `no answer in ${params?.seconds}s` : key
)

function refuse(status: number, body: Record<string, unknown>): ApiError {
    const text = JSON.stringify(body)
    return new ApiError(`HTTP ${status}: ${text}`, status, typeof body.code === 'string' ? body.code : typeof body.error === 'string' ? body.error : undefined, text)
}

function run(error: unknown) {
    const context = { api: {} as ApiClient, sessionId: 'session-1', onDone: vi.fn() }
    const message = permissionReplyFailed(error, context, t)
    return { message, context }
}

describe('permissionReplyFailed', () => {
    it('asks for the conversation again and says it in the page\'s words when the page stopped waiting for the answer', () => {
        const { message, context } = run(new ApiTimeoutError('POST', 30_000))
        expect(recover).toHaveBeenLastCalledWith(context.api, 'session-1')
        expect(context.onDone).toHaveBeenCalled()
        expect(message).toBe('no answer in 30s')
    })

    it('asks for the conversation again and says the server could not be reached when the line failed', () => {
        const { message, context } = run(new TypeError('Failed to fetch'))
        expect(recover).toHaveBeenLastCalledWith(context.api, 'session-1')
        expect(context.onDone).toHaveBeenCalled()
        expect(message).toBe('request.unreachable')
    })

    it.each([404, 409])('asks for the conversation again and says the agent is no longer waiting when the hub answers %s', (status) => {
        const { message, context } = run(refuse(status, { error: 'Request not found' }))
        expect(recover).toHaveBeenLastCalledWith(context.api, 'session-1')
        expect(context.onDone).toHaveBeenCalled()
        expect(message).toBe('tool.requestGone')
    })

    it('asks for the conversation again when the hub could not get the agent\'s acknowledgement in time', () => {
        const { context } = run(refuse(503, { error: 'Session did not acknowledge the answer within 30s; it may be unresponsive.', code: 'engine_unresponsive' }))
        expect(recover).toHaveBeenLastCalledWith(context.api, 'session-1')
        expect(context.onDone).toHaveBeenCalled()
    })

    it.each([
        ['the agent is not connected', { error: 'Session is not connected to the hub, so the answer cannot be delivered.', code: 'rpc_target_missing' }, 503],
        ['the session is not running', { error: 'Session is inactive', code: 'session_inactive' }, 409],
        ['the agent refused the answer', { error: 'Answer rejected by the agent' }, 502],
        ['the answer was not well formed', { error: 'Invalid body' }, 400],
    ])('leaves the card as it is and keeps the hub\'s words when %s', (_case, body, status) => {
        recover.mockClear()
        const { message, context } = run(refuse(status, body))
        expect(recover).not.toHaveBeenCalled()
        expect(context.onDone).not.toHaveBeenCalled()
        expect(message).toBe(body.error)
    })

    it.each([
        ['the page was not let ask at all', new Error('Session expired. Please sign in again.')],
        ['the code that made the request cancelled it', new DOMException('Aborted', 'AbortError')],
    ])('leaves the card as it is when %s', (_case, error) => {
        recover.mockClear()
        run(error)
        expect(recover).not.toHaveBeenCalled()
    })

    it('asks for the conversation again when the hub took the answer and its answer would not parse', () => {
        const { context } = run(new SyntaxError('Unexpected end of JSON input'))
        expect(recover).toHaveBeenLastCalledWith(context.api, 'session-1')
        expect(context.onDone).toHaveBeenCalled()
    })
})
