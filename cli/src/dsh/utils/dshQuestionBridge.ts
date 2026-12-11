import { createServer } from 'node:http'
import { mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isObject } from '@hapi/protocol'
import type { DshQuestionOutcome } from './dshQuestionAnswers'

// Loaded by Cordis in the DSH child, not in HAPI. Keep this adapter on the
// public user-questions waterfall: the stock tool supplies validation, exact
// agent ownership, answer shape, and the turn's cancellation signal.
const answerer = String.raw`
import { AsyncLocalStorage } from 'node:async_hooks'
import { request as post } from 'node:http'

function ask(url, token, input, signal) {
    // fetch has response-header/body deadlines in Node. Use an explicitly
    // cancellable local request with no inactivity timer instead.
    return new Promise((resolve, reject) => {
        const data = JSON.stringify(input)
        const call = post(url, {
            method: 'POST', timeout: 0, signal,
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), Authorization: 'Bearer ' + token },
        }, response => {
            if (response.statusCode !== 200) {
                response.resume()
                reject(new Error('HAPI could not deliver this interactive question'))
                return
            }
            response.once('error', reject)
            response.setEncoding('utf8')
            let result = ''
            response.on('data', chunk => { result += chunk })
            response.once('end', () => {
                try { resolve(JSON.parse(result)) } catch (error) { reject(error) }
            })
        })
        call.once('error', reject)
        call.end(data)
    })
}

export const name = 'hapi-user-questions'
export const inject = ['userQuestions', 'tools']
export function apply(ctx) {
    const callContext = new AsyncLocalStorage()
    // Preserve the stock tool's schema, signal and outcome while carrying its
    // identity across awaits. Concurrent questions do not share call IDs.
    ctx.on('tools/execute', (execution, next) => callContext.run(
        execution.name === 'ask_user_question' && execution.agent
            ? { id: execution.callId, agent: execution.agent }
            : undefined,
        next,
    ))
    const url = process.env.HAPI_DSH_QUESTIONS_URL
    const token = process.env.HAPI_DSH_QUESTIONS_TOKEN
    delete process.env.HAPI_DSH_QUESTIONS_TOKEN
    delete process.env.HAPI_DSH_QUESTIONS_URL
    if (!url || !token) throw new Error('Missing HAPI question bridge configuration')
    ctx.on('user-questions/request', async (request, next) => {
        // This adapter owns ordinary interactive questions, not native plan
        // reviews, permission decisions, or another provider's timed waits.
        if (!request.agent || request.wait?.timed || request.questions.some(q => q.intent)) return next()
        const { questions } = request
        const call = callContext.getStore()
        const toolCallId = call?.agent === request.agent ? call.id : undefined
        const outcome = await ask(url, token, { sessionId: request.agent.id, questions, toolCallId }, request.signal)
        if (outcome.status === 'answered') return { answers: outcome.answers }
        if (outcome.status === 'denied') return { answers: questions.map(q => ({ id: q.id, selected: [] })) }
        // Cancellation is not a human answer. A real Stop also aborts the
        // stock tool through the DSH execution signal.
        request.signal?.throwIfAborted()
        throw new Error('HAPI cancelled the interactive question')
    })
}
`

export interface DshQuestionBridge {
    patchPath: string
    url: string
    stop(): Promise<void>
}

export function shouldUseDshNativeQuestions(env: NodeJS.ProcessEnv): boolean {
    const preference = env.HAPI_DSH_NATIVE_QUESTIONS?.trim()
    if (preference === '1') return true
    if (preference === '0') return false
    const command = env.HAPI_DSH_ACP_COMMAND?.trim()
    const args = env.HAPI_DSH_ACP_ARGS_JSON?.trim()
    if (!command && !args) return true
    // Only recognize documented official profile/overlay flags. An arbitrary
    // adapter (or an alternate profile) must explicitly opt in.
    if (command && !/(?:^|[\\/])dsh(?:\.cmd|\.exe)?$/i.test(command)) return false
    if (!args) return false
    try {
        const values: unknown = JSON.parse(args)
        if (!Array.isArray(values) || !values.every(value => typeof value === 'string')) return false
        let profile: string | undefined
        for (let i = 0; i < values.length; i++) {
            const arg = values[i]
            if (arg === '--profile' || arg.startsWith('--profile=')) {
                if (profile !== undefined) return false
                profile = arg === '--profile' ? values[++i] : arg.slice('--profile='.length)
                if (profile !== 'acp') return false
            } else if (arg === '--patch' || arg.startsWith('--patch=')) {
                const path: string | undefined = arg === '--patch' ? values[++i] : arg.slice('--patch='.length)
                if (!path?.trim() || path.startsWith('-')) return false
            } else return false
        }
        return profile === 'acp'
    } catch {
        return false
    }
}

export async function startDshQuestionBridge(handlers: {
    authorize(token: string, sessionId?: string): boolean
    ask(input: { questions: unknown[] }, signal: AbortSignal, toolCallId?: string): Promise<DshQuestionOutcome>
}): Promise<DshQuestionBridge> {
    const directory = await mkdtemp(join(tmpdir(), 'hapi-dsh-questions-'))
    const patchPath = join(directory, 'patch.yml')
    const modulePath = join(directory, 'answerer.mjs')
    const stopSignal = new AbortController()
    const server = createServer(async (request, response) => {
        const token = request.headers.authorization?.match(/^Bearer ([0-9a-f-]+)$/)?.[1]
        if (request.method !== 'POST' || request.url !== '/question' || !token || !handlers.authorize(token)) {
            response.writeHead(404).end()
            return
        }
        const requestAbort = new AbortController()
        response.once('close', () => requestAbort.abort())
        const signal = AbortSignal.any([stopSignal.signal, requestAbort.signal])
        try {
            const chunks: Buffer[] = []
            let size = 0
            for await (const chunk of request) {
                size += chunk.length
                if (size > 64 * 1024) {
                    response.writeHead(413).end()
                    return
                }
                chunks.push(Buffer.from(chunk))
            }
            const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
            if (!isObject(body) || typeof body.sessionId !== 'string' || !Array.isArray(body.questions)
                || body.questions.length === 0 || !handlers.authorize(token, body.sessionId)) {
                response.writeHead(400).end()
                return
            }
            const toolCallId = body.toolCallId
            if (toolCallId !== undefined && (typeof toolCallId !== 'string' || !toolCallId.trim() || toolCallId.length > 256)) {
                response.writeHead(400).end()
                return
            }
            signal.throwIfAborted()
            const result = await handlers.ask({ questions: body.questions }, signal, toolCallId)
            if (!response.destroyed) response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result))
        } catch {
            if (!response.destroyed) response.writeHead(400).end()
        }
    })
    try {
        await writeFile(modulePath, answerer, { mode: 0o600 })
        await writeFile(patchPath, [
            '- insert:',
            '    - id: tool-ask-user',
            "      name: '@deepseek-ai/dsh-tool-ask-user'",
            '      config: { mode: legacy }',
            '    - id: hapi-user-questions',
            `      name: ${JSON.stringify(modulePath)}`,
            '',
        ].join('\n'), { mode: 0o600 })
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject)
            server.listen(0, '127.0.0.1', () => {
                server.removeListener('error', reject)
                resolve()
            })
        })
        const address = server.address()
        if (!address || typeof address === 'string') throw new Error('DSH question bridge did not bind')
        // Idle application-level requests have no deadline; headers/body
        // retain Node's normal ingress guards. Close sockets explicitly on exit.
        server.setTimeout(0)
        return {
            patchPath,
            url: `http://127.0.0.1:${address.port}/question`,
            async stop() {
                stopSignal.abort()
                server.close()
                server.closeAllConnections()
                await removeBridgeDirectory(directory)
            }
        }
    } catch (error) {
        server.close()
        await removeBridgeDirectory(directory)
        throw error
    }
}

async function removeBridgeDirectory(directory: string): Promise<void> {
    // mkdtemp returned this exact path. Remove only the two files we created;
    // do not descend into children or follow links in the temp directory.
    await Promise.all(['answerer.mjs', 'patch.yml'].map(name => rm(join(directory, name), { force: true })))
    await rmdir(directory)
}
