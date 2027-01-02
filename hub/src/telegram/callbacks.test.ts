import { describe, expect, it } from 'bun:test'
import type { Session, SyncEngine } from '../sync/syncEngine'
import { ACTIONS, handleCallback } from './callbacks'
import { createCallbackData } from './renderer'

const SESSION_ID = '0123abcd-0000-4000-8000-000000000000'

function setup(requestIds: string[]) {
    const approved: string[] = []
    const denied: string[] = []
    const answers: (string | undefined)[] = []
    const session = {
        id: SESSION_ID,
        active: true,
        agentState: {
            requests: Object.fromEntries(requestIds.map((id) => [id, { tool: 'Bash', arguments: {} }]))
        }
    } as unknown as Session
    const syncEngine = {
        getSessionsByNamespace: () => [session],
        approvePermission: async (_sessionId: string, requestId: string) => { approved.push(requestId) },
        denyPermission: async (_sessionId: string, requestId: string) => { denied.push(requestId) }
    } as unknown as SyncEngine
    const ctx = {
        syncEngine,
        namespace: 'default',
        answerCallback: async (text?: string) => { answers.push(text) },
        editMessage: async () => {}
    }
    return { ctx, approved, denied, answers }
}

describe('handleCallback', () => {
    it('approves the request the button was made for', async () => {
        const { ctx, approved } = setup(['req-aaaa-1', 'req-bbbb-2'])
        await handleCallback(createCallbackData(ACTIONS.APPROVE, SESSION_ID, 'req-bbbb'), ctx)
        expect(approved).toEqual(['req-bbbb-2'])
    })

    it('does not approve a different request when the button is stale', async () => {
        // The notification was for req-old-1, which was already answered elsewhere.
        const { ctx, approved, answers } = setup(['req-new-2'])
        await handleCallback(createCallbackData(ACTIONS.APPROVE, SESSION_ID, 'req-old-'), ctx)
        expect(approved).toEqual([])
        expect(answers).toEqual(['Request not found or already processed'])
    })

    it('does not deny a different request when the button is stale', async () => {
        const { ctx, denied, answers } = setup(['req-new-2'])
        await handleCallback(createCallbackData(ACTIONS.DENY, SESSION_ID, 'req-old-'), ctx)
        expect(denied).toEqual([])
        expect(answers).toEqual(['Request not found or already processed'])
    })

    it('does not pick a request when the callback carries no request id', async () => {
        const { ctx, approved } = setup(['req-new-2'])
        await handleCallback(createCallbackData(ACTIONS.APPROVE, SESSION_ID), ctx)
        expect(approved).toEqual([])
    })
})
