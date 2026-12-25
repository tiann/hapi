import { afterEach, describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import { MACHINE_CAPABILITIES } from '@hapi/protocol/runnerCapabilities'
import type { LocalTranscript, LocalTranscriptSummary } from '@hapi/protocol/localTranscript'
import { RpcRegistry } from '../../../socket/rpcRegistry'
import { Store } from '../../../store'
import { SyncEngine, type Machine } from '../../../sync/syncEngine'
import type { WebAppEnv } from '../../middleware/auth'
import { createLocalSessionRoutes } from './createLocalSessionRoutes'
import { fetchPagedLocalTranscript } from './fetchLocalTranscripts'
import { importLocalTranscript } from './importLocalTranscript'
import { AGY_LOCAL_SESSION_SOURCE, CLAUDE_LOCAL_SESSION_SOURCE } from './sources'

function machine(
    id = 'm-1',
    capabilities: string[] = [MACHINE_CAPABILITIES.LocalSessionImport, MACHINE_CAPABILITIES.AgyImportedResume],
    namespace = 'default'
): Machine {
    return {
        id,
        namespace,
        seq: 1,
        createdAt: 1,
        updatedAt: 1,
        active: true,
        activeAt: 1,
        metadata: {
            host: `${id}.local`,
            platform: 'linux',
            happyCliVersion: 'test',
            capabilities,
            workspaceRoots: ['/tmp/project', '/tmp/saved-proj-a', '/tmp/form-proj-b']
        },
        metadataVersion: 1,
        runnerState: null,
        runnerStateVersion: 1,
        health: null
    }
}

function userMsg(text: string) {
    return { role: 'user' as const, content: { type: 'text' as const, text }, meta: { sentFrom: 'cli' as const } }
}

function agentMsg(message: string) {
    return {
        role: 'agent' as const,
        content: { type: 'codex' as const, data: { type: 'message', message } },
        meta: { sentFrom: 'cli' as const }
    }
}

function agyTranscript(overrides: Partial<LocalTranscript> = {}): LocalTranscript {
    return {
        flavor: 'agy',
        id: 'agy-1',
        title: 'Antigravity session',
        lastUserMessage: 'fix bug',
        cwd: '/tmp/project',
        file: '/tmp/brain/agy-1/.system_generated/logs/transcript.jsonl',
        modifiedAt: 1_000,
        messageCount: 2,
        transcriptRevision: '1000:64:2',
        messages: [
            {
                id: 'agy:agy-1:step:0:0',
                anchor: 'step:0:0',
                createdAt: 1_000,
                content: userMsg('fix bug')
            },
            {
                id: 'agy:agy-1:step:1:text',
                anchor: 'step:1:text',
                createdAt: 1_100,
                content: agentMsg('Fixed.')
            }
        ],
        ...overrides
    }
}

function agySummary(overrides: Partial<LocalTranscriptSummary> = {}): LocalTranscriptSummary {
    return {
        flavor: 'agy',
        id: 'agy-1',
        title: 'Antigravity session',
        lastUserMessage: 'fix bug',
        cwd: '/tmp/project',
        file: '/tmp/brain/agy-1/.system_generated/logs/transcript.jsonl',
        modifiedAt: 1_000,
        messageCount: 2,
        extra: { acpResumeSupported: true },
        ...overrides
    }
}

function createHarness(options: {
    summaries?: LocalTranscriptSummary[]
    pagesBySessionId?: Record<string, LocalTranscript[]>
    onlineMachines?: Machine[]
} = {}) {
    const store = new Store(':memory:')
    const appliedConfigs: Array<[string, Record<string, unknown>]> = []
    const rpcCalls: Array<{ machineId: string; payload: Record<string, unknown> }> = []
    const onlineMachines = options.onlineMachines ?? [machine()]
    const summaries = options.summaries ?? [agySummary()]
    const pagesBySessionId = options.pagesBySessionId ?? { 'agy-1': [agyTranscript()] }

    const engine = {
        getOnlineMachinesByNamespace: () => onlineMachines,
        getSessionsByNamespace: (ns: string) => store.sessions.getSessionsByNamespace(ns),
        listLocalSessionsForMachine: async (machineId: string, payload: Record<string, unknown>) => {
            rpcCalls.push({ machineId, payload })
            const wanted = payload.sessionIds as string[] | undefined
            if (!wanted) {
                return { success: true, sessions: summaries }
            }
            const id = wanted[0]!
            const pages = pagesBySessionId[id]
            if (!pages || pages.length === 0) {
                return { success: true, sessions: [] }
            }
            const offset = typeof payload.messageOffset === 'number' ? payload.messageOffset : 0
            const page = pages.find((candidate, idx) => (idx === 0 ? offset === 0 : offset > 0 && idx > 0)) ?? pages[0]!
            return { success: true, sessions: [page] }
        },
        recordSessionActivity: () => {},
        reconcileNotifySignalAfterImport: () => {},
        handleRealtimeEvent: () => {},
        applySessionConfig: async (sessionId: string, config: Record<string, unknown>) => {
            appliedConfigs.push([sessionId, config])
        }
    } as unknown as SyncEngine

    const app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => {
        c.set('namespace', 'default')
        await next()
    })
    app.route('/api', createLocalSessionRoutes({
        store,
        getSyncEngine: () => engine,
        sources: [AGY_LOCAL_SESSION_SOURCE, CLAUDE_LOCAL_SESSION_SOURCE]
    }))

    return { store, engine, app, appliedConfigs, rpcCalls }
}

describe('Antigravity local session routes & anchored import', () => {
    const stores: Store[] = []
    const engines: SyncEngine[] = []
    afterEach(() => {
        for (const engine of engines.splice(0)) engine.stop()
        for (const store of stores.splice(0)) store.close()
    })

    it('imports, re-imports idempotently, appends native growth before HAPI turns, and marks continuedInHapi after HAPI turns', async () => {
        const summaries = [agySummary({ cwd: null })]
        const pagesBySessionId: Record<string, LocalTranscript[]> = {
            'agy-1': [agyTranscript({ cwd: null })]
        }
        const { store, app, appliedConfigs } = createHarness({
            summaries,
            pagesBySessionId
        })
        stores.push(store)

        // Missing cwd on first import of a transcript-only session rejects with missing_cwd.
        const missingCwdRes = await app.request('/api/agy/import-sessions', {
            method: 'POST',
            body: JSON.stringify({ sessionIds: ['agy-1'] })
        })
        const missingCwdBody = await missingCwdRes.json() as { results: Array<Record<string, unknown>> }
        expect(missingCwdBody.results[0]).toMatchObject({
            agySessionId: 'agy-1',
            error: { code: 'missing_cwd' }
        })

        // First import with explicit cwd succeeds, sets agyImportedAt, and applies launch config.
        const createRes = await app.request('/api/agy/import-sessions', {
            method: 'POST',
            body: JSON.stringify({
                sessionIds: ['agy-1'],
                cwd: '/tmp/saved-proj-a',
                model: 'gemini-3.6-flash',
                effort: 'high',
                permissionMode: 'plan'
            })
        })
        const createBody = await createRes.json() as { success: boolean; results: Array<{ agySessionId: string; hapiSessionId: string; action: string; appended: number }> }
        expect(createBody.success).toBe(true)
        const hapiSessionId = createBody.results[0]!.hapiSessionId
        expect(createBody.results[0]).toMatchObject({
            agySessionId: 'agy-1',
            action: 'created',
            appended: 2
        })
        expect(appliedConfigs).toEqual([
            [hapiSessionId, { model: 'gemini-3.6-flash', effort: 'high', permissionMode: 'plan' }]
        ])

        const createdRow = store.sessions.getSessionByNamespace(hapiSessionId, 'default')!
        expect((createdRow.metadata as Record<string, unknown>).path).toBe('/tmp/saved-proj-a')
        expect(typeof (createdRow.metadata as Record<string, unknown>).agyImportedAt).toBe('number')
        expect((createdRow.metadata as Record<string, unknown>).agyImportedStepIndex).toBe(1)

        // GET /api/agy/sessions exposes savedCwd, acpResumeSupported, hapiSessionId, and continuedInHapi = undefined before HAPI turns.
        const listBeforeHapi = await (await app.request('/api/agy/sessions')).json() as { sessions: Array<Record<string, unknown>> }
        expect(listBeforeHapi.sessions[0]).toMatchObject({
            id: 'agy-1',
            cwd: null,
            savedCwd: '/tmp/saved-proj-a',
            acpResumeSupported: true,
            hapiSessionId
        })
        expect(listBeforeHapi.sessions[0]?.continuedInHapi).toBeUndefined()

        // Re-import with a different form cwd preserves savedCwd (/tmp/saved-proj-a) and appends new native messages!
        summaries[0] = agySummary({ cwd: null, messageCount: 3 })
        pagesBySessionId['agy-1'] = [agyTranscript({
            cwd: null,
            messageCount: 3,
            messages: [
                ...agyTranscript().messages,
                {
                    id: 'agy:agy-1:step:2:text',
                    anchor: 'step:2:text',
                    createdAt: 1_200,
                    content: agentMsg('Follow-up native step.')
                }
            ]
        })]

        const updateRes = await app.request('/api/agy/import-sessions', {
            method: 'POST',
            body: JSON.stringify({ sessionIds: ['agy-1'], cwd: '/tmp/form-proj-b' })
        })
        const updateBody = await updateRes.json() as { results: Array<Record<string, unknown>> }
        expect(updateBody.results[0]).toMatchObject({
            agySessionId: 'agy-1',
            hapiSessionId,
            action: 'updated',
            appended: 1
        })
        expect((store.sessions.getSessionByNamespace(hapiSessionId, 'default')!.metadata as Record<string, unknown>).path)
            .toBe('/tmp/saved-proj-a')
        expect((store.sessions.getSessionByNamespace(hapiSessionId, 'default')!.metadata as Record<string, unknown>).agyImportedStepIndex)
            .toBe(2)

        // Simulate a live HAPI user turn added after import -> continuedInHapi becomes true without decoding message contents, and re-import returns transcript_diverged (R4).
        store.messages.addMessage(hapiSessionId, userMsg('live turn from HAPI'), 'live-user-1')
        const originalGetAllMessages = store.messages.getAllMessages.bind(store.messages)
        store.messages.getAllMessages = () => {
            throw new Error('picker listing must not decode full chat history via getAllMessages')
        }
        const listAfterHapi = await (await app.request('/api/agy/sessions')).json() as { sessions: Array<Record<string, unknown>> }
        store.messages.getAllMessages = originalGetAllMessages
        expect(listAfterHapi.sessions[0]).toMatchObject({
            id: 'agy-1',
            hapiSessionId,
            continuedInHapi: true
        })

        pagesBySessionId['agy-1'] = [agyTranscript({
            cwd: null,
            messageCount: 4,
            messages: [
                ...pagesBySessionId['agy-1']![0]!.messages,
                {
                    id: 'agy:agy-1:step:3:text',
                    anchor: 'step:3:text',
                    createdAt: 1_300,
                    content: agentMsg('Native step after HAPI turn')
                }
            ]
        })]
        const divergedRes = await app.request('/api/agy/import-sessions', {
            method: 'POST',
            body: JSON.stringify({ sessionIds: ['agy-1'], cwd: '/tmp/saved-proj-a' })
        })
        const divergedBody = await divergedRes.json() as { results: Array<Record<string, unknown>> }
        expect(divergedBody.results[0]).toMatchObject({
            agySessionId: 'agy-1',
            hapiSessionId,
            error: { code: 'transcript_diverged' }
        })

        // A HAPI-originated Antigravity session (lacking agyImportedAt) must NOT be marked continuedInHapi
        // and must preserve R5 already_in_hapi on import!
        const nativeHapiSession = store.sessions.getOrCreateSession(
            'hapi-native-agy',
            { path: '/tmp/project', host: 'm-1.local', flavor: 'agy', machineId: 'm-1', agySessionId: 'agy-native-hapi' },
            null,
            'default'
        )
        store.messages.addMessage(nativeHapiSession.id, userMsg('started in HAPI'), 'hapi-turn-1')
        summaries.push(agySummary({ id: 'agy-native-hapi' }))
        pagesBySessionId['agy-native-hapi'] = [agyTranscript({ id: 'agy-native-hapi' })]

        const listWithNative = await (await app.request('/api/agy/sessions')).json() as { sessions: Array<Record<string, unknown>> }
        const nativeItem = listWithNative.sessions.find((item) => item.id === 'agy-native-hapi')
        expect(nativeItem?.hapiSessionId).toBe(nativeHapiSession.id)
        expect(nativeItem?.continuedInHapi).toBeUndefined()

        const alreadyInHapiRes = await app.request('/api/agy/import-sessions', {
            method: 'POST',
            body: JSON.stringify({ sessionIds: ['agy-native-hapi'], cwd: '/tmp/project' })
        })
        const alreadyInHapiBody = await alreadyInHapiRes.json() as { results: Array<Record<string, unknown>> }
        expect(alreadyInHapiBody.results[0]).toMatchObject({
            agySessionId: 'agy-native-hapi',
            hapiSessionId: nativeHapiSession.id,
            error: { code: 'already_in_hapi' }
        })
    })

    it('keeps Claude cwd: null imports unaffected while isolating Antigravity per-session flushing and empty errors', async () => {
        const claudeTranscript: LocalTranscript = {
            flavor: 'claude',
            id: 'claude-null-cwd',
            title: 'Claude without cwd',
            cwd: null,
            file: '/tmp/claude.jsonl',
            modifiedAt: 1,
            messages: [{ id: 'claude:u1', anchor: 'u1', createdAt: 1, content: userMsg('hi') }]
        }
        const flushingAgy = agyTranscript({
            id: 'agy-flushing',
            messages: [],
            extra: { importError: 'Antigravity transcript is still flushing; wait a moment and retry import' }
        })
        const emptyAgy = agyTranscript({
            id: 'agy-empty',
            messages: [],
            extra: { importError: 'Antigravity session has no importable messages' }
        })
        const healthyAgy = agyTranscript({ id: 'agy-ok' })

        const { store, app } = createHarness({
            pagesBySessionId: {
                'claude-null-cwd': [claudeTranscript],
                'agy-flushing': [flushingAgy],
                'agy-empty': [emptyAgy],
                'agy-ok': [healthyAgy]
            }
        })
        stores.push(store)

        const claudeRes = await app.request('/api/claude/import-sessions', {
            method: 'POST',
            body: JSON.stringify({ sessionIds: ['claude-null-cwd'], cwd: '/tmp/form-proj-b' })
        })
        const claudeBody = await claudeRes.json() as { results: Array<{ hapiSessionId: string; action: string }> }
        expect(claudeBody.results[0]?.action).toBe('created')
        expect((store.sessions.getSessionByNamespace(claudeBody.results[0]!.hapiSessionId, 'default')!.metadata as Record<string, unknown>).path)
            .toBe('/tmp')

        const batchRes = await app.request('/api/agy/import-sessions', {
            method: 'POST',
            body: JSON.stringify({ sessionIds: ['agy-flushing', 'agy-empty', 'agy-ok'] })
        })
        const batchBody = await batchRes.json() as { results: Array<Record<string, unknown>> }
        expect(batchBody.results).toEqual([
            expect.objectContaining({ agySessionId: 'agy-flushing', error: expect.objectContaining({ code: 'transcript_flushing' }) }),
            expect.objectContaining({ agySessionId: 'agy-empty', error: expect.objectContaining({ code: 'empty_transcript' }) }),
            expect.objectContaining({ agySessionId: 'agy-ok', action: 'created', appended: 2 })
        ])
    })

    it('reassembles multi-page transcripts, rejects mid-fetch revision drift, and enforces agy-imported-resume capability', async () => {
        const page0 = agyTranscript({
            messages: [agyTranscript().messages[0]!],
            nextMessageOffset: 1,
            totalMessages: 2,
            transcriptRevision: 'rev-1'
        })
        const page1 = agyTranscript({
            messages: [agyTranscript().messages[1]!],
            totalMessages: 2,
            transcriptRevision: 'rev-1'
        })
        let drift = false
        const engine = {
            listLocalSessionsForMachine: async (_machineId: string, payload: { messageOffset?: number }) => ({
                success: true,
                sessions: [(payload.messageOffset ?? 0) === 0
                    ? page0
                    : (drift ? { ...page1, transcriptRevision: 'rev-2' } : page1)]
            })
        } as unknown as SyncEngine

        const assembled = await fetchPagedLocalTranscript({
            source: AGY_LOCAL_SESSION_SOURCE,
            engine,
            machine: machine(),
            sessionId: 'agy-1'
        })
        expect(assembled.success).toBe(true)
        if (assembled.success) {
            expect(assembled.transcript?.messages).toHaveLength(2)
        }

        drift = true
        const drifted = await fetchPagedLocalTranscript({
            source: AGY_LOCAL_SESSION_SOURCE,
            engine,
            machine: machine(),
            sessionId: 'agy-1'
        })
        expect(drifted).toMatchObject({
            success: false,
            error: expect.stringContaining('changed while paging')
        })

        // Machine without AgyImportedResume is rejected with 503 upgrade prompt.
        const oldCliHarness = createHarness({
            onlineMachines: [machine('m-old', [MACHINE_CAPABILITIES.LocalSessionImport])]
        })
        stores.push(oldCliHarness.store)
        const upgradeRes = await oldCliHarness.app.request('/api/agy/sessions')
        expect(upgradeRes.status).toBe(503)
        expect((await upgradeRes.json() as { error: string }).error).toContain('Antigravity runner does not support local history import')
    })

    it("keeps another machine's Antigravity session with the same agySessionId untouched during import and keepalive dedup", async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(
            store,
            { of: () => ({ to: () => ({ emit() {} }) }) } as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        )
        stores.push(store)
        engines.push(engine)

        const otherMachineSession = engine.getOrCreateSession(
            'agy-machine-b',
            { path: '/tmp/project', host: 'b', flavor: 'agy', machineId: 'machine-b', agySessionId: 'agy-1' },
            null,
            'default'
        )
        store.messages.addMessage(otherMachineSession.id, userMsg('machine b message'), 'b-1')
        engine.handleSessionAlive({ sid: otherMachineSession.id, time: Date.now() })

        const imported = await importLocalTranscript({
            store,
            engine,
            namespace: 'default',
            source: AGY_LOCAL_SESSION_SOURCE,
            transcript: agyTranscript(),
            machine: machine('machine-a')
        })
        expect(imported).toMatchObject({ action: 'created', appended: 2 })
        engine.handleSessionAlive({ sid: otherMachineSession.id, time: Date.now() })
        for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 5))

        expect(store.sessions.getSessionByNamespace(imported.hapiSessionId!, 'default')).not.toBeNull()
        expect(store.sessions.getSessionByNamespace(otherMachineSession.id, 'default')).not.toBeNull()
    })

    it('supports listing and importing local sessions in named namespaces scoped to the caller namespace', async () => {
        const store = new Store(':memory:')
        stores.push(store)
        const teamMachine = machine('m-team', [MACHINE_CAPABILITIES.LocalSessionImport, MACHINE_CAPABILITIES.AgyImportedResume], 'team-alpha')
        const defaultMachine = machine('m-default', [MACHINE_CAPABILITIES.LocalSessionImport, MACHINE_CAPABILITIES.AgyImportedResume], 'default')
        const machines = [defaultMachine, teamMachine]
        const pickedMachineIds: string[] = []

        const claudeTranscript: LocalTranscript = {
            flavor: 'claude',
            id: 'claude-team-1',
            title: 'Team Claude session',
            cwd: '/tmp/project',
            file: '/tmp/claude-team-1.jsonl',
            modifiedAt: 1,
            messages: [{ id: 'claude:u1', anchor: 'u1', createdAt: 1, content: userMsg('team hi') }]
        }
        const claudeSummary: LocalTranscriptSummary = {
            flavor: 'claude',
            id: 'claude-team-1',
            title: 'Team Claude session',
            cwd: '/tmp/project',
            file: '/tmp/claude-team-1.jsonl',
            modifiedAt: 1
        }

        const engine = {
            getOnlineMachinesByNamespace: (ns: string) => machines.filter((candidate) => candidate.namespace === ns),
            getSessionsByNamespace: (ns: string) => store.sessions.getSessionsByNamespace(ns),
            listLocalSessionsForMachine: async (machineId: string, payload: Record<string, unknown>) => {
                pickedMachineIds.push(machineId)
                const isClaude = payload.flavor === 'claude'
                if (!payload.sessionIds) {
                    return { success: true, sessions: [isClaude ? claudeSummary : agySummary({ id: 'agy-team-1' })] }
                }
                return { success: true, sessions: [isClaude ? claudeTranscript : agyTranscript({ id: 'agy-team-1' })] }
            },
            recordSessionActivity: () => {},
            reconcileNotifySignalAfterImport: () => {},
            handleRealtimeEvent: () => {},
            applySessionConfig: async () => {}
        } as unknown as SyncEngine

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'team-alpha')
            await next()
        })
        app.route('/api', createLocalSessionRoutes({
            store,
            getSyncEngine: () => engine,
            sources: [AGY_LOCAL_SESSION_SOURCE, CLAUDE_LOCAL_SESSION_SOURCE]
        }))

        const agyList = await app.request('/api/agy/sessions')
        expect(agyList.status).toBe(200)
        expect(await agyList.json()).toMatchObject({
            success: true,
            machineId: 'm-team',
            sessions: [expect.objectContaining({ id: 'agy-team-1' })]
        })

        const agyImport = await app.request('/api/agy/import-sessions', {
            method: 'POST',
            body: JSON.stringify({ sessionIds: ['agy-team-1'], cwd: '/tmp/project' })
        })
        expect(agyImport.status).toBe(200)
        const agyBody = await agyImport.json() as { success: boolean; machineId: string; results: Array<{ hapiSessionId: string; action: string }> }
        const agyHapiSessionId = agyBody.results[0]!.hapiSessionId
        expect(agyBody).toMatchObject({
            success: true,
            machineId: 'm-team',
            results: [expect.objectContaining({ action: 'created' })]
        })
        expect(store.sessions.getSessionByNamespace(agyHapiSessionId, 'team-alpha')).not.toBeNull()
        expect(store.sessions.getSessionByNamespace(agyHapiSessionId, 'default')).toBeNull()

        const claudeList = await app.request('/api/claude/sessions')
        expect(claudeList.status).toBe(200)
        expect(await claudeList.json()).toMatchObject({
            success: true,
            machineId: 'm-team',
            sessions: [expect.objectContaining({ id: 'claude-team-1' })]
        })

        const claudeImport = await app.request('/api/claude/import-sessions', {
            method: 'POST',
            body: JSON.stringify({ sessionIds: ['claude-team-1'], cwd: '/tmp/project' })
        })
        expect(claudeImport.status).toBe(200)
        const claudeBody = await claudeImport.json() as { success: boolean; machineId: string; results: Array<{ hapiSessionId: string; action: string }> }
        const claudeHapiSessionId = claudeBody.results[0]!.hapiSessionId
        expect(claudeBody).toMatchObject({
            success: true,
            machineId: 'm-team',
            results: [expect.objectContaining({ action: 'created' })]
        })
        expect(store.sessions.getSessionByNamespace(claudeHapiSessionId, 'team-alpha')).not.toBeNull()
        expect(store.sessions.getSessionByNamespace(claudeHapiSessionId, 'default')).toBeNull()
        expect(pickedMachineIds.every((id) => id === 'm-team')).toBe(true)
    })
})
