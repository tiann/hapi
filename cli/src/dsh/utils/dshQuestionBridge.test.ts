import { afterAll, describe, expect, it, vi } from 'vitest'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { request } from 'node:http'
import { dirname, join } from 'node:path'
import { shouldUseDshNativeQuestions, startDshQuestionBridge, type DshQuestionBridge } from './dshQuestionBridge'
import type { DshQuestionOutcome } from './dshQuestionAnswers'

function post(url: string, token: string | undefined, body: string): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
        const call = request(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(body),
                ...(token ? { Authorization: `Bearer ${token}` } : {})
            }
        }, response => {
            response.setEncoding('utf8')
            let text = ''
            response.on('data', chunk => { text += chunk })
            response.on('end', () => { resolve({ status: response.statusCode ?? 0, body: text }) })
        })
        call.once('error', reject)
        call.end(body)
    })
}

/** A POST whose socket is destroyed after the ask parks, emulating the
 * DSH-side answerer aborting its request (turn cancel, process death). */
function postForDisconnect(url: string, token: string, body: string) {
    const call = request(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }
    })
    call.once('error', () => {})
    call.end(body)
    return call
}

describe('shouldUseDshNativeQuestions', () => {
    it('enables the native path for the stock configuration', () => {
        expect(shouldUseDshNativeQuestions({})).toBe(true)
        // A Runner that pins the official executable and its standard ACP
        // arguments is still the stock composition.
        expect(shouldUseDshNativeQuestions({ HAPI_DSH_ACP_ARGS_JSON: '["--profile","acp"]' })).toBe(true)
        expect(shouldUseDshNativeQuestions({
            HAPI_DSH_ACP_COMMAND: 'dsh',
            HAPI_DSH_ACP_ARGS_JSON: '["--profile","acp"]'
        })).toBe(true)
        expect(shouldUseDshNativeQuestions({
            HAPI_DSH_ACP_COMMAND: '/usr/local/bin/dsh',
            HAPI_DSH_ACP_ARGS_JSON: '["--profile","acp"]'
        })).toBe(true)
        expect(shouldUseDshNativeQuestions({
            HAPI_DSH_ACP_COMMAND: 'C:\\tools\\dsh.exe',
            HAPI_DSH_ACP_ARGS_JSON: '["--profile","acp"]'
        })).toBe(true)
    })

    it('keeps custom ACP adapters on the stock HAPI behavior', () => {
        expect(shouldUseDshNativeQuestions({ HAPI_DSH_ACP_COMMAND: 'dsh-acp-demo' })).toBe(false)
        expect(shouldUseDshNativeQuestions({
            HAPI_DSH_ACP_COMMAND: 'pnpm',
            HAPI_DSH_ACP_ARGS_JSON: '["--dir", "/opt/dsh", "run", "demo:acp"]'
        })).toBe(false)
        // A pinned official executable without the ACP arguments keeps bare
        // arguments (no `--profile acp`): it boots some other composition,
        // so no official flags are appended to it either.
        expect(shouldUseDshNativeQuestions({ HAPI_DSH_ACP_COMMAND: 'dsh' })).toBe(false)
        expect(shouldUseDshNativeQuestions({ HAPI_DSH_ACP_COMMAND: '/usr/local/bin/dsh' })).toBe(false)
        expect(shouldUseDshNativeQuestions({ HAPI_DSH_ACP_COMMAND: 'C:\\tools\\dsh.exe' })).toBe(false)
        expect(shouldUseDshNativeQuestions({ HAPI_DSH_ACP_COMMAND: 'dsh.cmd' })).toBe(false)
        expect(shouldUseDshNativeQuestions({
            HAPI_DSH_ACP_COMMAND: 'dsh',
            HAPI_DSH_ACP_ARGS_JSON: '["--profile","tui"]'
        })).toBe(false)
        expect(shouldUseDshNativeQuestions({ HAPI_DSH_ACP_ARGS_JSON: '["--profile"]' })).toBe(false)
        expect(shouldUseDshNativeQuestions({ HAPI_DSH_ACP_ARGS_JSON: 'pnpm --dir /opt/dsh' })).toBe(false)
    })

    it('honors the explicit override in both directions', () => {
        expect(shouldUseDshNativeQuestions({
            HAPI_DSH_NATIVE_QUESTIONS: '1',
            HAPI_DSH_ACP_COMMAND: 'dsh-acp-demo'
        })).toBe(true)
        expect(shouldUseDshNativeQuestions({
            HAPI_DSH_NATIVE_QUESTIONS: '0',
            HAPI_DSH_ACP_COMMAND: 'dsh',
            HAPI_DSH_ACP_ARGS_JSON: '["--profile","acp"]'
        })).toBe(false)
    })
})

describe('startDshQuestionBridge', () => {
    const bridges: DshQuestionBridge[] = []
    afterAll(async () => {
        await Promise.all(bridges.map(bridge => bridge.stop()))
    })

    function trackedStart(handlers: Parameters<typeof startDshQuestionBridge>[0]): Promise<DshQuestionBridge> {
        return startDshQuestionBridge(handlers).then(bridge => {
            bridges.push(bridge)
            return bridge
        })
    }

    it('writes the Cordis patch and the answerer module next to each other', async () => {
        const bridge = await trackedStart({
            authorize: () => true,
            ask: async () => ({ status: 'denied' })
        })
        const modulePath = join(dirname(bridge.patchPath), 'answerer.mjs')
        expect(bridge.patchPath).toMatch(/hapi-dsh-questions-.*[/\\]patch\.yml$/)
        expect(readFileSync(bridge.patchPath, 'utf8')).toBe([
            '- insert:',
            '    - id: tool-ask-user',
            "      name: '@deepseek-ai/dsh-tool-ask-user'",
            '      config: { mode: legacy }',
            '    - id: hapi-user-questions',
            `      name: ${JSON.stringify(modulePath)}`,
            '',
        ].join('\n'))
        const answerer = readFileSync(modulePath, 'utf8')
        expect(answerer).toContain("export const inject = ['userQuestions']")
        expect(answerer).toContain("ctx.on('user-questions/request'")
        expect(answerer).toContain('HAPI_DSH_QUESTIONS_URL')
        // Only the DSH child may read the endpoint and token.
        expect(statSync(modulePath).mode & 0o777).toBe(0o600)
        expect(statSync(bridge.patchPath).mode & 0o777).toBe(0o600)
    })

    it('serves one authorized question with the ask handler outcome', async () => {
        const asks: Array<{ input: unknown; signalAbortedAtAsk: boolean }> = []
        const bridge = await trackedStart({
            authorize: (token, sessionId) => token === 'a1b2c3' && (sessionId === undefined || sessionId === 'dsh-1'),
            ask: async (input, signal) => {
                asks.push({ input, signalAbortedAtAsk: signal.aborted })
                return { status: 'answered', answers: [{ id: 'q1', selected: ['RED'] }] } satisfies DshQuestionOutcome
            }
        })
        const response = await post(bridge.url, 'a1b2c3', JSON.stringify({
            sessionId: 'dsh-1',
            questions: [{ id: 'q1', question: 'RED or BLUE?', options: [{ label: 'RED' }] }]
        }))
        expect(response.status).toBe(200)
        expect(JSON.parse(response.body)).toEqual({
            status: 'answered',
            answers: [{ id: 'q1', selected: ['RED'] }]
        })
        expect(asks).toHaveLength(1)
        expect(asks[0]!.input).toEqual({ questions: [{ id: 'q1', question: 'RED or BLUE?', options: [{ label: 'RED' }] }] })
        expect(asks[0]!.signalAbortedAtAsk).toBe(false)
    })

    it('refuses unauthorized and malformed requests', async () => {
        const authorize = vi.fn((token: string) => token === 'a1b2c3')
        const bridge = await trackedStart({ authorize, ask: async () => ({ status: 'denied' }) })
        // Missing or non-token Authorization headers never reach authorize.
        expect((await post(bridge.url, undefined, '{}')).status).toBe(404)
        expect((await post(bridge.url, 'not a token', '{}')).status).toBe(404)
        expect((await post(`${bridge.url.replace(/\/question$/, '')}/elsewhere`, 'a1b2c3', '{}')).status).toBe(404)
        expect(authorize).not.toHaveBeenCalled()
        // A token-shaped value the handler rejects is also refused.
        expect((await post(bridge.url, 'deadbeef', '{}')).status).toBe(404)
        expect(authorize).toHaveBeenCalledWith('deadbeef')
    })

    it('rejects malformed, mismatched, or oversized payloads', async () => {
        const bridge = await trackedStart({
            authorize: (token, sessionId) => token === 'a1b2c3' && (sessionId === undefined || sessionId === 'dsh-1'),
            ask: async () => ({ status: 'denied' })
        })
        const send = async (body: unknown) => post(bridge.url, 'a1b2c3', JSON.stringify(body))
        expect((await send({ sessionId: 'dsh-2', questions: [{ id: 'q1', question: '?' }] })).status).toBe(400)
        expect((await send({ sessionId: 'dsh-1', questions: [] })).status).toBe(400)
        expect((await send({ sessionId: 'dsh-1', questions: 'nope' })).status).toBe(400)
        expect((await send({ questions: [{ id: 'q1', question: '?' }] })).status).toBe(400)
        expect((await post(bridge.url, 'a1b2c3', 'not-json')).status).toBe(400)
        const oversized = await post(bridge.url, 'a1b2c3', JSON.stringify({
            sessionId: 'dsh-1',
            questions: [{ id: 'q1', question: 'x'.repeat(70 * 1024) }]
        }))
        expect(oversized.status).toBe(413)
    })

    it('aborts the ask signal when the DSH side disconnects', async () => {
        let askSignal: AbortSignal | undefined
        const bridge = await trackedStart({
            authorize: () => true,
            ask: async (_input, signal) => {
                askSignal = signal
                // Park until the agent-side abort, like the real answerer
                // waiting for the human.
                await new Promise<void>(resolve => {
                    signal.addEventListener('abort', () => { resolve() }, { once: true })
                })
                return { status: 'denied' }
            }
        })
        const call = postForDisconnect(bridge.url, 'a1b2c3', JSON.stringify({
            sessionId: 'dsh-1',
            questions: [{ id: 'q1', question: '?' }]
        }))
        await vi.waitFor(() => expect(askSignal).toBeDefined())
        call.destroy()
        await vi.waitFor(() => expect(askSignal?.aborted).toBe(true))
    })

    it('stops the server and removes the temporary directory', async () => {
        const bridge = await startDshQuestionBridge({
            authorize: () => true,
            ask: async () => ({ status: 'denied' })
        })
        const directory = dirname(bridge.patchPath)
        await bridge.stop()
        expect(existsSync(directory)).toBe(false)
        await expect(post(bridge.url, 'a1b2c3', '{}')).rejects.toThrow()
    })
})
