import { describe, expect, it, vi } from 'vitest'
import { controlSession, type SessionAction } from './sessionControl'

const id = '7d55ed21-8a9f-4309-b4f8-30069df36b4b'
const requests = {
    'a/b': { tool: 'Bash', arguments: { command: 'ls' } },
    question: { tool: 'AskUserQuestion', arguments: { questions: [{ question: 'Which one?' }] } },
    codexQuestion: { tool: 'request_user_input', arguments: { questions: [{ id: 'q', question: 'Which one?' }] } }
}

function run(action: SessionAction, flavor = 'claude', response: { status: number; data: unknown } = { status: 200, data: { ok: true } }) {
    const request = vi.fn(async (_config: unknown) => response)
    const http = {
        post: async () => ({ status: 200, data: { token: 'jwt' } }),
        get: async (url: string) => {
            const session = { id, active: true, metadata: { name: 'worker', flavor }, agentState: { requests } }
            return { status: 200, data: url.endsWith('/api/sessions') ? { sessions: [session] } : { session } }
        },
        request
    }
    return { request, result: controlSession('7d55ed21', action, { apiUrl: 'http://hub.test', accessToken: 'tok', http: http as never }) }
}

describe('controlSession', () => {
    it.each<[SessionAction, string, string, string, unknown]>([
        [{ type: 'archive' }, 'claude', 'post', '/archive', undefined],
        [{ type: 'delete' }, 'claude', 'delete', '', undefined],
        [{ type: 'rename', name: 'New title' }, 'claude', 'patch', '', { name: 'New title' }],
        [{ type: 'set-model', model: 'opus' }, 'claude', 'post', '/model', { model: 'opus' }],
        [{ type: 'set-model', model: 'opus', effort: 'high' }, 'claude', 'post', '/model', { model: 'opus', effort: 'high' }],
        [{ type: 'set-model', model: 'openai/gpt/x' }, 'pi', 'post', '/model', { model: { provider: 'openai', modelId: 'gpt/x' } }],
        [{ type: 'set-effort', effort: 'high' }, 'claude', 'post', '/effort', { effort: 'high' }],
        [{ type: 'set-effort', effort: 'high' }, 'codex', 'post', '/model-reasoning-effort', { modelReasoningEffort: 'high' }],
        [{ type: 'approve', requestId: 'a/b' }, 'claude', 'post', '/permissions/a%2Fb/approve', {}],
        [{ type: 'deny', requestId: 'r1' }, 'claude', 'post', '/permissions/r1/deny', { decision: 'denied' }]
    ])('sends %o for %s', async (action, flavor, method, path, data) => {
        const { request, result } = run(action, flavor)

        await expect(result).resolves.toEqual({ sessionId: id, name: action.type === 'rename' ? action.name : 'worker' })
        expect(request).toHaveBeenCalledWith(expect.objectContaining({ method, url: `http://hub.test/api/sessions/${id}${path}`, data }))
    })

    it('leaves a question pending instead of dismissing it', async () => {
        const { request, result } = run({ type: 'approve', requestId: 'question' })

        await expect(result).rejects.toThrow('is a question')
        expect(request).not.toHaveBeenCalled()
    })

    it('refuses to deny a Codex question, which would stop the whole turn', async () => {
        const { request, result } = run({ type: 'deny', requestId: 'codexQuestion' }, 'codex')

        await expect(result).rejects.toThrow('is a question')
        expect(request).not.toHaveBeenCalled()
    })

    it.each<SessionAction>([{ type: 'set-effort', effort: 'hgh' }, { type: 'set-model', model: 'opus', effort: 'hgh' }])('refuses the misspelled effort of %o for Claude', async (action) => {
        const { request, result } = run(action)

        await expect(result).rejects.toThrow("unknown effort 'hgh'; use low, medium, high, xhigh, max")
        expect(request).not.toHaveBeenCalled()
    })

    it('reports why the hub refused', async () => {
        const { result } = run({ type: 'delete' }, 'claude', { status: 409, data: { error: 'Archive it first.' } })

        await expect(result).rejects.toMatchObject({ code: 'apply_failed', message: `delete failed for ${id}: Archive it first.` })
    })
})
