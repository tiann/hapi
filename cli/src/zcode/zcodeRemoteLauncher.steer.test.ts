import { afterEach, describe, expect, it, vi } from 'vitest'
import { RPC_METHODS } from '@hapi/protocol/rpcMethods'
import { MessageQueue2 } from '@/utils/MessageQueue2'
import { zcodeBatchModeHash } from './utils/modeHash'
import type { ZcodeMode } from './types'

// Drives the launcher's steer-queued-message + fork RPCs against a scripted
// ZCodeSdkBackend: one plain turn that exposes a steer target until the test
// ends it, mirroring the real loop's open/close of the target. Mirrors
// claudeRemoteLauncher.steer.test.ts, minus the async TUI pickup settlement
// (a wire steer resolves synchronously with {steered, reason}).
const harness = vi.hoisted(() => ({
    backend: null as any,
    steerHandler: null as ((kind: string, payload: unknown) => void) | null,
    steerCalls: [] as string[],
    steerResult: { steered: false, reason: 'prompt_running' } as { steered: boolean; reason?: string },
    endTurn: null as (() => void) | null,
    promptCalls: [] as unknown[],
    promptSessionIds: [] as string[],
    pendingDecision: false,
    forkCalls: [] as string[],
    forkTargets: [] as unknown[],
    compactCalls: [] as Array<[string, string | undefined]>,
    usageCalls: [] as string[],
    subagentCalls: [] as string[],
    boundaryNotes: [] as string[][],
    mirrorBoundaries: [] as string[],
    boundarySyncs: 0,
    boundaryMap: new Map<string, string>(),
    goalCalls: [] as Array<{ action: string; objective?: string }>,
    goalTarget: null as Record<string, unknown> | null,
    titleHandler: null as ((title: string, source?: string) => void) | null,
    resumeTitle: null as string | null,
    backfillRecords: [] as unknown[],
    pullMessagesResult: [] as unknown[][],
    pullEventsResult: [] as Array<Array<Record<string, unknown>>>,
    pullMessageCalls: [] as Array<{ afterMessageId?: string; limit: number }>,
    pullEventsCalls: [] as Array<{ afterSeq?: number; limit: number }>,
    turnStartedHandler: null as ((promptMessageId: string) => void) | null,
    subscribeCalls: [] as string[],
    modelsMeta: null as { availableModels: Array<{ modelId: string; name?: string }>; currentModelId: string | null } | null,
    nativeMode: null as string | null,
    thought: null as { currentValue?: string; options?: Array<{ value: string; name?: string }> } | null,
    configCalls: [] as Array<[string, string, string]>,
    modelCalls: [] as string[],
}))

vi.mock('./utils/zcodeBackend', () => ({
    createZcodeBackend: () => harness.backend,
}))

vi.mock('./utils/config', () => ({
    resolveZcodeLaunch: () => ({ command: 'node', args: ['zcode.cjs'] }),
}))

vi.mock('./utils/permissionHandler', () => ({
    ZcodePermissionHandler: class {
        constructor() {}
        async cancelAll(): Promise<void> {}
        hasPendingRequests(): boolean {
            return harness.pendingDecision
        }
    },
}))

vi.mock('@/codex/utils/buildHapiMcpBridge', () => ({
    buildHapiMcpBridge: async () => ({ server: { stop: () => {} }, mcpServers: {} }),
}))

function makeBackend() {
    return {
        async initialize(): Promise<void> {},
        async newSession(): Promise<string> {
            // Mirrors the real backend: a fresh session clears the resume snapshot.
            harness.resumeTitle = null
            harness.backfillRecords = []
            return 'sess_1'
        },
        async loadSession(): Promise<string> { return 'sess_1' },
        getResumeTitle(): string | undefined { return harness.resumeTitle ?? undefined },
        getResumeEventSeq(): number | undefined { return undefined },
        getResumeRecords(count?: number): unknown[] {
            return count === undefined ? harness.backfillRecords : harness.backfillRecords.slice(-count)
        },
        async pullMessages(_sessionId: string, afterMessageId: string | undefined, limit = 100): Promise<unknown[]> {
            harness.pullMessageCalls.push({ afterMessageId, limit })
            return harness.pullMessagesResult.shift() ?? []
        },
        async pullEvents(_sessionId: string, afterSeq: number | undefined, limit = 100): Promise<Array<Record<string, unknown>>> {
            harness.pullEventsCalls.push({ afterSeq, limit })
            return harness.pullEventsResult.shift() ?? []
        },
        onTurnStarted(handler: ((promptMessageId: string) => void) | null): void {
            harness.turnStartedHandler = handler
        },
        async subscribeToSession(sessionId: string): Promise<void> {
            harness.subscribeCalls.push(sessionId)
        },
        async setModel(_sessionId: string, modelId: string): Promise<void> {
            harness.modelCalls.push(modelId)
        },
        async setConfigOption(sessionId: string, configId: string, value: string): Promise<void> {
            harness.configCalls.push([sessionId, configId, value])
        },
        getSessionModelsMetadata(): { availableModels: Array<{ modelId: string; name?: string }>; currentModelId: string | null } | null {
            return harness.modelsMeta
        },
        getCurrentMode(): string | null { return harness.nativeMode },
        getThoughtLevelConfigOption(): { currentValue?: string; options?: Array<{ value: string; name?: string }> } | null {
            return harness.thought
        },
        onSessionRecreated(): void {},
        onSteerEvent(handler: (kind: string, payload: unknown) => void): void {
            harness.steerHandler = handler
        },
        onTitle(handler: (title: string, source?: string) => void): void {
            harness.titleHandler = handler
        },
        isTurnActive(): boolean { return harness.endTurn !== null },
        async prompt(sessionId: string, content: unknown): Promise<void> {
            harness.promptCalls.push(content)
            harness.promptSessionIds.push(sessionId)
            await new Promise<void>((resolve) => { harness.endTurn = resolve })
            // The turn ended (stop() resolved endTurn). Clear it so isTurnActive
            // goes false — cleanup()'s waitTurnIdleForCleanup (Chain-1 guard)
            // otherwise polls a stuck-active turn for the full 120s deadline and
            // every steer test times out at 5s.
            harness.endTurn = null
        },
        async steerTurn(_sessionId: string, text: string): Promise<{ steered: boolean; reason?: string }> {
            harness.steerCalls.push(text)
            return harness.steerResult
        },
        async cancelPrompt(): Promise<void> {},
        async getUsage(sessionId: string): Promise<unknown> {
            harness.usageCalls.push(sessionId)
            return {
                sessionId, totalTokens: 100, modelRequestCount: 2,
                inputTokens: 40, outputTokens: 30, cacheReadTokens: 25, cacheCreationTokens: 5,
            }
        },
        async readContextUsage(_sessionId: string): Promise<{ contextUsed: number | null; contextWindow: number | null }> {
            // F2: live context-window projection (session/read). Probe-verified
            // shape — contextUsed stamped by usage events in the live app-server,
            // contextWindow the model max (200000).
            return { contextUsed: 1200, contextWindow: 200000 }
        },
        async forkSession(sessionId: string, target?: unknown): Promise<unknown> {
            harness.forkCalls.push(sessionId)
            harness.forkTargets.push(target)
            return {
                forkedSessionId: 'sess_fork',
                parentSessionId: sessionId,
                ...(target && typeof target === 'object' && 'messageId' in target
                    ? { targetMessageId: String((target as { messageId: string }).messageId) }
                    : { targetCheckpointId: 'cp_1' }),
            }
        },
        noteBoundarySend(localIds: string[]): void {
            harness.boundaryNotes.push(localIds)
        },
        noteMirrorBoundary(messageId: string): void {
            harness.mirrorBoundaries.push(messageId)
        },
        async syncTurnBoundaries(): Promise<void> {
            harness.boundarySyncs++
        },
        findBoundaryMessageId(localId: string): string | null {
            return harness.boundaryMap.get(localId) ?? null
        },
        async getGoal(): Promise<unknown> {
            harness.goalCalls.push({ action: 'show' })
            return { target: harness.goalTarget, busy: false }
        },
        async setGoal(sessionId: string, objective: string): Promise<unknown> {
            harness.goalCalls.push({ action: 'set', objective })
            harness.goalTarget = { targetId: 't1', objective, sessionId, status: 'active', createdAt: 1, updatedAt: 2, tokensUsed: 0, timeUsedSeconds: 0 }
            return { response: 'Goal active', snapshot: { projection: { target: harness.goalTarget } }, startedTurn: false }
        },
        async replaceGoal(_sessionId: string, objective: string): Promise<unknown> {
            harness.goalCalls.push({ action: 'replace', objective })
            return { response: 'Goal active', snapshot: { projection: { target: harness.goalTarget } }, startedTurn: false }
        },
        async clearGoal(): Promise<unknown> {
            harness.goalCalls.push({ action: 'clear' })
            harness.goalTarget = null
            return { response: 'Goal cleared.', snapshot: { projection: { target: null } }, startedTurn: false }
        },
        async pauseGoal(): Promise<unknown> {
            harness.goalCalls.push({ action: 'pause' })
            return { response: '', snapshot: { projection: { target: harness.goalTarget } }, startedTurn: false }
        },
        async resumeGoal(): Promise<unknown> {
            harness.goalCalls.push({ action: 'resume' })
            return { response: '', snapshot: { projection: { target: harness.goalTarget } }, startedTurn: false }
        },
        async compactSession(sessionId: string, instructions?: string): Promise<unknown> {
            harness.compactCalls.push([sessionId, instructions])
            return { response: '', snapshot: {} }
        },
        async getSubagents(sessionId: string): Promise<unknown> {
            harness.subagentCalls.push(sessionId)
            return { childSessionIds: [], running: [], ended: { total: 0, items: [] } }
        },
        hasLiveRequest(): boolean { return false },
        getCurrentSessionId(): string { return 'sess_1' },
        async respondToPermission(): Promise<void> {},
        onPermissionRequest(): void {},
        async disconnect(): Promise<void> {},
    }
}

import { zcodeRemoteLauncher, parseGoalCommand, probeProjectPath } from './zcodeRemoteLauncher'
import { ZcodeSession } from './session'

type Handler = (payload?: unknown) => unknown

function createClientStub() {
    const rpcHandlers = new Map<string, Handler>()
    let agentState: Record<string, unknown> = {}
    let metadata: Record<string, any> = {}
    return {
        rpcHandlerManager: {
            registerHandler: (method: string, handler: Handler) => {
                rpcHandlers.set(method, handler)
            },
        },
        rpcHandlers,
        agentState: () => agentState,
        keepAlive: () => {},
        getMetadata: () => metadata,
        updateMetadata: (mutator: (current: any) => any) => { metadata = mutator(metadata) },
        updateAgentState: (mutator: (state: any) => any) => { agentState = mutator(agentState) },
        emitMessagesConsumed: vi.fn(),
        emitSteerIndeterminate: vi.fn(),
        setSteerDeliveryState: vi.fn(async () => true),
        sendSessionEvent: (_event: unknown) => {},
        sendAgentMessage: vi.fn(),
        sendUserMessage: vi.fn(),
        notePendingHubPromptEcho: vi.fn(),
        discardPendingHubPromptEcho: vi.fn(),
        discardPendingHubPromptEchoText: () => {},
        expandSkillReference: (message: string) => message,
    }
}

const DEFAULT_MODE: ZcodeMode = { permissionMode: 'default' }

async function startTurn(sessionId: string | null = null) {
    const client = createClientStub()
    const queue = new MessageQueue2<ZcodeMode>(zcodeBatchModeHash)
    const session = new ZcodeSession({
        api: {} as any,
        client: client as any,
        path: '/tmp/test',
        logPath: '/tmp/test.log',
        sessionId,
        messageQueue: queue,
        onModeChange: () => {},
        mode: 'remote',
        startedBy: 'runner',
        startingMode: 'remote',
        permissionMode: 'default',
    })

    harness.backend = makeBackend()
    harness.steerCalls = []
    harness.promptCalls = []
    harness.promptSessionIds = []
    harness.steerResult = { steered: false, reason: 'prompt_running' }
    harness.endTurn = null
    harness.pendingDecision = false
    harness.forkCalls = []
    harness.forkTargets = []
    harness.compactCalls = []
    harness.usageCalls = []
    harness.subagentCalls = []
    harness.boundaryNotes = []
    harness.mirrorBoundaries = []
    harness.boundarySyncs = 0
    harness.boundaryMap = new Map()
    harness.goalCalls = []
    harness.goalTarget = null
    harness.titleHandler = null
    harness.subscribeCalls = []
    harness.configCalls = []
    harness.modelCalls = []
    harness.pullMessageCalls = []
    harness.pullEventsCalls = []

    queue.push('Run the probe', DEFAULT_MODE, 'first')
    const launched = zcodeRemoteLauncher(session as any, {})
    await vi.waitFor(() => expect(client.agentState().steeringActive).toBe(true))

    const steer = (localId: string, automatic?: boolean) =>
        client.rpcHandlers.get(RPC_METHODS.SteerQueuedMessage)!({ localId, automatic })
    const fork = (payload?: Record<string, unknown>) =>
        client.rpcHandlers.get(RPC_METHODS.ForkConversation)!({ latestCompleted: true, ...(payload ?? {}) })
    const stop = async () => {
        // The scripted backend's prompt has no abort race (the real one does,
        // via transport close) — settle the turn before tearing down so the
        // loop can unwind.
        harness.endTurn?.()
        client.rpcHandlers.get(RPC_METHODS.Switch)?.()
        await launched
        session.stopKeepAlive()
    }
    return { client, queue, session, steer, fork, stop }
}

describe('zcodeRemoteLauncher steer', () => {
    afterEach(() => {
        harness.steerHandler = null
        harness.endTurn = null
        harness.pendingDecision = false
    })

    it('delivers the queued row via session/send and acks it once steered', async () => {
        const { client, queue, steer, stop } = await startTurn()
        try {
            queue.push('Also run lint', DEFAULT_MODE, 'steer-1')
            harness.steerResult = { steered: true }

            await expect(steer('steer-1')).resolves.toEqual({ steered: true })
            expect(harness.steerCalls).toEqual(['Also run lint'])
            expect(client.setSteerDeliveryState).toHaveBeenCalledWith(['steer-1'], 'dispatching')
            expect(client.notePendingHubPromptEcho).toHaveBeenCalledWith('Also run lint', ['steer-1'])
            expect(client.emitMessagesConsumed).toHaveBeenCalledWith(['steer-1'], { steered: true })
            expect(client.discardPendingHubPromptEcho).not.toHaveBeenCalled()
            expect(queue.pendingLocalIds()).toEqual([])
        } finally {
            await stop()
        }
    })

    it('restores the reservation when the wire guard rejects mid-turn send', async () => {
        const { client, queue, steer, stop } = await startTurn()
        try {
            queue.push('Also run lint', DEFAULT_MODE, 'steer-1')
            harness.steerResult = { steered: false, reason: 'prompt_running' }

            await expect(steer('steer-1')).resolves.toEqual({ steered: false, error: 'prompt_running' })
            expect(harness.steerCalls).toEqual(['Also run lint'])
            expect(client.discardPendingHubPromptEcho).toHaveBeenCalledWith('steer-1')
            expect(client.setSteerDeliveryState).toHaveBeenLastCalledWith(['steer-1'], 'queued')
            expect(client.emitSteerIndeterminate).not.toHaveBeenCalled()
            expect(queue.pendingLocalIds()).toContain('steer-1')
        } finally {
            await stop()
        }
    })

    it('rejects rows that cannot join the active turn and keeps them queued', async () => {
        const { queue, steer, stop } = await startTurn()
        try {
            queue.push('Plan it instead', { permissionMode: 'plan' }, 'other-mode')
            queue.pushIsolated('/compact', DEFAULT_MODE, 'command')

            await expect(steer('other-mode')).resolves.toEqual({
                steered: false,
                error: 'Queued message mode differs from the active turn',
            })
            await expect(steer('command')).resolves.toEqual({
                steered: false,
                error: 'Control commands cannot be steered',
            })
            await expect(steer('missing')).resolves.toEqual({ steered: false, error: 'Message not in queue' })
            await expect(steer('')).resolves.toEqual({ steered: false, error: 'Missing localId' })
            expect(harness.steerCalls).toEqual([])
            expect(queue.pendingLocalIds()).toEqual(['other-mode', 'command'])
        } finally {
            await stop()
        }
    })

    it('keeps an automatic steer queued when a decision opens before dispatch', async () => {
        const { client, queue, steer, stop } = await startTurn()
        try {
            queue.push('Also run lint', DEFAULT_MODE, 'steer-1')
            client.setSteerDeliveryState.mockImplementationOnce(async () => {
                harness.pendingDecision = true
                return true
            })

            await expect(steer('steer-1', true)).resolves.toEqual({ steered: false, error: 'A decision is pending' })
            expect(harness.steerCalls).toEqual([])
            expect(client.setSteerDeliveryState).toHaveBeenLastCalledWith(['steer-1'], 'queued')
            expect(queue.pendingLocalIds()).toContain('steer-1')

            // The user's own Steer still answers for them.
            harness.steerResult = { steered: true }
            await expect(steer('steer-1')).resolves.toEqual({ steered: true })
        } finally {
            await stop()
        }
    })

    it('reports no steerable turn once the turn has ended', async () => {
        const { client, queue, steer, stop } = await startTurn()
        try {
            harness.endTurn!()
            await vi.waitFor(() => expect(client.agentState().steeringActive).toBe(false))
            queue.push('Late', DEFAULT_MODE, 'late')
            await expect(steer('late')).resolves.toEqual({ steered: false, error: 'No active steerable turn' })
        } finally {
            await stop()
        }
    })

    it('forwards steer envelopes through the registered handler', async () => {
        const { stop } = await startTurn()
        try {
            expect(harness.steerHandler).toBeTypeOf('function')
            // Observability only: must not throw for either kind.
            harness.steerHandler!('queued', { pendingInputId: 'pi_1', inputPreview: 'hello' })
            harness.steerHandler!('drained', { pendingInputIds: ['pi_1'], injectedMessageIds: ['m1'] })
        } finally {
            await stop()
        }
    })
})

describe('zcodeRemoteLauncher fork/compact/usage', () => {
    afterEach(() => {
        harness.steerHandler = null
        harness.endTurn = null
        harness.pendingDecision = false
    })

    it('forks from the latest checkpoint between turns and re-points the session', async () => {
        const { client, queue, session, fork, stop } = await startTurn()
        try {
            harness.endTurn!()
            await vi.waitFor(() => expect(client.agentState().steeringActive).toBe(false))

            const result = await fork() as { nativeSessionId: string; sessionId: string; targetCheckpointId?: string }
            expect(harness.forkCalls).toEqual(['sess_1'])
            expect(harness.forkTargets).toEqual([undefined]) // latest checkpoint default
            expect(result.nativeSessionId).toBe('sess_fork')
            expect(result.sessionId).toBe(session.sessionId)
            expect(result.targetCheckpointId).toBe('cp_1')

            // The next batch targets the forked session, not the stale pointer.
            queue.push('Second turn', DEFAULT_MODE, 'second')
            await vi.waitFor(() => expect(harness.promptSessionIds).toEqual(['sess_1', 'sess_fork']))
        } finally {
            await stop()
        }
    })

    it('refuses a fork while a turn is running', async () => {
        const { fork, stop } = await startTurn()
        try {
            await expect(fork()).rejects.toThrow('Session is busy')
            expect(harness.forkCalls).toEqual([])
        } finally {
            await stop()
        }
    })

    it('routes /compact through session/compact instead of a model prompt', async () => {
        const { queue, stop } = await startTurn()
        try {
            harness.endTurn!()
            await vi.waitFor(() => expect(queue.size()).toBe(0))
            queue.push('/compact keep it brief', DEFAULT_MODE, 'c1')
            await vi.waitFor(() => expect(harness.compactCalls.length).toBe(1))
            expect(harness.compactCalls[0]).toEqual(['sess_1', 'keep it brief'])
            expect(harness.promptCalls).toHaveLength(1) // only the first turn prompted
        } finally {
            await stop()
        }
    })

    it('records usage and subagent digests after the turn', async () => {
        const { client, stop } = await startTurn()
        try {
            harness.endTurn!()
            await vi.waitFor(() => expect(harness.usageCalls.length).toBe(1))
            expect(harness.subagentCalls.length).toBe(1)
            // The cumulative session/usage snapshot is emitted as a token_count
            // usage message the hub usageService folds into settings/usage.
            // First turn (no previous snapshot): last == total.
            await vi.waitFor(() => expect(client.sendAgentMessage).toHaveBeenCalledWith(
                {
                    type: 'token_count',
                    info: {
                        total: { inputTokens: 40, outputTokens: 30, cacheReadTokens: 25, cacheCreationTokens: 5 },
                        last: { inputTokens: 40, outputTokens: 30, cacheReadTokens: 25, cacheCreationTokens: 5 },
                        // F2: forwarded from the session/read projection so the web
                        // context bar shows the live context size, not cumulative input.
                        contextTokens: 1200,
                        modelContextWindow: 200000,
                    },
                    usageSchema: 'hapi.usage.v1',
                    inputTokenSemantics: 'includes-cache',
                },
                undefined,
                expect.any(Number),
            ))
        } finally {
            await stop()
        }
    })

    it('publishes conversation-history capabilities and marks own-turn fork points (C14)', async () => {
        const { client, stop } = await startTurn()
        try {
            // capabilities published at launch — the web thread renders fork/rewind
            // actions on user messages (UserMessage.hasNativePoint + resolveAssistantForkPoints).
            expect(
                (client.getMetadata().capabilities as Record<string, unknown> | undefined)
                    ?.conversationHistory,
            ).toEqual({ forkCurrent: true, forkAtMessage: true, rewindToMessage: true })
            // own-turn batch localId ('first') marked as a fork boundary at dispatch.
            expect(
                (client.getMetadata().conversationHistoryPoints as Record<string, true> | undefined)
                    ?.['first'],
            ).toBe(true)
        } finally {
            await stop()
        }
    })

    it('notes boundary localIds per prompt and syncs after the turn', async () => {
        const { stop } = await startTurn()
        try {
            harness.endTurn!()
            await vi.waitFor(() => expect(harness.boundarySyncs).toBe(1))
            expect(harness.boundaryNotes).toEqual([['first']])
        } finally {
            await stop()
        }
    })

    it('acks the dispatched batch to the hub so the queued badge clears', async () => {
        const { client, stop } = await startTurn()
        try {
            // The queue's onBatchConsumed → emitMessagesConsumed wiring fires
            // at commitBatch (dispatch commit point), before the prompt runs.
            await vi.waitFor(() => expect(client.emitMessagesConsumed).toHaveBeenCalledWith(['first']))
        } finally {
            await stop()
        }
    })

    it('forks at a mapped message boundary', async () => {
        const { client, stop } = await startTurn()
        try {
            harness.boundaryMap.set('local-9', 'msg_9')
            harness.endTurn!()
            await vi.waitFor(() => expect(client.agentState().steeringActive).toBe(false))

            const result = await client.rpcHandlers.get(RPC_METHODS.ForkConversation)!({ messageLocalId: 'local-9' }) as
                { nativeSessionId: string; targetMessageId?: string }
            expect(harness.forkTargets).toEqual([{ kind: 'message', messageId: 'msg_9' }])
            expect(result.nativeSessionId).toBe('sess_fork')
            expect(result.targetMessageId).toBe('msg_9')
        } finally {
            await stop()
        }
    })

    it('falls back to the latest checkpoint for an unmapped messageLocalId', async () => {
        const { client, stop } = await startTurn()
        try {
            harness.endTurn!()
            await vi.waitFor(() => expect(client.agentState().steeringActive).toBe(false))

            await client.rpcHandlers.get(RPC_METHODS.ForkConversation)!({ messageLocalId: 'local-x' })
            expect(harness.forkTargets).toEqual([undefined])
        } finally {
            await stop()
        }
    })

    it('previews a mapped boundary and an empty one otherwise', async () => {
        const { client, stop } = await startTurn()
        try {
            harness.boundaryMap.set('local-9', 'msg_9')
            const preview = client.rpcHandlers.get(RPC_METHODS.PreviewForkBoundary)!
            expect(await preview({ mode: 'message', messageLocalId: 'local-9' })).toEqual({ cutBeforeLocalId: 'local-9' })
            expect(await preview({ mode: 'message', messageLocalId: 'local-x' })).toEqual({})
            expect(await preview({ mode: 'current' })).toEqual({})
        } finally {
            await stop()
        }
    })
})
describe('parseGoalCommand', () => {
    it('parses the /goal forms', () => {
        expect(parseGoalCommand('/goal')).toEqual({ action: 'show' })
        expect(parseGoalCommand('/goal ')).toEqual({ action: 'show' })
        expect(parseGoalCommand('/goal clear')).toEqual({ action: 'clear' })
        expect(parseGoalCommand('/goal PAUSE')).toEqual({ action: 'pause' })
        expect(parseGoalCommand('/goal resume')).toEqual({ action: 'resume' })
        expect(parseGoalCommand('/goal Ship the parity matrix')).toEqual({ action: 'set', objective: 'Ship the parity matrix' })
        expect(parseGoalCommand('  /goal do B  ')).toEqual({ action: 'set', objective: 'do B' })
    })

    it('ignores non-goal messages', () => {
        expect(parseGoalCommand('hello')).toBeNull()
        expect(parseGoalCommand('/goalset x')).toBeNull()
        expect(parseGoalCommand('/compact')).toBeNull()
        expect(parseGoalCommand('x /goal y')).toBeNull()
    })
})

describe('zcodeRemoteLauncher goal (G1)', () => {
    afterEach(() => {
        harness.steerHandler = null
        harness.endTurn = null
        harness.pendingDecision = false
    })

    function goalEmits(client: ReturnType<typeof createClientStub>) {
        return client.sendAgentMessage.mock.calls
            .map((c) => c[0] as { type: string; goal?: { objective?: string; status?: string; threadId?: string } })
            .filter((m) => m.type === 'thread_goal_updated' || m.type === 'thread_goal_cleared')
    }

    it('routes /goal set through session/goal and emits thread_goal_updated', async () => {
        const { client, queue, stop } = await startTurn()
        try {
            harness.endTurn!()
            await vi.waitFor(() => expect(client.agentState().steeringActive).toBe(false))

            queue.push('/goal Ship parity', DEFAULT_MODE, 'goal-1')
            await vi.waitFor(() => expect(harness.goalCalls.some((c) => c.action === 'set')).toBe(true))
            await vi.waitFor(() => expect(goalEmits(client).length).toBeGreaterThan(0))

            const emit = goalEmits(client)[0]
            expect(emit.type).toBe('thread_goal_updated')
            expect(emit.goal?.objective).toBe('Ship parity')
            expect(emit.goal?.status).toBe('active')
            // The post-turn poll must not double-emit the same state.
            const updatedCount = goalEmits(client).filter((m) => m.type === 'thread_goal_updated').length
            expect(updatedCount).toBe(1)
        } finally {
            await stop()
        }
    })

    it('emits thread_goal_cleared when the goal is cleared', async () => {
        const { client, queue, stop } = await startTurn()
        try {
            harness.endTurn!()
            await vi.waitFor(() => expect(client.agentState().steeringActive).toBe(false))

            queue.push('/goal Ship parity', DEFAULT_MODE, 'goal-1')
            await vi.waitFor(() => expect(harness.goalCalls.some((c) => c.action === 'set')).toBe(true))
            queue.push('/goal clear', DEFAULT_MODE, 'goal-2')
            await vi.waitFor(() => expect(goalEmits(client).some((m) => m.type === 'thread_goal_cleared')).toBe(true))

            const types = goalEmits(client).map((m) => m.type)
            expect(types[0]).toBe('thread_goal_updated')
            expect(types).toContain('thread_goal_cleared')
        } finally {
            await stop()
        }
    })

    it('refuses to steer a /goal row (control command)', async () => {
        const { client, queue, steer, stop } = await startTurn()
        try {
            queue.push('/goal Ship parity', DEFAULT_MODE, 'goal-row')
            await expect(steer('goal-row')).resolves.toEqual({
                steered: false,
                error: 'Control commands cannot be steered',
            })
            expect(harness.goalCalls.filter((c) => c.action === 'set')).toHaveLength(0)
            expect(queue.pendingLocalIds()).toContain('goal-row')
        } finally {
            await stop()
        }
    })
})

describe('zcodeRemoteLauncher rewind + title (G2 batch)', () => {
    afterEach(() => {
        harness.steerHandler = null
        harness.titleHandler = null
        harness.endTurn = null
        harness.pendingDecision = false
    })

    it('rewinds at a mapped message boundary via a fork', async () => {
        const { client, stop } = await startTurn()
        try {
            harness.boundaryMap.set('local-9', 'msg_9')
            harness.endTurn!()
            await vi.waitFor(() => expect(client.agentState().steeringActive).toBe(false))

            const result = await client.rpcHandlers.get(RPC_METHODS.RewindConversation)!({ messageLocalId: 'local-9' }) as
                { success: boolean; truncateFromLocalId?: string; error?: string }
            expect(result).toEqual({ success: true, truncateFromLocalId: 'local-9' })
            expect(harness.forkTargets).toEqual([{ kind: 'message', messageId: 'msg_9' }])
        } finally {
            await stop()
        }
    })

    it('answers fork-safe for an unmapped rewind boundary', async () => {
        const { client, stop } = await startTurn()
        try {
            harness.endTurn!()
            await vi.waitFor(() => expect(client.agentState().steeringActive).toBe(false))

            const result = await client.rpcHandlers.get(RPC_METHODS.RewindConversation)!({ messageLocalId: 'local-x' }) as
                { success: boolean; code?: string; outcome?: string }
            expect(result.success).toBe(false)
            expect(result.code).toBe('ambiguous_native_boundary_fork_safe')
            expect(result.outcome).toBe('rejected')
            expect(harness.forkTargets).toEqual([])
        } finally {
            await stop()
        }
    })

    it('rejects a rewind while a turn is running', async () => {
        const { client, stop } = await startTurn()
        try {
            // steerTarget is live (turn running) — no endTurn.
            const result = await client.rpcHandlers.get(RPC_METHODS.RewindConversation)!({ messageLocalId: 'local-9' }) as
                { success: boolean; error?: string }
            expect(result).toEqual({ success: false, error: 'Session is busy', outcome: 'rejected' })
        } finally {
            await stop()
        }
    })

    it('applies native titles to metadata and dedupes', async () => {
        const { client, stop } = await startTurn()
        try {
            harness.titleHandler?.('Generated Title')
            expect((client.getMetadata().summary as { text?: string } | undefined)?.text).toBe('Generated Title')

            // A user-set name locks the title (ACP sync convention).
            client.updateMetadata((m) => ({ ...m, name: 'My Name' }))
            harness.titleHandler?.('Second Title')
            expect((client.getMetadata().summary as { text?: string } | undefined)?.text).toBe('Generated Title')
        } finally {
            await stop()
        }
    })

    const textRecord = (messageId: string, role: 'user' | 'assistant', text: string, extra: Record<string, unknown> = {}): unknown => ({
        info: { messageId, role, time: { created: 1700000000000 }, ...extra },
        parts: [{ type: 'text', text }],
    })

    it('backfills the native title and the full history on resume', async () => {
        harness.resumeTitle = 'Hapi GitHub项目'
        harness.backfillRecords = [
            textRecord('m1', 'user', 'first prompt'),
            textRecord('m2', 'assistant', 'first reply'),
        ]
        const { client, stop } = await startTurn('sess_native')
        try {
            expect((client.getMetadata().summary as { text?: string } | undefined)?.text).toBe('Hapi GitHub项目')
            // F3: user rows carry localId = the native messageId ('m1') so
            // desktop-origin turns get fork/rewind points; the hub defers
            // invoked_at to the consume ack, but the mirror emits in native
            // order so display position is preserved.
            expect(client.sendUserMessage).toHaveBeenCalledWith('first prompt', undefined, 'm1', 1700000000000)
            expect(harness.mirrorBoundaries).toContain('m1')
            expect(client.sendAgentMessage).toHaveBeenCalledWith({ type: 'message', message: 'first reply' }, undefined, 1700000000000)
            // The cursor persists for idempotent re-attach (handoff bounce).
            expect((client.getMetadata() as { backfillCursor?: string }).backfillCursor).toBe('m2')
            // Live mirroring from attach time — no first send needed.
            expect(harness.subscribeCalls).toEqual(['sess_1'])
        } finally {
            await stop()
            harness.resumeTitle = null
            harness.backfillRecords = []
        }
    })

    it('does not backfill on the fresh-session path', async () => {
        harness.resumeTitle = 'Stale Title'
        harness.backfillRecords = [textRecord('m9', 'user', 'stale')]
        const { client, stop } = await startTurn()
        try {
            // newSession clears the snapshot (real-backend semantics) → no title, no messages.
            expect(client.sendUserMessage).not.toHaveBeenCalled()
            expect(client.getMetadata().summary).toBeUndefined()
            expect(harness.subscribeCalls).toEqual([])
        } finally {
            await stop()
            harness.resumeTitle = null
            harness.backfillRecords = []
        }
    })

    it('syncs native config into session fields on resume', async () => {
        harness.modelsMeta = { availableModels: [{ modelId: 'qwen4-v100', name: 'qwen4-v100' }], currentModelId: 'qwen4-v100' }
        harness.nativeMode = 'yolo'
        harness.thought = { currentValue: 'enabled' }
        const { session, stop } = await startTurn('sess_native')
        try {
            expect(session.getModel()).toBe('qwen4-v100')
            expect(session.getPermissionMode()).toBe('yolo')
            expect(session.getEffort()).toBe('enabled')
        } finally {
            await stop()
            harness.modelsMeta = null
            harness.nativeMode = null
            harness.thought = null
        }
    })

    it('applies phone model/permission/effort changes through the backend', async () => {
        const { client, stop } = await startTurn('sess_native')
        try {
            const apply = client.rpcHandlers.get(RPC_METHODS.SetSessionConfig)!
            const res1 = await apply({ permissionMode: 'yolo' }) as { applied: Record<string, unknown> }
            expect(harness.configCalls).toContainEqual(['sess_1', 'mode', 'yolo'])
            expect(res1.applied.permissionMode).toBe('yolo')

            const res2 = await apply({ model: 'qwen4-i1' }) as { applied: Record<string, unknown> }
            expect(harness.modelCalls).toContain('qwen4-i1')
            expect(res2.applied.model).toBe('qwen4-i1')

            const res3 = await apply({ effort: 'disabled' }) as { applied: Record<string, unknown> }
            expect(harness.configCalls).toContainEqual(['sess_1', 'thoughtLevel', 'disabled'])
            expect(res3.applied.effort).toBe('disabled')
        } finally {
            await stop()
        }
    })

    it('serves the session model list from the backend cache', async () => {
        harness.modelsMeta = { availableModels: [{ modelId: 'qwen4-v100', name: 'qwen4-v100' }], currentModelId: 'qwen4-v100' }
        harness.nativeMode = 'yolo'
        harness.thought = { currentValue: 'enabled', options: [{ value: 'enabled', name: 'enabled' }] }
        const { client, stop } = await startTurn('sess_native')
        try {
            const res = await client.rpcHandlers.get(RPC_METHODS.ListZcodeModels)!() as Record<string, unknown>
            expect(res).toEqual({
                success: true,
                availableModels: [{ modelId: 'qwen4-v100', name: 'qwen4-v100' }],
                currentModelId: 'qwen4-v100',
                currentMode: 'yolo',
                thoughtLevel: { current: 'enabled', options: [{ value: 'enabled', label: 'enabled' }] },
            })
        } finally {
            await stop()
            harness.modelsMeta = null
            harness.nativeMode = null
            harness.thought = null
        }
    })

    it('mirrors foreign-surface turns through the pull loop', async () => {
        const desktopUser = {
            info: { messageId: 'du1', role: 'user', time: { created: 1700000000001 }, metadata: { inputIntent: { inputOrigin: 'desktop' } } },
            parts: [{ type: 'text', text: 'typed on desktop' }],
        }
        const cliUser = {
            info: { messageId: 'cu1', role: 'user', time: { created: 1700000000002 }, metadata: { inputIntent: { inputOrigin: 'cli' } } },
            parts: [{ type: 'text', text: 'typed on phone' }],
        }
        const foreignAsst = {
            info: { messageId: 'fa1', role: 'assistant', parentMessageId: 'du1', time: { created: 1700000000003 } },
            parts: [{ type: 'text', text: 'desktop reply' }],
        }
        // Trailing synthetic reminder (converts to null) — once FINALIZED its
        // id must still advance the cursor, or the window wedges forever.
        const syntheticRec = {
            info: { messageId: 's0', role: 'user', synthetic: true, visibility: 'model-only' },
            parts: [{ type: 'text', text: 'todo reminder noise' }],
        }
        // Stability model: a record finalizes only when its parts hash repeats
        // across two consecutive pulls — so the same batch is served twice.
        harness.pullMessagesResult = [[desktopUser, cliUser, foreignAsst, syntheticRec], [desktopUser, cliUser, foreignAsst, syntheticRec], []]
        const { client, stop } = await startTurn('sess_native')
        try {
            await vi.waitFor(() => expect(client.sendAgentMessage).toHaveBeenCalledWith({ type: 'message', message: 'desktop reply' }, undefined, 1700000000003), { timeout: 8000 })
            expect(client.sendUserMessage).toHaveBeenCalledWith('typed on desktop', undefined, 'du1', 1700000000001)
            // F3: the mirrored desktop user message is registered as its own fork boundary.
            expect(harness.mirrorBoundaries).toContain('du1')
            // A phone-originated prompt already has a hub row — not mirrored.
            expect(client.sendUserMessage).not.toHaveBeenCalledWith('typed on phone', undefined, 'cu1', 1700000000002)
            // Tick 3 pulls after the finalized cursor (s0 = last batch record).
            await vi.waitFor(() => expect(harness.pullMessageCalls.length).toBeGreaterThanOrEqual(3), { timeout: 8000 })
            expect(harness.pullMessageCalls[2].afterMessageId).toBe('s0')
        } finally {
            await stop()
            harness.pullMessagesResult = []
        }
    })

    it('skips own-turn assistant messages during mirroring', async () => {
        const ownAsst = {
            info: { messageId: 'oa1', role: 'assistant', parentMessageId: 'own-prompt', time: { created: 1700000000004 } },
            parts: [{ type: 'text', text: 'own reply' }],
        }
        // Stability model: ownAsst finalizes on its SECOND consecutive pull —
        // serve it twice so tick 3 observes the stable record and skips it.
        harness.pullMessagesResult = [[], [ownAsst], [ownAsst]]
        const { client, stop } = await startTurn('sess_native')
        try {
            // Tick 1 comes up empty; register the own prompt the way the
            // turn.started envelope would.
            await vi.waitFor(() => expect(harness.pullMessageCalls.length).toBe(1), { timeout: 8000 })
            harness.turnStartedHandler?.('own-prompt')
            await vi.waitFor(() => expect(harness.pullMessageCalls.length).toBeGreaterThanOrEqual(3), { timeout: 8000 })
            await new Promise((resolve) => setTimeout(resolve, 100))
            expect(client.sendAgentMessage).not.toHaveBeenCalledWith({ type: 'message', message: 'own reply' }, undefined, 1700000000004)
        } finally {
            await stop()
            harness.pullMessagesResult = []
            harness.turnStartedHandler = null
        }
    })
})

describe('probeProjectPath (git-root display probe)', () => {
    it('adopts a unique git child, skips git cwd, ambiguous sets, and misses', async () => {
        const { mkdtempSync, mkdirSync, rmSync } = await import('node:fs')
        const { tmpdir } = await import('node:os')
        const { join } = await import('node:path')
        const root = mkdtempSync(join(tmpdir(), 'zcode-probe-'))
        try {
            // Single git child → the child (draft workspace wrapping hapi/).
            mkdirSync(join(root, 'hapi', '.git'), { recursive: true })
            expect(probeProjectPath(root)).toBe(join(root, 'hapi'))
            // cwd itself is a git repo → null (path already labels the project).
            expect(probeProjectPath(join(root, 'hapi'))).toBeNull()
            // A second git child → ambiguous → null.
            mkdirSync(join(root, 'other', '.git'), { recursive: true })
            expect(probeProjectPath(root)).toBeNull()
            // Missing directory → null (best effort).
            expect(probeProjectPath(join(root, 'nope'))).toBeNull()
        } finally {
            rmSync(root, { recursive: true, force: true })
        }
    })
})
