import { afterEach, describe, expect, it, vi } from 'vitest'
import { RPC_METHODS } from '@hapi/protocol/rpcMethods'
import { MessageQueue2 } from '@/utils/MessageQueue2'
import type { EnhancedMode } from './loop'

const harness = vi.hoisted(() => ({
    runScript: null as ((opts: any) => Promise<void>) | null
}))

vi.mock('./claudeRemote', () => ({
    claudeRemote: async (opts: any) => {
        if (harness.runScript) {
            await harness.runScript(opts)
        }
    }
}))

vi.mock('./utils/permissionHandler', () => ({
    PermissionHandler: class {
        setOnPermissionRequest(): void {}
        getResponses(): Map<string, unknown> { return new Map() }
        onMessage(): void {}
        handleToolCall = async () => ({ behavior: 'allow', updatedInput: {} })
        reset(): void {}
        isAborted(): boolean { return false }
        handleModeChange(): void {}
        denyPendingForSteer(): void {}
        hasPendingRequests = () => false
    }
}))

import { claudeRemoteLauncher } from './claudeRemoteLauncher'
import { Session } from './session'

type Handler = (payload?: unknown) => unknown

function createClientStub() {
    const rpcHandlers = new Map<string, Handler>()
    const wireEvents: Array<{ channel: 'claude' | 'agent'; payload: any }> = []
    let agentState: Record<string, unknown> = {}
    let metadata: Record<string, any> = {}
    return {
        rpcHandlerManager: {
            registerHandler: (method: string, handler: Handler) => {
                rpcHandlers.set(method, handler)
            }
        },
        rpcHandlers,
        wireEvents,
        keepAlive: () => {},
        getMetadata: () => metadata,
        updateMetadata: (mutator: (current: any) => any) => { metadata = mutator(metadata) },
        updateAgentState: (mutator: (state: any) => any) => { agentState = mutator(agentState) },
        emitMessagesConsumed: vi.fn(),
        emitSteerIndeterminate: vi.fn(),
        setSteerDeliveryState: vi.fn(async () => true),
        sendClaudeSessionMessage: (payload: any) => {
            wireEvents.push({ channel: 'claude', payload })
        },
        sendSessionEvent: (_event: unknown, _id?: string, _options?: { createdAt?: number }) => {},
        sendAgentMessage: (payload: any) => {
            wireEvents.push({ channel: 'agent', payload })
        },
        notePendingHubPromptEcho: vi.fn(),
        discardPendingHubPromptEcho: vi.fn(),
        discardPendingHubPromptEchoText: () => {}
    }
}

const DEFAULT_MODE: EnhancedMode = { permissionMode: 'default' }

function createSession(client: ReturnType<typeof createClientStub>, queue: MessageQueue2<EnhancedMode>) {
    return new Session({
        api: {} as any,
        client: client as any,
        path: '/tmp/test',
        logPath: '/tmp/test.log',
        sessionId: null,
        claudeEnvVars: {},
        claudeArgs: [],
        mcpServers: {},
        messageQueue: queue,
        onModeChange: () => {},
        allowedTools: [],
        mode: 'remote',
        startedBy: 'runner',
        startingMode: 'remote',
        hookSettingsPath: '/tmp/hook.json',
        permissionMode: 'default'
    })
}

describe('claudeRemoteLauncher background work', () => {
    afterEach(() => {
        harness.runScript = null
    })

    it('orders completion after queued launch rows, preserves summary and failure status, and leaves Monitor notifications untouched', async () => {
        const client = createClientStub()
        const queue = new MessageQueue2<EnhancedMode>((mode) => JSON.stringify(mode))
        const session = createSession(client, queue)
        queue.push('Run background command', DEFAULT_MODE, 'u-1')

        harness.runScript = async (opts) => {
            await opts.nextMessage()
            opts.onSessionFound('sess-1')
            opts.onMessage({
                type: 'assistant',
                message: {
                    role: 'assistant',
                    content: [{
                        type: 'tool_use',
                        id: 'toolu-bg-1',
                        name: 'Bash',
                        input: { command: 'exit 1', run_in_background: true }
                    }]
                }
            })
            opts.onMessage({
                type: 'user',
                message: {
                    role: 'user',
                    content: [{
                        type: 'tool_result',
                        tool_use_id: 'toolu-bg-1',
                        content: 'Command running in background with ID: bash_1'
                    }]
                }
            })
            opts.onMessage({
                type: 'user',
                message: {
                    role: 'user',
                    content: '<task-notification><task-id>bash_1</task-id><tool-use-id>toolu-bg-1</tool-use-id><status>failed</status><summary>Background command "Spawn two research jobs and wait" failed with exit code 1</summary></task-notification>'
                }
            })
            opts.onMessage({
                type: 'user',
                message: {
                    role: 'user',
                    content: '<task-notification><task-id>bcr7s6r6u</task-id><status>completed</status><summary>Monitor "CLI test run finish" stream ended</summary></task-notification>'
                }
            })
            await opts.onReady()
            client.rpcHandlers.get(RPC_METHODS.Switch)?.()
        }

        await claudeRemoteLauncher(session as any)
        session.stopKeepAlive()

        expect(client.wireEvents.map((e) => e.channel)).toEqual(['claude', 'claude', 'agent', 'claude'])
        expect(client.wireEvents[0]!.payload.type).toBe('assistant')
        expect(client.wireEvents[1]!.payload.type).toBe('user')
        expect(client.wireEvents[1]!.payload.message.content[0].background).toEqual({
            moment: 'start',
            terminal: { status: 'running' },
            nativeId: 'bash_1'
        })
        expect(client.wireEvents[2]!.payload).toEqual({
            type: 'tool-call-result',
            callId: 'toolu-bg-1',
            output: 'Background command "Spawn two research jobs and wait" failed with exit code 1',
            is_error: true,
            background: {
                moment: 'complete',
                nativeId: 'bash_1',
                terminal: { status: 'exited', exitCode: 1 }
            }
        })
        expect(client.wireEvents[3]!.payload.message.content).toContain('Monitor "CLI test run finish" stream ended')
    })

    it('sends a usage-limit warning as an event after the answer, not as more assistant text', async () => {
        const client = createClientStub()
        const sent: unknown[] = []
        let arrivedBy = 0
        client.sendClaudeSessionMessage = (payload) => { sent.push(payload.message?.content?.[0]?.text) }
        let warnedAt: number | undefined
        client.sendSessionEvent = (event, _id, options) => { sent.push(event); warnedAt ??= options?.createdAt }
        const queue = new MessageQueue2<EnhancedMode>((mode) => JSON.stringify(mode))
        const session = createSession(client, queue)
        queue.push('Question', DEFAULT_MODE, 'u-1')

        harness.runScript = async (opts) => {
            await opts.nextMessage()
            opts.onSessionFound('sess-1')
            opts.onMessage({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'the answer' }] } })
            opts.onMessage({
                type: 'rate_limit_event',
                rate_limit_info: { status: 'allowed_warning', resetsAt: 1799168400, utilization: 0.84, rateLimitType: 'seven_day' }
            })
            // Sent later, it still belongs where it arrived.
            arrivedBy = Date.now()
            await opts.onReady()
            client.rpcHandlers.get(RPC_METHODS.Switch)?.()
        }

        await claudeRemoteLauncher(session as any)
        session.stopKeepAlive()

        expect(sent.slice(0, 3)).toEqual([
            'the answer',
            { type: 'limit-warning', utilization: 0.84, endsAt: 1799168400, limitType: 'seven_day' },
            { type: 'ready' }
        ])
        expect(warnedAt).toBeLessThanOrEqual(arrivedBy)
    })

    it('reports that background tasks are gone when the Claude process holding them exits', async () => {
        const client = createClientStub()
        const queue = new MessageQueue2<EnhancedMode>((mode) => JSON.stringify(mode))
        const session = createSession(client, queue)
        queue.push('Start a server', DEFAULT_MODE, 'u-1')
        const seenByNext: unknown[] = []
        const snapshots = () => client.wireEvents.map((event) => event.payload)
            .filter((payload) => payload.subtype === 'background_tasks_changed').map((payload) => payload.tasks.length)

        harness.runScript = async (opts) => {
            await opts.nextMessage()
            opts.onSessionFound('sess-1')
            opts.onMessage({ type: 'system', subtype: 'background_tasks_changed', uuid: 'snap-1',
                tasks: [{ task_id: 'bash_1', task_type: 'local_bash', description: 'server' }] })
            harness.runScript = async (next) => {
                seenByNext.push(...snapshots())
                await next.onReady()
                client.rpcHandlers.get(RPC_METHODS.Switch)?.()
            }
            queue.push('again', DEFAULT_MODE, 'u-2')
            throw new Error('Claude Code process exited with code 1')
        }

        const done = claudeRemoteLauncher(session as any)
        // Not only once the respawn delay is over.
        await vi.waitFor(() => expect(snapshots()).toEqual([1, 0]))
        expect(seenByNext).toEqual([])
        await done
        session.stopKeepAlive()
        expect(seenByNext).toEqual([1, 0])
        expect(snapshots()).toEqual([1, 0])
    })

    it('leaves a subagent background command to its raw notification', async () => {
        const client = createClientStub()
        const queue = new MessageQueue2<EnhancedMode>((mode) => JSON.stringify(mode))
        const session = createSession(client, queue)
        queue.push('Run in subagent', DEFAULT_MODE, 'u-1')

        harness.runScript = async (opts) => {
            await opts.nextMessage()
            opts.onSessionFound('sess-1')
            opts.onMessage({
                type: 'assistant',
                parent_tool_use_id: 'toolu-task-1',
                message: {
                    role: 'assistant',
                    content: [{
                        type: 'tool_use',
                        id: 'toolu-nested',
                        name: 'Bash',
                        input: { command: 'sleep 1', run_in_background: true }
                    }]
                }
            })
            opts.onMessage({
                type: 'user',
                parent_tool_use_id: 'toolu-task-1',
                message: {
                    role: 'user',
                    content: [{
                        type: 'tool_result',
                        tool_use_id: 'toolu-nested',
                        content: 'Command running in background with ID: bash_n'
                    }]
                }
            })
            opts.onMessage({
                type: 'user',
                message: {
                    role: 'user',
                    content: '<task-notification><task-id>bash_n</task-id><tool-use-id>toolu-nested</tool-use-id><status>completed</status><summary>Background command "sleep" completed (exit code 0)</summary></task-notification>'
                }
            })
            await opts.onReady()
            client.rpcHandlers.get(RPC_METHODS.Switch)?.()
        }

        await claudeRemoteLauncher(session as any)
        session.stopKeepAlive()

        expect(client.wireEvents.filter((e) => e.channel === 'agent')).toEqual([])
        expect(client.wireEvents.at(-1)!.payload.message.content).toContain('<task-notification>')
    })

    it('hides Claude automatic reply to a notice folded into a completion', async () => {
        const client = createClientStub()
        const queue = new MessageQueue2<EnhancedMode>((mode) => JSON.stringify(mode))
        const session = createSession(client, queue)
        queue.push('Run background command', DEFAULT_MODE, 'u-1')

        harness.runScript = async (opts) => {
            await opts.nextMessage()
            opts.onSessionFound('sess-1')
            opts.onMessage({
                type: 'assistant',
                message: {
                    role: 'assistant',
                    content: [{
                        type: 'tool_use',
                        id: 'toolu-bg-1',
                        name: 'Bash',
                        input: { command: 'true', run_in_background: true }
                    }]
                }
            })
            opts.onMessage({
                type: 'user',
                message: {
                    role: 'user',
                    content: [{
                        type: 'tool_result',
                        tool_use_id: 'toolu-bg-1',
                        content: 'Command running in background with ID: bash_1'
                    }]
                }
            })
            opts.onMessage({
                type: 'user',
                message: {
                    role: 'user',
                    content: '<task-notification><task-id>bash_1</task-id><tool-use-id>toolu-bg-1</tool-use-id><status>completed</status><summary>Background command "true" completed (exit code 0)</summary></task-notification>'
                }
            })
            opts.onMessage({
                type: 'assistant',
                message: { role: 'assistant', content: [{ type: 'text', text: 'No response requested.' }] }
            })
            opts.onMessage({
                type: 'assistant',
                message: { role: 'assistant', content: [{ type: 'text', text: 'Next step' }] }
            })
            await opts.onReady()
            client.rpcHandlers.get(RPC_METHODS.Switch)?.()
        }

        await claudeRemoteLauncher(session as any)
        session.stopKeepAlive()

        const texts = client.wireEvents
            .filter((e) => e.channel === 'claude' && e.payload.type === 'assistant')
            .flatMap((e) => e.payload.message.content.filter((c: any) => c.type === 'text').map((c: any) => c.text))
        expect(texts).toEqual(['Next step'])
    })

    it('resets tracked background bindings when a new session starts', async () => {
        const client = createClientStub()
        const queue = new MessageQueue2<EnhancedMode>((mode) => JSON.stringify(mode))
        const session = createSession(client, queue)
        queue.push('Session 1', DEFAULT_MODE, 'u-1')
        let attempt = 0

        harness.runScript = async (opts) => {
            attempt += 1
            await opts.nextMessage()
            if (attempt === 1) {
                opts.onSessionFound('sess-1')
                opts.onMessage({
                    type: 'assistant',
                    message: {
                        role: 'assistant',
                        content: [{
                            type: 'tool_use',
                            id: 'toolu-old',
                            name: 'Bash',
                            input: { command: 'sleep 60', run_in_background: true }
                        }]
                    }
                })
                opts.onMessage({
                    type: 'user',
                    message: {
                        role: 'user',
                        content: [{
                            type: 'tool_result',
                            tool_use_id: 'toolu-old',
                            content: 'Command running in background with ID: bash_1'
                        }]
                    }
                })
                opts.onSessionReset()
                queue.push('Session 2', DEFAULT_MODE, 'u-2')
                return
            }

            opts.onSessionFound('sess-2')
            opts.onMessage({
                type: 'assistant',
                message: {
                    role: 'assistant',
                    content: [{
                        type: 'tool_use',
                        id: 'toolu-new',
                        name: 'Bash',
                        input: { command: 'echo ok', run_in_background: true }
                    }]
                }
            })
            opts.onMessage({
                type: 'user',
                message: {
                    role: 'user',
                    content: [{
                        type: 'tool_result',
                        tool_use_id: 'toolu-new',
                        content: 'Command running in background with ID: bash_1'
                    }]
                }
            })
            opts.onMessage({
                type: 'user',
                message: {
                    role: 'user',
                    content: '<task-notification><task-id>bash_1</task-id><summary>exited with code 0</summary></task-notification>'
                }
            })
            await opts.onReady()
            client.rpcHandlers.get(RPC_METHODS.Switch)?.()
        }

        await claudeRemoteLauncher(session as any)
        session.stopKeepAlive()

        const completions = client.wireEvents.filter((e) => e.channel === 'agent')
        expect(completions).toHaveLength(1)
        expect(completions[0]!.payload.callId).toBe('toolu-new')
        expect(completions[0]!.payload.is_error).toBe(false)
    })
})
