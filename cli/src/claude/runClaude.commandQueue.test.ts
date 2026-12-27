import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { RPC_METHODS } from '@hapi/protocol/rpcMethods'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Session } from './session'
import { runClaude } from './runClaude'

// Covers the message pipeline's queue contract for slash commands: prompts
// queued while a turn is running must survive a /compact or /clear arriving
// behind them, be delivered first, and each be acknowledged exactly once.
const harness = vi.hoisted(() => {
    const state = { metadata: {} as any, agentState: {} as any }
    const rpcHandlers = new Map<string, (payload: any) => any>()
    const consumed: string[][] = []
    const sessionStub: any = {
        rpcHandlerManager: {
            registerHandler: (method: string, handler: any) => { rpcHandlers.set(method, handler) }
        },
        updateMetadata: (mutator: any, options?: { signal?: AbortSignal }) => {
            if (options?.signal?.aborted) return
            const next = mutator(state.metadata)
            if (next != null) state.metadata = next
        },
        updateAgentState: (mutator: any) => {
            const next = mutator(state.agentState)
            if (next !== undefined) state.agentState = next
        },
        getMetadata: () => state.metadata,
        flushMetadata: async () => true,
        refreshMetadata: async () => true,
        onReconnect: () => {},
        keepAlive: () => {},
        sendSessionEvent: () => {},
        sendAgentMessage: () => {},
        sendClaudeSessionMessage: () => {},
        sendSessionDeath: () => {},
        flush: async () => true,
        close: async () => {},
        emitMessagesConsumed: (localIds: string[]) => { consumed.push([...localIds]) },
        notePendingHubPromptEcho: () => {},
        discardPendingHubPromptEcho: () => {},
        discardPendingHubPromptEchoText: () => {},
        onUserMessage: (handler: any) => { harness.userMessageHandler = handler },
        onCancelQueuedMessage: () => {}
    }
    return {
        state,
        rpcHandlers,
        sessionStub,
        consumed,
        loopOpts: null as any,
        runError: null as unknown,
        userMessageHandler: null as ((message: any, localId?: string) => void) | null,
        hookHandlers: null as any
    }
})

vi.mock('@/agent/sessionFactory', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/agent/sessionFactory')>()
    return {
        ...actual,
        bootstrapSession: async () => ({
            api: {},
            session: harness.sessionStub,
            sessionInfo: { id: 'hapi-command-queue-test', metadata: {} }
        }),
        bootstrapExistingSession: async () => ({
            api: {},
            session: harness.sessionStub,
            sessionInfo: { id: 'hapi-command-queue-test', metadata: {} }
        })
    }
})

vi.mock('@/claude/loop', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/claude/loop')>()
    return {
        ...actual,
        loop: async (opts: any) => {
            harness.loopOpts = opts
            // The real loop runs for the session's lifetime; the test drives
            // onSessionReady and the user-message handler directly.
            return new Promise(() => {})
        }
    }
})

vi.mock('@/claude/utils/startHappyServer', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/claude/utils/startHappyServer')>()
    return {
        ...actual,
        startHappyServer: async () => ({ url: 'http://127.0.0.1:3997', toolNames: [], stop: async () => {} }),
        toClaudeAllowedHapiMcpTools: (names: string[]) => names
    }
})

vi.mock('@/claude/utils/startHookServer', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/claude/utils/startHookServer')>()
    return {
        ...actual,
        startHookServer: async (handlers: any) => {
            harness.hookHandlers = handlers
            return { port: 3997, token: 'test-token', stop: async () => {} }
        }
    }
})

vi.mock('@/modules/common/hooks/generateHookSettings', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/modules/common/hooks/generateHookSettings')>()
    return {
        ...actual,
        generateHookSettingsFile: () => '/tmp/hapi-command-queue-test-hook-settings.json',
        cleanupHookSettingsFile: () => {}
    }
})

vi.mock('@/claude/sdk/metadataExtractor', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/claude/sdk/metadataExtractor')>()
    return {
        ...actual,
        extractSDKMetadata: async () => ({ slashCommands: undefined })
    }
})

vi.mock('node:child_process', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:child_process')>()
    return {
        ...actual,
        execFileSync: () => '2.1.310 (Claude Code)'
    }
})

vi.mock('./sdk/utils', async (importOriginal) => {
    const actual = await importOriginal<typeof import('./sdk/utils')>()
    return {
        ...actual,
        getDefaultClaudeCodePath: () => '/usr/bin/claude'
    }
})

let configRoot: string | null = null
beforeAll(() => {
    configRoot = mkdtempSync(join(tmpdir(), 'hapi-command-queue-'))
    const projectDir = join(configRoot, 'projects', '/tmp/hapi-command-queue-test'.replace(/[^a-zA-Z0-9]/g, '-'))
    mkdirSync(projectDir, { recursive: true })
    process.env.CLAUDE_CONFIG_DIR = configRoot
})
afterAll(() => {
    if (configRoot) {
        if (process.env.CLAUDE_CONFIG_DIR === configRoot) delete process.env.CLAUDE_CONFIG_DIR
        rmSync(configRoot, { recursive: true, force: true })
    }
})

function snapshotRunner() {
    return {
        loopOpts: harness.loopOpts,
        hooks: harness.hookHandlers
    }
}

// Each test starts its own runClaude() while the previous instance is still
// alive (the loop mock never resolves), so the shared harness slots must be
// waited on by IDENTITY: a truthy loopOpts alone would satisfy the wait with
// the previous instance's registrations.
async function waitForFreshRunner(prev: ReturnType<typeof snapshotRunner>) {
    await vi.waitFor(() => {
        if (harness.runError) throw harness.runError
        expect(harness.loopOpts).toBeTruthy()
        expect(harness.loopOpts).not.toBe(prev.loopOpts)
        expect(harness.hookHandlers).not.toBe(prev.hooks)
    }, { timeout: 10_000, interval: 25 })
}

// Mirrors loop.ts: the real Session receives runClaude's messageQueue, so the
// queue the user-message handler pushes into is the one the launcher drains.
function createRunnerSession(): Session {
    return new Session({
        api: {} as any,
        client: harness.sessionStub,
        path: '/tmp/hapi-command-queue-test',
        logPath: '/tmp/hapi-command-queue-test.log',
        sessionId: null,
        claudeEnvVars: {},
        claudeArgs: [],
        mcpServers: {},
        messageQueue: harness.loopOpts.messageQueue,
        onModeChange: () => {},
        allowedTools: [],
        mode: 'remote',
        startedBy: 'runner',
        startingMode: 'remote',
        hookSettingsPath: '/tmp/hapi-command-queue-test-hook-settings.json',
        permissionMode: 'default'
    })
}

describe('runClaude command queueing', () => {
    it.each(['/compact', '/clear'])('keeps prompts queued ahead of %s and acknowledges them in delivery order', { timeout: 20_000 }, async (command) => {
        const prev = snapshotRunner()
        const runPromise = runClaude({
            workingDirectory: '/tmp/hapi-command-queue-test',
            startedBy: 'runner',
            startingMode: 'remote'
        })
        runPromise.catch((error) => { harness.runError = error })
        await waitForFreshRunner(prev)

        const sessionInstance = createRunnerSession()
        harness.consumed.length = 0
        try {
            harness.loopOpts.onSessionReady(sessionInstance)

            const queue = harness.loopOpts.messageQueue
            const first = { content: { text: 'A', attachments: [] } }
            harness.userMessageHandler!(first, 'local-a')
            // The first push proves the message pipeline is ready (messages
            // arriving earlier are deferred, not queued); the rest land
            // synchronously, like hub messages during a running turn.
            await vi.waitFor(() => expect(queue.size()).toBe(1))
            harness.userMessageHandler!({ content: { text: 'B', attachments: [] } }, 'local-b')
            harness.userMessageHandler!({ content: { text: command, attachments: [] } }, 'local-command')
            harness.userMessageHandler!({ content: { text: 'C', attachments: [] } }, 'local-c')

            // A and B are still queued ahead of the command, and the later
            // message stays behind it.
            expect(queue.pendingLocalIds()).toEqual(['local-a', 'local-b', 'local-command', 'local-c'])

            // Delivery: A and B first as one batch, then the command alone on
            // its own turn, then C.
            const batch1 = await queue.waitForMessagesAndGetAsString()
            expect(batch1?.message).toBe('A\nB')
            expect(batch1?.isolate).toBe(false)
            expect(batch1?.items.map((item: { localId?: string }) => item.localId)).toEqual(['local-a', 'local-b'])
            const batch2 = await queue.waitForMessagesAndGetAsString()
            expect(batch2?.message).toBe(command)
            expect(batch2?.isolate).toBe(true)
            expect(batch2?.items.map((item: { localId?: string }) => item.localId)).toEqual(['local-command'])
            const batch3 = await queue.waitForMessagesAndGetAsString()
            expect(batch3?.message).toBe('C')
            expect(batch3?.isolate).toBe(false)

            // Every queued row is consumed exactly once, in delivery order.
            expect(harness.consumed).toEqual([['local-a', 'local-b'], ['local-command'], ['local-c']])
        } finally {
            sessionInstance.stopKeepAlive()
        }
    })
})
