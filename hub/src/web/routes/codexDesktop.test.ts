import { afterEach, describe, expect, it } from 'bun:test'
import type { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { AGENT_MESSAGE_PAYLOAD_TYPE, notifyBlockerKey, type SyncEvent } from '@hapi/protocol'
import { Store } from '../../store'
import { SyncEngine, type Machine } from '../../sync/syncEngine'
import { RpcRegistry } from '../../socket/rpcRegistry'
import type { WebAppEnv } from '../middleware/auth'
import { createCodexDesktopRoutes, getDarwinCodexOpenArgs, importSelectedCodexSessions, type CodexImportedMessageContent } from './codexDesktop'

const originalCodexHome = process.env.CODEX_HOME

function createMachine(id: string, workspaceRoots: string[], namespace = 'default'): Machine {
    return {
        id,
        namespace,
        seq: 0,
        createdAt: 0,
        updatedAt: 0,
        active: true,
        activeAt: 0,
        metadata: {
            host: id,
            platform: 'linux',
            happyCliVersion: '0.0.0-test',
            workspaceRoots
        },
        metadataVersion: 1,
        runnerState: null,
        runnerStateVersion: 1
    }
}

function createImportSyncEngine(store: Store, machines: Machine[], transcripts?: () => unknown[]): SyncEngine {
    const engine = {
        getOnlineMachinesByNamespace: (namespace: string) => machines.filter((machine) => (
            machine.namespace === namespace && machine.active
        )),
        getSessionsByNamespace: (namespace: string) => (
            store.sessions.getSessionsByNamespace(namespace) as unknown as ReturnType<SyncEngine['getSessionsByNamespace']>
        ),
        getOrCreateSession: (
            tag: string,
            metadata: unknown,
            agentState: unknown,
            namespace: string
        ) => (
            store.sessions.getOrCreateSession(tag, metadata, agentState, namespace) as unknown as ReturnType<SyncEngine['getOrCreateSession']>
        ),
        handleRealtimeEvent: () => {},
        reconcileNotifySignalAfterImport: () => {},
        snapshotNotifyStateAcrossDuplicateSessions: () => ({ sessions: [], capturedAt: 0 }),
        computeNotifyStateAcrossDuplicateSessions: () => ({ signal: null, boundaryAt: null, authorCutoff: null }),
        applyReconciledNotifyState: () => {},
        recordSessionActivity: (sessionId: string, updatedAt: number) => {
            store.sessions.touchSessionUpdatedAt(sessionId, updatedAt, 'default')
        }
    } as unknown as SyncEngine
    return transcripts ? withLegacyCodexSessions(engine, transcripts) : engine
}

/**
 * Serve the legacy ListCodexSessions RPC from the given provider: the
 * pre-registry wire shape the hub consumes through the source descriptor's
 * legacy fallback (summaries for list calls, transcripts for id fetches).
 */
function withLegacyCodexSessions(engine: SyncEngine, provider: () => unknown[]): SyncEngine {
    ;(engine as unknown as Record<string, unknown>).listCodexSessionsForMachine = async (_machineId: string, _cwd: unknown, sessionIds?: string[] | null) => {
        const wanted = sessionIds?.length ? new Set(sessionIds) : null
        const sessions = provider()
            .filter((session): session is Record<string, unknown> => session !== null && typeof session === 'object')
            .filter((session) => !wanted || wanted.has(session.id as string))
        return {
            success: true,
            sessions: wanted
                ? sessions
                : sessions.map((session) => ({ ...session, messages: undefined }))
        }
    }
    return engine
}

function codexUserMessage(text: string) {
    return {
        role: 'user',
        content: { type: 'text', text },
        meta: { sentFrom: 'cli' }
    } as const
}

function codexAgentMessage(message: string, id = 'assistant-1') {
    return {
        role: 'agent',
        content: { type: AGENT_MESSAGE_PAYLOAD_TYPE, data: { type: 'message', message, id } },
        meta: { sentFrom: 'cli' }
    } as const
}

/** Commit-3 runner fixture: the transcript rows ListLocalSessions delivers. */
function codexThreadFixture(id: string, messages: CodexImportedMessageContent[], overrides: {
    title?: string
    cwd?: string
} = {}) {
    return {
        id,
        title: overrides.title ?? `Codex thread ${id}`,
        cwd: overrides.cwd ?? 'C:\\work\\project',
        file: `rollout-${id}.jsonl`,
        modifiedAt: 1,
        messages
    }
}

function createRoutesApp(namespace: string): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => {
        c.set('namespace', namespace)
        await next()
    })
    app.route('/api', createCodexDesktopRoutes({
        store: new Store(':memory:'),
        getSyncEngine: () => null
    }))
    return app
}

describe('Codex Desktop import routes', () => {
    afterEach(() => {
        if (originalCodexHome === undefined) {
            delete process.env.CODEX_HOME
        } else {
            process.env.CODEX_HOME = originalCodexHome
        }
    })

    it('imports normal response_item chat messages', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        const codexSessionId = '11111111-1111-4111-8111-111111111111'

        try {
            const result = await importSelectedCodexSessions({
                codexSessionIds: [codexSessionId],
                store,
                namespace: 'default',
                getSyncEngine: () => withLegacyCodexSessions(engine, () => [codexThreadFixture(codexSessionId, [ codexUserMessage('normal user message'), codexAgentMessage('normal assistant message', 'assistant-1') ])]),
            })

            expect(result.success).toBe(true)
            const session = store.sessions.getSessionsByNamespace('default')[0]
            expect(session).toBeDefined()
            expect(engine.getSession(session.id)?.metadata?.codexImportedAt).toEqual(expect.any(Number))
            expect(engine.getSession(session.id)?.hasConversationContent).toBe(true)
            const messages = store.messages.getAllMessages(session.id)
            expect(messages).toHaveLength(2)
            expect(messages[0].content).toEqual({
                role: 'user',
                content: {
                    type: 'text',
                    text: 'normal user message'
                },
                meta: {
                    sentFrom: 'cli'
                }
            })
            expect(messages[1].content).toEqual({
                role: 'agent',
                content: {
                    type: AGENT_MESSAGE_PAYLOAD_TYPE,
                    data: {
                        type: 'message',
                        message: 'normal assistant message',
                        id: expect.any(String)
                    }
                },
                meta: {
                    sentFrom: 'cli'
                }
            })
        } finally {
            engine.stop()
            store.close()
        }
    })

    it('refuses a transcript import for an active Codex thread when stored messages do not match its prefix', async () => {
        const store = new Store(':memory:')
        const codexSessionId = '10101010-1010-4010-8010-101010101010'

        try {
            const liveSession = store.sessions.getOrCreateSession('live-session', {
                path: 'C:\\work\\project',
                flavor: 'codex',
                codexSessionId
            }, {}, 'default')
            store.messages.addMessage(liveSession.id, {
                role: 'user',
                content: { type: 'text', text: 'different from the transcript' }
            }, 'live-1')
            const engine = {
                getSessionsByNamespace: () => [{ ...liveSession, active: true }]
            } as unknown as SyncEngine

            const result = await importSelectedCodexSessions({
                codexSessionIds: [codexSessionId],
                store,
                namespace: 'default',
                getSyncEngine: () => withLegacyCodexSessions(engine, () => [codexThreadFixture(codexSessionId, [ codexUserMessage('normal user message'), codexAgentMessage('normal assistant message') ])]),
            })

            expect(result.success).toBe(false)
            if (result.success) throw new Error('Expected active-session transcript import to fail')
            expect(result.error).toContain('matching HAPI session is active')
            expect(store.sessions.getSessionsByNamespace('default')).toHaveLength(1)
            expect(store.messages.getAllMessages(liveSession.id)).toHaveLength(1)
        } finally {
            store.close()
        }
    })

    it('updates an existing forked import when syncing the original Codex session id', async () => {
        const store = new Store(':memory:')
        const codexSessionId = '12121212-1212-4121-8121-121212121212'

        try {
            const first = await importSelectedCodexSessions({
                codexSessionIds: [codexSessionId],
                store,
                namespace: 'default',
                getSyncEngine: () => createImportSyncEngine(store, [], () => [codexThreadFixture(codexSessionId, [ codexUserMessage('normal user message'), codexAgentMessage('normal assistant message') ])]),
            })
            expect(first.success).toBe(true)

            const imported = store.sessions.getSessionsByNamespace('default')[0]
            expect(imported).toBeDefined()
            store.sessions.updateSessionMetadata(imported.id, {
                ...(imported.metadata ?? {}),
                codexSessionId: 'fork-session-id',
                codexSourceSessionId: codexSessionId
            }, imported.metadataVersion, 'default')

            const second = await importSelectedCodexSessions({
                codexSessionIds: [codexSessionId],
                store,
                namespace: 'default',
                getSyncEngine: () => createImportSyncEngine(store, [], () => [codexThreadFixture(codexSessionId, [ codexUserMessage('normal user message'), codexAgentMessage('normal assistant message') ])]),
            })

            expect(second.success).toBe(true)
            const sessions = store.sessions.getSessionsByNamespace('default')
            expect(sessions).toHaveLength(1)
            expect(sessions[0]?.metadata).toMatchObject({
                codexSessionId: 'fork-session-id',
                codexSourceSessionId: codexSessionId
            })
        } finally {
            store.close()
        }
    })

    it('deduplicates mirrored event_msg and response_item user messages', async () => {
        const store = new Store(':memory:')
        const codexSessionId = '66666666-6666-4666-8666-666666666666'

        try {
            const result = await importSelectedCodexSessions({
                codexSessionIds: [codexSessionId],
                store,
                namespace: 'default',
                getSyncEngine: () => createImportSyncEngine(store, [], () => [codexThreadFixture(codexSessionId, [ codexUserMessage('mirrored user message') ])]),
            })

            expect(result.success).toBe(true)
            const session = store.sessions.getSessionsByNamespace('default')[0]
            expect(session).toBeDefined()
            const messages = store.messages.getAllMessages(session.id)
            expect(messages).toHaveLength(1)
            expect(messages[0].content).toEqual({
                role: 'user',
                content: {
                    type: 'text',
                    text: 'mirrored user message'
                },
                meta: {
                    sentFrom: 'cli'
                }
            })
        } finally {
            store.close()
        }
    })

    it('deduplicates adjacent mirrored agent messages with different ids', async () => {
        const store = new Store(':memory:')
        const codexSessionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

        try {
            const result = await importSelectedCodexSessions({
                codexSessionIds: [codexSessionId],
                store,
                namespace: 'default',
                getSyncEngine: () => createImportSyncEngine(store, [], () => [codexThreadFixture(codexSessionId, [ codexAgentMessage('duplicated assistant message', 'event-msg-id') ])]),
            })

            expect(result.success).toBe(true)
            const session = store.sessions.getSessionsByNamespace('default')[0]
            expect(session).toBeDefined()
            const messages = store.messages.getAllMessages(session.id)
            expect(messages).toHaveLength(1)
            expect(messages[0].content).toEqual({
                role: 'agent',
                content: {
                    type: AGENT_MESSAGE_PAYLOAD_TYPE,
                    data: {
                        type: 'message',
                        message: 'duplicated assistant message',
                        id: expect.any(String)
                    }
                },
                meta: {
                    sentFrom: 'cli'
                }
            })
        } finally {
            store.close()
        }
    })

    it('skips injected response_item user context messages', async () => {
        const store = new Store(':memory:')
        const codexSessionId = '88888888-8888-4888-8888-888888888888'

        try {
            const result = await importSelectedCodexSessions({
                codexSessionIds: [codexSessionId],
                store,
                namespace: 'default',
                getSyncEngine: () => createImportSyncEngine(store, [], () => [codexThreadFixture(codexSessionId, [ codexUserMessage('real event user message') ])]),
            })

            expect(result.success).toBe(true)
            const session = store.sessions.getSessionsByNamespace('default')[0]
            expect(session).toBeDefined()
            const messages = store.messages.getAllMessages(session.id)
            expect(messages).toHaveLength(1)
            expect(messages[0].content).toEqual({
                role: 'user',
                content: {
                    type: 'text',
                    text: 'real event user message'
                },
                meta: {
                    sentFrom: 'cli'
                }
            })
        } finally {
            store.close()
        }
    })

    it('preserves a real response_item user prompt containing embedded environment_context text', async () => {
        const store = new Store(':memory:')
        const codexSessionId = 'abababab-abab-4bab-8bab-abababababab'

        try {
            const result = await importSelectedCodexSessions({
                codexSessionIds: [codexSessionId],
                store,
                namespace: 'default',
                getSyncEngine: () => createImportSyncEngine(store, [], () => [codexThreadFixture(codexSessionId, [ codexUserMessage('Please inspect this transcript block:\n<environment_context>\n<current_date>2026-07-07</current_date>\n</environment_context>\nThis is part of my prompt.') ])]),
            })

            expect(result.success).toBe(true)
            const session = store.sessions.getSessionsByNamespace('default')[0]
            expect(session).toBeDefined()
            const messages = store.messages.getAllMessages(session.id)
            expect(messages).toHaveLength(1)
            expect(messages[0].content).toMatchObject({
                role: 'user',
                content: {
                    type: 'text',
                    text: expect.stringContaining('<environment_context>')
                }
            })
        } finally {
            store.close()
        }
    })

    it('preserves adjacent duplicate messages from the same transcript source', async () => {
        const store = new Store(':memory:')
        const codexSessionId = 'babababa-baba-4aba-8aba-babababababa'

        try {
            const result = await importSelectedCodexSessions({
                codexSessionIds: [codexSessionId],
                store,
                namespace: 'default',
                getSyncEngine: () => createImportSyncEngine(store, [], () => [codexThreadFixture(codexSessionId, [ codexUserMessage('same source user message'), codexUserMessage('same source user message'), codexAgentMessage('same source assistant message', 'assistant-1'), codexAgentMessage('same source assistant message', 'assistant-2') ])]),
            })

            expect(result.success).toBe(true)
            const session = store.sessions.getSessionsByNamespace('default')[0]
            expect(session).toBeDefined()
            const messages = store.messages.getAllMessages(session.id)
            expect(messages).toHaveLength(4)
            expect(messages.map((message) => (message.content as { role?: unknown }).role)).toEqual([
                'user',
                'user',
                'agent',
                'agent'
            ])
        } finally {
            store.close()
        }
    })

    it('keeps a later response_item-only user turn with the same text', async () => {
        const store = new Store(':memory:')
        const codexSessionId = '99999999-9999-4999-8999-999999999999'

        try {
            const result = await importSelectedCodexSessions({
                codexSessionIds: [codexSessionId],
                store,
                namespace: 'default',
                getSyncEngine: () => createImportSyncEngine(store, [], () => [codexThreadFixture(codexSessionId, [ codexUserMessage('repeat user message'), codexAgentMessage('assistant answer'), codexUserMessage('repeat user message') ])]),
            })

            expect(result.success).toBe(true)
            const session = store.sessions.getSessionsByNamespace('default')[0]
            expect(session).toBeDefined()
            const messages = store.messages.getAllMessages(session.id)
            const roles = messages.map((message) => (message.content as { role?: unknown }).role)
            expect(roles).toEqual(['user', 'agent', 'user'])
            expect(messages[0].content).toMatchObject({
                role: 'user',
                content: {
                    type: 'text',
                    text: 'repeat user message'
                }
            })
            expect(messages[2].content).toMatchObject({
                role: 'user',
                content: {
                    type: 'text',
                    text: 'repeat user message'
                }
            })
        } finally {
            store.close()
        }
    })

    it('keeps distinct user turns while deduplicating mirrored user events', async () => {
        const store = new Store(':memory:')
        const codexSessionId = '77777777-7777-4777-8777-777777777777'

        try {
            const result = await importSelectedCodexSessions({
                codexSessionIds: [codexSessionId],
                store,
                namespace: 'default',
                getSyncEngine: () => createImportSyncEngine(store, [], () => [codexThreadFixture(codexSessionId, [ codexUserMessage('first user message'), codexUserMessage('second user message') ])]),
            })

            expect(result.success).toBe(true)
            const session = store.sessions.getSessionsByNamespace('default')[0]
            expect(session).toBeDefined()
            const messages = store.messages.getAllMessages(session.id)
            expect(messages).toHaveLength(2)
            expect(messages.map((message) => message.content)).toEqual([
                {
                    role: 'user',
                    content: {
                        type: 'text',
                        text: 'first user message'
                    },
                    meta: {
                        sentFrom: 'cli'
                    }
                },
                {
                    role: 'user',
                    content: {
                        type: 'text',
                        text: 'second user message'
                    },
                    meta: {
                        sentFrom: 'cli'
                    }
                }
            ])
        } finally {
            store.close()
        }
    })

    it('uses the runner-resolved thread title for the imported session name', async () => {
        const store = new Store(':memory:')
        const codexSessionId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

        try {
            const result = await importSelectedCodexSessions({
                codexSessionIds: [codexSessionId],
                store,
                namespace: 'default',
                getSyncEngine: () => createImportSyncEngine(store, [], () => [codexThreadFixture(codexSessionId, [ codexUserMessage('normal user message'), codexAgentMessage('normal assistant message') ], { title: 'new thread title' })]),
            })

            expect(result.success).toBe(true)
            const session = store.sessions.getSessionsByNamespace('default')[0]
            expect(session.metadata).toMatchObject({
                name: 'new thread title',
                flavor: 'codex',
                codexSessionId
            })
        } finally {
            store.close()
        }
    })

    it('uses the transcript-derived title when the runner sends no thread name override', async () => {
        const store = new Store(':memory:')
        const codexSessionId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

        try {
            const result = await importSelectedCodexSessions({
                codexSessionIds: [codexSessionId],
                store,
                namespace: 'default',
                getSyncEngine: () => createImportSyncEngine(store, [], () => [codexThreadFixture(codexSessionId, [ codexUserMessage('normal user message'), codexAgentMessage('normal assistant message') ], { title: 'normal user message' })]),
            })

            expect(result.success).toBe(true)
            const session = store.sessions.getSessionsByNamespace('default')[0]
            expect(session.metadata).toMatchObject({
                name: 'normal user message',
                flavor: 'codex',
                codexSessionId
            })
        } finally {
            store.close()
        }
    })

    it('uses the fixture title when the runner index has no entry for the thread', async () => {
        const store = new Store(':memory:')
        const codexSessionId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'

        try {
            const result = await importSelectedCodexSessions({
                codexSessionIds: [codexSessionId],
                store,
                namespace: 'default',
                getSyncEngine: () => createImportSyncEngine(store, [], () => [codexThreadFixture(codexSessionId, [ codexUserMessage('normal user message'), codexAgentMessage('normal assistant message') ], { title: 'normal user message' })]),
            })

            expect(result.success).toBe(true)
            const session = store.sessions.getSessionsByNamespace('default')[0]
            expect(session.metadata).toMatchObject({
                name: 'normal user message',
                flavor: 'codex',
                codexSessionId
            })
        } finally {
            store.close()
        }
    })

    it('applies selected Standard and Plan config before an imported session is resumed', async () => {
        const store = new Store(':memory:')
        const codexSessionId = '23232323-2323-4232-8232-232323232323'
        const engine = createImportSyncEngine(store, [
            createMachine('machine-1', ['/home/user/workspace'])
        ])
        const applied: Array<{ sessionId: string; config: unknown }> = []
        ;(engine as unknown as { applySessionConfig: (sessionId: string, config: unknown) => Promise<void> }).applySessionConfig = async (sessionId, config) => {
            applied.push({ sessionId, config })
        }

        try {
            const result = await importSelectedCodexSessions({
                codexSessionIds: [codexSessionId],
                store,
                namespace: 'default',
                getSyncEngine: () => withLegacyCodexSessions(engine, () => [codexThreadFixture(codexSessionId, [ codexUserMessage('normal user message'), codexAgentMessage('normal assistant message') ], { cwd: '/home/user/workspace/project' })]),
                serviceTier: 'standard',
                collaborationMode: 'plan',
            })

            expect(result.success).toBe(true)
            const importedSessionId = result.success ? result.hapiSessionIds?.[0] : undefined
            expect(importedSessionId).toBeDefined()
            if (!importedSessionId) {
                throw new Error('Imported session id missing')
            }
            expect(applied).toEqual([{
                sessionId: importedSessionId,
                config: { serviceTier: 'standard', collaborationMode: 'plan' }
            }])
        } finally {
            store.close()
        }
    })

    it('binds the sync to the unique online machine that owns the cwd', async () => {
        const store = new Store(':memory:')
        const codexSessionId = '22222222-2222-4222-8222-222222222222'
        const engine = createImportSyncEngine(store, [
            createMachine('machine-1', ['/home/user/workspace']),
            createMachine('machine-2', ['/other/workspace'])
        ])
        const listCalls: Array<{ machineId: string; cwd: string | null }> = []
        ;(engine as unknown as { listCodexSessionsForMachine: unknown }).listCodexSessionsForMachine = async (machineId: string, cwd: string | null) => {
            listCalls.push({ machineId, cwd })
            return {
                success: true,
                sessions: [codexThreadFixture(codexSessionId, [
                    codexUserMessage('normal user message'),
                    codexAgentMessage('normal assistant message')
                ], { cwd: '/home/user/workspace/project' })]
            }
        }
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))

        try {
            const response = await app.request('/api/codex/sync-session', {
                method: 'POST',
                body: JSON.stringify({ sessionIds: [codexSessionId], cwd: '/home/user/workspace/project' })
            })
            const body = await response.json() as { success: boolean }
            expect(body.success).toBe(true)
            expect(listCalls).toEqual([{ machineId: 'machine-1', cwd: '/home/user/workspace/project' }])
            const session = store.sessions.getSessionsByNamespace('default')[0]
            expect(session.metadata).toMatchObject({
                path: '/home/user/workspace/project',
                machineId: 'machine-1'
            })
        } finally {
            store.close()
        }
    })

    it('syncs through the first online machine when several machines own the cwd', async () => {
        const store = new Store(':memory:')
        const codexSessionId = '33333333-3333-4333-8333-333333333333'
        const engine = createImportSyncEngine(store, [
            createMachine('machine-1', ['/home/user/workspace']),
            createMachine('machine-2', ['/home/user/workspace/project'])
        ])
        const listCalls: string[] = []
        ;(engine as unknown as { listCodexSessionsForMachine: unknown }).listCodexSessionsForMachine = async (machineId: string) => {
            listCalls.push(machineId)
            return {
                success: true,
                sessions: [codexThreadFixture(codexSessionId, [
                    codexUserMessage('normal user message'),
                    codexAgentMessage('normal assistant message')
                ], { cwd: '/home/user/workspace/project' })]
            }
        }
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))

        try {
            const response = await app.request('/api/codex/sync-session', {
                method: 'POST',
                body: JSON.stringify({ sessionIds: [codexSessionId], cwd: '/home/user/workspace/project' })
            })
            const body = await response.json() as { success: boolean }
            expect(body.success).toBe(true)
            expect(listCalls).toEqual(['machine-1'])
            const session = store.sessions.getSessionsByNamespace('default')[0]
            expect(session.metadata).toMatchObject({ machineId: 'machine-1' })
        } finally {
            store.close()
        }
    })

    it('syncs through the first online machine when none owns the cwd', async () => {
        const store = new Store(':memory:')
        const codexSessionId = '44444444-4444-4444-8444-444444444444'
        const engine = createImportSyncEngine(store, [
            createMachine('machine-1', ['/home/user/other'])
        ])
        const listCalls: string[] = []
        ;(engine as unknown as { listCodexSessionsForMachine: unknown }).listCodexSessionsForMachine = async (machineId: string) => {
            listCalls.push(machineId)
            return {
                success: true,
                sessions: [codexThreadFixture(codexSessionId, [
                    codexUserMessage('normal user message'),
                    codexAgentMessage('normal assistant message')
                ], { cwd: '/home/user/workspace/project' })]
            }
        }
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))

        try {
            const response = await app.request('/api/codex/sync-session', {
                method: 'POST',
                body: JSON.stringify({ sessionIds: [codexSessionId], cwd: '/home/user/workspace/project' })
            })
            const body = await response.json() as { success: boolean }
            expect(body.success).toBe(true)
            expect(listCalls).toEqual(['machine-1'])
            const session = store.sessions.getSessionsByNamespace('default')[0]
            expect(session.metadata).toMatchObject({ machineId: 'machine-1' })
        } finally {
            store.close()
        }
    })

    it('does not append a Runner transcript to a session bound to another machine', async () => {
        const store = new Store(':memory:')
        const codexSessionId = '55555555-5555-4555-8555-555555555555'
        store.sessions.getOrCreateSession(randomUUID(), {
            path: '/home/user/workspace/project',
            flavor: 'codex',
            codexSessionId,
            machineId: 'machine-existing'
        }, {}, 'default')
        const engine = createImportSyncEngine(store, [
            createMachine('machine-new', ['/home/user/workspace'])
        ])

        try {
            const result = await importSelectedCodexSessions({
                codexSessionIds: [codexSessionId],
                store,
                namespace: 'default',
                getSyncEngine: () => withLegacyCodexSessions(engine, () => [codexThreadFixture(codexSessionId, [ codexUserMessage('normal user message'), codexAgentMessage('normal assistant message') ], { cwd: '/home/user/workspace/project' })]),
                machineId: 'machine-new',
            })

            expect(result.success).toBe(true)
            const sessions = store.sessions.getSessionsByNamespace('default')
            expect(sessions).toHaveLength(2)
            expect(sessions.some((session) => (
                (session.metadata as Record<string, unknown> | null)?.path === '/home/user/workspace/project'
                && (session.metadata as Record<string, unknown> | null)?.machineId === 'machine-new'
            ))).toBe(true)
            expect(sessions.some((session) => (
                (session.metadata as Record<string, unknown> | null)?.path === '/home/user/workspace/project'
                && (session.metadata as Record<string, unknown> | null)?.machineId === 'machine-existing'
            ))).toBe(true)
        } finally {
            store.close()
        }
    })

    it('rejects Codex desktop sidecar routes outside the default namespace', async () => {
        const app = createRoutesApp('team-a')
        const response = await app.request('/api/codex/status')

        expect(response.status).toBe(403)
        expect(await response.json()).toEqual({
            success: false,
            error: 'Codex transcript import is not available outside the default namespace'
        })

        // Transcript list and sync are available in every namespace.
        const listResponse = await app.request('/api/codex/sessions')
        expect(listResponse.status).toBe(503)
        expect(await listResponse.json()).toMatchObject({
            success: false,
            error: 'No online machine available for Codex history import'
        })
    })

    it('allows Codex transcript endpoints in the default namespace', async () => {
        const codexHome = mkdtempSync(join(tmpdir(), 'hapi-codex-home-route-test-'))
        process.env.CODEX_HOME = codexHome

        try {
            const app = createRoutesApp('default')
            const response = await app.request('/api/codex/sessions')

            expect(response.status).toBe(503)
            expect(await response.json()).toEqual({
                success: false,
                error: 'No online machine available for Codex history import',
                sessions: []
            })
        } finally {
            rmSync(codexHome, { recursive: true, force: true })
        }
    })

    it('does not fall back to another Runner when the requested machine is offline', async () => {
        const store = new Store(':memory:')
        let listCalls = 0
        const engine = {
            getOnlineMachinesByNamespace: () => [createMachine('online-machine', ['/tmp'])],
            listCodexSessionsForMachine: async () => {
                listCalls += 1
                return { success: true, sessions: [] }
            }
        } as unknown as SyncEngine
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))

        try {
            const response = await app.request('/api/codex/sessions?machineId=offline-machine')
            expect(response.status).toBe(503)
            expect(listCalls).toBe(0)
        } finally {
            store.close()
        }
    })

    it('does not append imports to an archived Codex session', async () => {
        const store = new Store(':memory:')
        const codexSessionId = '15151515-1515-4515-8515-151515151515'
        const archived = store.sessions.getOrCreateSession('archived-session', {
            path: 'C:\\work\\project',
            flavor: 'codex',
            codexSessionId,
            lifecycleState: 'archived'
        }, {}, 'default')
        store.messages.addMessage(archived.id, { type: 'text', text: 'archived old message' }, 'archived-1')

        try {
            const result = await importSelectedCodexSessions({
                codexSessionIds: [codexSessionId],
                store,
                namespace: 'default',
                getSyncEngine: () => createImportSyncEngine(store, [], () => [codexThreadFixture(codexSessionId, [ codexUserMessage('normal user message'), codexAgentMessage('normal assistant message') ])]),
            })

            expect(result.success).toBe(true)
            const sessions = store.sessions.getSessionsByNamespace('default')
            expect(sessions).toHaveLength(2)
            expect(result.hapiSessionIds?.[0]).not.toBe(archived.id)
            expect(store.messages.getAllMessages(archived.id)).toHaveLength(1)
            expect(store.messages.getAllMessages(result.hapiSessionIds![0]!)).toHaveLength(2)
        } finally {
            store.close()
        }
    })

    it('does not treat one session with duplicate Codex import ids as a duplicate group', async () => {
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('imported-session', {
            codexSessionId: 'codex-thread-1',
            codexSourceSessionId: 'codex-thread-1',
            lifecycleState: 'imported'
        }, {}, 'default')
        store.messages.addMessage(session.id, { type: 'text', text: 'imported message' }, 'message-1')
        app.route('/api', createCodexDesktopRoutes({
            store,
            getSyncEngine: () => null
        }))

        try {
            const duplicateResponse = await app.request('/api/codex/duplicate-sessions', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ sessionIds: ['codex-thread-1'] })
            })

            expect(duplicateResponse.status).toBe(200)
            const duplicateBody = await duplicateResponse.json() as { success: true; duplicates: unknown[] }
            expect(duplicateBody.success).toBe(true)
            expect(duplicateBody.duplicates).toEqual([])

            const mergeResponse = await app.request('/api/codex/merge-duplicate-sessions', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ sessionIds: ['codex-thread-1'] })
            })

            expect(mergeResponse.status).toBe(200)
            const mergeBody = await mergeResponse.json() as { success: true; merged: unknown[]; mergedCount: number }
            expect(mergeBody.success).toBe(true)
            expect(mergeBody.merged).toEqual([])
            expect(mergeBody.mergedCount).toBe(0)
            expect(store.sessions.getSessionByNamespace(session.id, 'default')).toBeDefined()
            expect(store.messages.getAllMessages(session.id)).toHaveLength(1)
        } finally {
            store.close()
        }
    })

    it('does not treat archived Codex sessions as mergeable duplicates', async () => {
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        const store = new Store(':memory:')
        const archived = store.sessions.getOrCreateSession('archived-session', {
            codexSessionId: 'codex-thread-1',
            lifecycleState: 'archived'
        }, {}, 'default')
        const imported = store.sessions.getOrCreateSession('imported-session', { codexSessionId: 'codex-thread-1' }, {}, 'default')
        app.route('/api', createCodexDesktopRoutes({
            store,
            getSyncEngine: () => null
        }))

        try {
            const duplicateResponse = await app.request('/api/codex/duplicate-sessions', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ sessionIds: ['codex-thread-1'] })
            })

            expect(duplicateResponse.status).toBe(200)
            const duplicateBody = await duplicateResponse.json() as { success: true; duplicates: unknown[] }
            expect(duplicateBody.success).toBe(true)
            expect(duplicateBody.duplicates).toEqual([])

            const mergeResponse = await app.request('/api/codex/merge-duplicate-sessions', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ sessionIds: ['codex-thread-1'] })
            })

            expect(mergeResponse.status).toBe(200)
            const mergeBody = await mergeResponse.json() as { success: true; merged: unknown[]; mergedCount: number }
            expect(mergeBody.success).toBe(true)
            expect(mergeBody.merged).toEqual([])
            expect(mergeBody.mergedCount).toBe(0)
            expect(store.sessions.getSessionsByNamespace('default').map((session) => session.id).sort()).toEqual([archived.id, imported.id].sort())
        } finally {
            store.close()
        }
    })

    it('does not treat engine-only sessions as mergeable Codex duplicates', async () => {
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        const store = new Store(':memory:')
        const storedSession = store.sessions.getOrCreateSession('stored-session', { codexSessionId: 'codex-thread-1' }, {}, 'default')
        const engineOnlySession = {
            id: 'engine-only-session',
            active: false,
            updatedAt: storedSession.updatedAt + 1,
            metadata: { codexSessionId: 'codex-thread-1' }
        }
        const engine = {
            getSessionsByNamespace: () => [engineOnlySession]
        } as unknown as SyncEngine
        app.route('/api', createCodexDesktopRoutes({
            store,
            getSyncEngine: () => engine
        }))

        try {
            const duplicateResponse = await app.request('/api/codex/duplicate-sessions', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ sessionIds: ['codex-thread-1'] })
            })

            expect(duplicateResponse.status).toBe(200)
            const duplicateBody = await duplicateResponse.json() as { success: true; duplicates: unknown[] }
            expect(duplicateBody.success).toBe(true)
            expect(duplicateBody.duplicates).toEqual([])

            const mergeResponse = await app.request('/api/codex/merge-duplicate-sessions', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ sessionIds: ['codex-thread-1'] })
            })

            expect(mergeResponse.status).toBe(200)
            const mergeBody = await mergeResponse.json() as { success: true; merged: unknown[]; mergedCount: number }
            expect(mergeBody.success).toBe(true)
            expect(mergeBody.merged).toEqual([])
            expect(mergeBody.mergedCount).toBe(0)
            expect(store.sessions.getSessionsByNamespace('default').map((session) => session.id)).toEqual([storedSession.id])
        } finally {
            store.close()
        }
    })

    it('detects duplicate sessions from both SyncEngine cache and persistent store', async () => {
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        const store = new Store(':memory:')
        const storedSession = store.sessions.getOrCreateSession('stored-session', { codexSessionId: 'codex-thread-1' }, {}, 'default')
        const engineSession = store.sessions.getOrCreateSession('engine-session', { codexSessionId: 'codex-thread-1' }, {}, 'default')
        const engine = {
            getSessionsByNamespace: () => [engineSession]
        } as unknown as SyncEngine
        app.route('/api', createCodexDesktopRoutes({
            store,
            getSyncEngine: () => engine
        }))

        try {
            const response = await app.request('/api/codex/duplicate-sessions', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ sessionIds: ['codex-thread-1'] })
            })

            expect(response.status).toBe(200)
            const body = await response.json() as { success: true; duplicates: Array<{ codexSessionId: string; hapiSessionIds: string[] }> }
            expect(body.success).toBe(true)
            expect(body.duplicates).toHaveLength(1)
            expect(body.duplicates[0]?.hapiSessionIds.sort()).toEqual([storedSession.id, engineSession.id].sort())
        } finally {
            store.close()
        }
    })

    it('does not duplicate a prompt that the live projection and the importer both hold', async () => {
        // The live Codex projection and the Desktop importer mirror the same
        // prompt under two different local ids. Keying on the native
        // transcript id treated those as distinct occurrences and appended the
        // imported copy a second time — and that copy's later timestamp let
        // reconciliation read an initiating prompt as an answer and clear an
        // unanswered blocker. One event, one row: occurrences are aligned by
        // position among rows that share a key, so a mirror is not surplus.
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        const store = new Store(':memory:')
        const canonical = store.sessions.getOrCreateSession(
            'canon-mirror', { codexSessionId: 'codex-thread-12' }, {}, 'default'
        )
        const duplicate = store.sessions.getOrCreateSession(
            'dup-mirror', { codexSessionId: 'codex-thread-12' }, {}, 'default'
        )
        const base = Date.now() - 600_000

        // Canonical holds filler plus the live projection's copy of the prompt.
        for (let i = 0; i < 4; i++) {
            store.messages.addImportedMessage(canonical.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'assistant', message: { content: [{ type: 'text', text: `filler ${i}` }] } }
                }
            }, `mirror-filler-${i}`, base)
        }
        store.messages.addMessage(canonical.id, {
            role: 'user', content: { type: 'text', text: 'Continue' }, meta: { sentFrom: 'webapp' }
        }, 'live-projection-id', null, base + 1_000, base + 1_000)
        store.messages.markMessagesInvoked(canonical.id, ['live-projection-id'], base + 2_000)

        // The duplicate holds the SAME event under the importer's id, with the
        // same delivery time — one prompt, mirrored.
        store.messages.addMessage(duplicate.id, {
            role: 'user', content: { type: 'text', text: 'Continue' }, meta: { sentFrom: 'webapp' }
        }, 'importer-id', null, base + 1_000, base + 1_000)
        store.messages.markMessagesInvoked(duplicate.id, ['importer-id'], base + 2_000)

        const engine = {
            getSessionsByNamespace: () => [],
            transferBlockedAck: () => {},
            assertSessionDeletable: () => {},
            transferAttachedJobs: () => {},
            deleteSession: async (sessionId: string) => {
                store.sessions.deleteSession(sessionId, 'default')
            },
            handleRealtimeEvent: () => {},
            reconcileNotifySignalAfterImport: () => {},
            snapshotNotifyStateAcrossDuplicateSessions: () => ({ sessions: [], capturedAt: 0 }),
            computeNotifyStateAcrossDuplicateSessions: () => ({ signal: null, boundaryAt: null, authorCutoff: null }),
            applyReconciledNotifyState: () => {},
            recordSessionActivity: () => {}
        } as unknown as SyncEngine
        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))

        try {
            const response = await app.request('/api/codex/merge-duplicate-sessions', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ sessionIds: ['codex-thread-12'] })
            })
            expect(response.status).toBe(200)
            const body = await response.json() as { merged: Array<{ canonicalSessionId?: string }> }
            const survivorId = body.merged[0]?.canonicalSessionId
            expect(survivorId).toBe(canonical.id)

            const prompts = store.messages.getAllMessages(survivorId!)
                .filter((row) => JSON.stringify(row.content).includes('Continue'))
            expect(prompts).toHaveLength(1)
        } finally {
            store.close()
        }
    })


    it('does not transfer a dismissal from a non-winning duplicate just because its footer text matches the survivor\'s (#1717 cold-review round 31)', async () => {
        // Was "remaps a dismissed source footer's key to the surviving
        // occurrence's own timestamp" (cold-review round 25) — that test's
        // own premise (a different `createdAt` in two projections is still
        // "the SAME event") is exactly the cross-session content-match
        // assumption round 31 retired. Two sessions reporting identical
        // footer text at different timestamps are not provably the same
        // real occurrence without a stable cross-copy identity, which
        // #1717 (hapi#2577) found does not exist for this pairing. The
        // canonical row's OWN footer — nobody ever dismissed THAT specific
        // occurrence — now correctly stays blocked rather than silently
        // inheriting a sibling's unrelated-by-proof dismissal.
        const { SyncEngine } = await import('../../sync/syncEngine')
        const { RpcRegistry } = await import('../../socket/rpcRegistry')
        const { notifyBlockerKey } = await import('@hapi/protocol')
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        const canonical = store.sessions.getOrCreateSession(
            'canon-footer-remap', { codexSessionId: 'codex-thread-25b', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const duplicate = store.sessions.getOrCreateSession(
            'dup-footer-remap', { codexSessionId: 'codex-thread-25b', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const base = Date.now() - 600_000
        const footerText = 'Stuck.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'needs creds' })

        // Survivor: padding so it wins canonical selection, then its OWN
        // projection of the footer — a different `createdAt` than the
        // duplicate's copy of the same event.
        for (let i = 0; i < 6; i++) {
            store.messages.addImportedMessage(canonical.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'assistant', message: { content: [{ type: 'text', text: `pad ${i}` }] } }
                }
            }, `remap-pad-${i}`, base)
        }
        store.messages.addImportedMessage(canonical.id, {
            role: 'agent',
            content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: footerText }] } } }
        }, 'remap-canonical-footer', base + 5_000)

        // Duplicate: its OWN projection of the SAME footer, a different
        // `createdAt` — and the operator already dismissed THIS occurrence.
        store.messages.addImportedMessage(duplicate.id, {
            role: 'agent',
            content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: footerText }] } } }
        }, 'remap-duplicate-footer', base + 1_000)
        store.sessions.setSessionBlockedAck(duplicate.id, {
            at: base + 1_000,
            reason: 'handled',
            keys: [notifyBlockerKey(base + 1_000)]
        }, 'default')

        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))
        try {
            const response = await app.request('/api/codex/merge-duplicate-sessions', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ sessionIds: ['codex-thread-25b'] })
            })
            expect(response.status).toBe(200)

            const footers = store.messages.getAllMessages(canonical.id)
                .filter((row) => JSON.stringify(row.content).includes('AGENT_NOTIFY_SUMMARY'))
            // One footer — the duplicate's copy was deduplicated, not
            // appended — and it kept the SURVIVOR's own createdAt. The
            // transcript dedup rule is unrelated to the ack-transfer
            // change and still holds.
            expect(footers).toHaveLength(1)
            expect(footers[0]!.createdAt).toBe(base + 5_000)

            const merged = store.sessions.getSessionByNamespace(canonical.id, 'default')
            // Neither key transfers: canonical's own occurrence was never
            // dismissed, and the duplicate's dismissal (for a
            // content-matched, not identity-certain, occurrence) correctly
            // declines to carry across.
            expect(merged?.blockedAckKeys ?? []).not.toContain(notifyBlockerKey(base + 5_000))
            expect(merged?.blockedAckKeys ?? []).not.toContain(notifyBlockerKey(base + 1_000))
            expect(merged?.lastNotifyStatus).toBe('blocked')
        } finally {
            engine.stop()
            store.close()
        }
    })

    it('carries a dismissed duplicate\'s ack forward when ITS OWN footer is the one the merge keeps as canonical\'s representative (#1717 cold-review round 29)', async () => {
        // The canonical row has no footer of its own; the only blocker in
        // the whole duplicate group comes from a dismissed duplicate, which
        // becomes the winning representative. The transfer loop's own key
        // equals the winning key in exactly this case (the winner IS the
        // key's source) — skipping the transfer there specifically skipped
        // it exactly when it mattered most: nothing else carries the ack
        // forward once the merge deletes the duplicate's row, so the
        // already-dismissed blocker would reappear live on canonical.
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        const canonical = store.sessions.getOrCreateSession(
            'canon-ack-carries', { codexSessionId: 'codex-thread-ack-carries', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const duplicate = store.sessions.getOrCreateSession(
            'dup-ack-carries', { codexSessionId: 'codex-thread-ack-carries', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const base = Date.now() - 600_000
        const footerText = 'Stuck.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'needs creds' })

        // Canonical: padding only, no signal of its own.
        for (let i = 0; i < 6; i++) {
            store.messages.addImportedMessage(canonical.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'assistant', message: { content: [{ type: 'text', text: `pad ${i}` }] } }
                }
            }, `ack-carries-pad-${i}`, base)
        }

        // Duplicate: the only footer in the group, already dismissed.
        store.messages.addImportedMessage(duplicate.id, {
            role: 'agent',
            content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: footerText }] } } }
        }, 'ack-carries-footer', base + 1_000)
        const { notifyBlockerKey: notifyBlockerKeyFn } = await import('@hapi/protocol')
        store.sessions.setSessionBlockedAck(duplicate.id, {
            at: base + 1_000,
            reason: 'already handled',
            keys: [notifyBlockerKeyFn(base + 1_000)]
        }, 'default')

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))

        try {
            const response = await app.request('/api/codex/merge-duplicate-sessions', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ sessionIds: ['codex-thread-ack-carries'] })
            })
            expect(response.status).toBe(200)

            const merged = store.sessions.getSessionByNamespace(canonical.id, 'default')
            expect(merged?.lastNotifyStatus).toBe('blocked')
            // The dismissal must have carried forward onto canonical's own
            // key for the signal it just inherited.
            expect(merged?.blockedAckKeys ?? []).toContain(notifyBlockerKeyFn(base + 1_000))
        } finally {
            engine.stop()
            store.close()
        }
    })

    it('does not transfer a dismissal of an OLD blocker onto a distinct, still-open one with the same status and note (#1717)', async () => {
        // A source session can hold two DISTINCT real episodes that happen
        // to repeat the same status+note (e.g. "needs creds" recurring) —
        // the operator dismissed the earlier one, and a later, genuinely
        // unanswered occurrence is the session's own CURRENT signal.
        // Matching a dismissal by "any occurrence anywhere in this
        // session's history with matching content" instead of "the one
        // occurrence this session's own timeline currently considers
        // live" transferred the OLD dismissal onto the NEW occurrence and
        // hid a real blocker that was never dismissed.
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        const canonical = store.sessions.getOrCreateSession(
            'canon-recurring', { codexSessionId: 'codex-thread-recurring', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const duplicate = store.sessions.getOrCreateSession(
            'dup-recurring', { codexSessionId: 'codex-thread-recurring', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const base = Date.now() - 600_000
        const footerText = 'Stuck.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'needs creds' })

        // Canonical: padding only, no signal of its own — the winning
        // representative must come from the duplicate.
        for (let i = 0; i < 6; i++) {
            store.messages.addImportedMessage(canonical.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'assistant', message: { content: [{ type: 'text', text: `pad ${i}` }] } }
                }
            }, `recurring-pad-${i}`, base)
        }

        // Duplicate: the SAME status+note blocked TWICE, at different
        // turns — the first one dismissed, the second one not.
        store.messages.addImportedMessage(duplicate.id, {
            role: 'agent',
            content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: footerText }] } } }
        }, 'recurring-old-footer', base + 1_000)
        const { notifyBlockerKey: notifyBlockerKeyFn } = await import('@hapi/protocol')
        store.sessions.setSessionBlockedAck(duplicate.id, {
            at: base + 1_000,
            reason: 'handled the first time',
            keys: [notifyBlockerKeyFn(base + 1_000)]
        }, 'default')
        store.messages.addImportedMessage(duplicate.id, {
            role: 'agent',
            content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: footerText }] } } }
        }, 'recurring-new-footer', base + 9_000)

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))

        try {
            const response = await app.request('/api/codex/merge-duplicate-sessions', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ sessionIds: ['codex-thread-recurring'] })
            })
            expect(response.status).toBe(200)

            const merged = store.sessions.getSessionByNamespace(canonical.id, 'default')
            // The winning representative is the NEW (undismissed)
            // occurrence — nothing dismisses it.
            expect(merged?.lastNotifyAt).toBe(base + 9_000)
            expect(merged?.blockedAckKeys ?? []).not.toContain(notifyBlockerKeyFn(base + 9_000))
        } finally {
            engine.stop()
            store.close()
        }
    })

    it('does not let a session\'s own earlier, already-replied-to footer resolve its own later, genuinely unanswered occurrence with identical text (#1717)', async () => {
        // Originally fixed by excluding the candidate's own session from a
        // cross-session "is this content already answered elsewhere" scan
        // (round 29) — that scan no longer exists at all (round 31: no
        // cross-session content match of ANY kind is sound without a
        // stable cross-copy identity, which #1717/hapi#2577 found doesn't
        // exist). This test still holds trivially: a session's own
        // single-session derivation already excludes a superseded episode
        // by message IDENTITY when picking its current signal, and that
        // derivation is untouched by round 31 — there is no longer a
        // SEPARATE cross-session check left to re-litigate it by content.
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        const canonical = store.sessions.getOrCreateSession(
            'canon-self-answered', { codexSessionId: 'codex-thread-self-answered', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const duplicate = store.sessions.getOrCreateSession(
            'dup-self-answered', { codexSessionId: 'codex-thread-self-answered', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const base = Date.now() - 600_000
        const footerText = 'Stuck.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'needs creds' })

        // Canonical: padding only, no signal or reply of its own — the
        // winning representative must come from the duplicate.
        for (let i = 0; i < 6; i++) {
            store.messages.addImportedMessage(canonical.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'assistant', message: { content: [{ type: 'text', text: `pad ${i}` }] } }
                }
            }, `self-answered-pad-${i}`, base)
        }

        // Duplicate: the SAME status+note blocked, replied to, then blocked
        // again with IDENTICAL text — nothing ever answers the second one.
        store.messages.addImportedMessage(duplicate.id, {
            role: 'agent',
            content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: footerText }] } } }
        }, 'self-answered-old-footer', base + 1_000)
        store.messages.addImportedMessage(duplicate.id, {
            role: 'user', content: { type: 'text', text: 'try the staging key' }, meta: { sentFrom: 'webapp' }
        }, 'self-answered-reply', base + 2_000)
        store.messages.addImportedMessage(duplicate.id, {
            role: 'agent',
            content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: footerText }] } } }
        }, 'self-answered-new-footer', base + 9_000)

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))

        try {
            const response = await app.request('/api/codex/merge-duplicate-sessions', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ sessionIds: ['codex-thread-self-answered'] })
            })
            expect(response.status).toBe(200)

            const merged = store.sessions.getSessionByNamespace(canonical.id, 'default')
            // The second, genuinely unanswered occurrence must still be the
            // representative signal — not cleared by its own answered twin.
            expect(merged?.lastNotifyStatus).toBe('blocked')
            expect(merged?.lastNotifyAt).toBe(base + 9_000)
        } finally {
            engine.stop()
            store.close()
        }
    })

    it('does not let a SIBLING duplicate\'s own already-replied-to footer resolve a candidate\'s distinct, unanswered occurrence of the same text (#1717 cold-review round 31)', async () => {
        // The self-exclusion fix (round 29) stopped a session's own
        // history from resolving itself. It did nothing for the SAME
        // conflation happening ACROSS two duplicate sessions instead of
        // within one — a sibling's own reply answering ITS copy of a
        // footer said nothing about whether a candidate's distinct, later
        // occurrence of the identical text was ever answered, but content
        // equality alone could not tell them apart. Fixed by declining
        // cross-session content matching entirely (round 31): a
        // candidate's own self-consistent derivation is now trusted
        // as-is, regardless of what any sibling's transcript shows.
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        const canonical = store.sessions.getOrCreateSession(
            'canon-sibling-answered', { codexSessionId: 'codex-thread-sibling-answered', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const siblingA = store.sessions.getOrCreateSession(
            'sibling-a-answered', { codexSessionId: 'codex-thread-sibling-answered', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const siblingB = store.sessions.getOrCreateSession(
            'sibling-b-unanswered', { codexSessionId: 'codex-thread-sibling-answered', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const base = Date.now() - 600_000
        const footerText = 'Stuck.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'needs creds' })

        // Canonical: padding only, no signal or reply of its own — most
        // messages, wins canonical selection regardless of notify state.
        for (let i = 0; i < 10; i++) {
            store.messages.addImportedMessage(canonical.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'assistant', message: { content: [{ type: 'text', text: `pad ${i}` }] } }
                }
            }, `sibling-answered-pad-${i}`, base)
        }

        // Sibling A: its OWN copy of the footer, genuinely answered within
        // ITS OWN transcript.
        store.messages.addImportedMessage(siblingA.id, {
            role: 'agent',
            content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: footerText }] } } }
        }, 'sibling-answered-a-footer', base + 1_000)
        store.messages.addImportedMessage(siblingA.id, {
            role: 'user', content: { type: 'text', text: 'try the staging key' }, meta: { sentFrom: 'webapp' }
        }, 'sibling-answered-a-reply', base + 2_000)

        // Sibling B: a DISTINCT, later occurrence of the IDENTICAL text —
        // nothing in B's own transcript answers it, and A's reply cannot
        // be proven to either.
        store.messages.addImportedMessage(siblingB.id, {
            role: 'agent',
            content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: footerText }] } } }
        }, 'sibling-unanswered-b-footer', base + 9_000)

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))

        try {
            const response = await app.request('/api/codex/merge-duplicate-sessions', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ sessionIds: ['codex-thread-sibling-answered'] })
            })
            expect(response.status).toBe(200)

            const merged = store.sessions.getSessionByNamespace(canonical.id, 'default')
            // Sibling B's occurrence must still surface as the group's
            // blocker — not silently cleared by sibling A's unrelated,
            // self-answered copy of the same text.
            expect(merged?.lastNotifyStatus).toBe('blocked')
        } finally {
            engine.stop()
            store.close()
        }
    })

    it('keeps a GENUINELY LATER blocker from a shorter duplicate over an older one from a longer sibling (#1717 cold-review round 32)', async () => {
        // The representative used to be `survivors[0]` in the merge's own
        // canonical-selection order (most messages, newest updatedAt) — a
        // heuristic for "which session's OTHER metadata to keep," not
        // "which blocker is most current." A duplicate with fewer messages
        // can still be reporting the genuinely LATER real episode; picking
        // the first survivor in merge order silently preferred an older
        // blocker from a longer sibling over a newer one from a shorter
        // sibling. The representative is now whichever survivor's own
        // signal is newest by author time.
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        const canonical = store.sessions.getOrCreateSession(
            'canon-latest-wins', { codexSessionId: 'codex-thread-latest-wins', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const longerDup = store.sessions.getOrCreateSession(
            'dup-latest-wins-longer', { codexSessionId: 'codex-thread-latest-wins', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const shorterDup = store.sessions.getOrCreateSession(
            'dup-latest-wins-shorter', { codexSessionId: 'codex-thread-latest-wins', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const base = Date.now() - 600_000

        // canonical: most messages of all, no signal of its own.
        for (let i = 0; i < 20; i++) {
            store.messages.addImportedMessage(canonical.id, {
                role: 'agent',
                content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: `pad ${i}` }] } } }
            }, `latest-wins-canon-pad-${i}`, base)
        }

        // longerDup: more messages than shorterDup, carries an OLDER, still
        // genuinely unanswered blocker (nothing in ITS OWN history answers it).
        const olderFooterText = 'Stuck.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'needs an OLDER key' })
        for (let i = 0; i < 5; i++) {
            store.messages.addImportedMessage(longerDup.id, {
                role: 'agent',
                content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: `longer-pad ${i}` }] } } }
            }, `latest-wins-longer-pad-${i}`, base + 5_000)
        }
        store.messages.addImportedMessage(longerDup.id, {
            role: 'agent',
            content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: olderFooterText }] } } }
        }, 'latest-wins-older-footer', base + 10_000)

        // shorterDup: a single message, a GENUINELY LATER, distinct
        // unresolved blocker.
        const laterFooterText = 'Stuck.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'needs a LATER, different key' })
        store.messages.addImportedMessage(shorterDup.id, {
            role: 'agent',
            content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: laterFooterText }] } } }
        }, 'latest-wins-later-footer', base + 50_000)

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))

        try {
            const response = await app.request('/api/codex/merge-duplicate-sessions', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ sessionIds: ['codex-thread-latest-wins'] })
            })
            expect(response.status).toBe(200)

            const merged = store.sessions.getSessionByNamespace(canonical.id, 'default')
            expect(merged?.lastNotifyStatus).toBe('blocked')
            // The LATER footer, not the older one from the longer sibling.
            expect(merged?.lastNotifyAt).toBe(base + 50_000)
        } finally {
            engine.stop()
            store.close()
        }
    })

    it('does not let a stale import\'s done report outrank a live session\'s blocker just because its synthetic createdAt is later (#1717 cold-review round 33)', async () => {
        // Author-time-when-content-differs (round 32, above) is only safe
        // between two signals of the SAME polarity. A non-blocking report
        // from a Codex Desktop import carries no real per-row timestamp —
        // its last row is stamped with the IMPORT's own wall-clock moment,
        // which can land numerically AFTER a live session's genuinely
        // earlier blocked report while describing an OLDER real episode.
        // Picking by raw author time across that polarity boundary
        // resolved a blocker nothing in the live transcript ever answered.
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        const canonical = store.sessions.getOrCreateSession(
            'canon-stale-import-done', { codexSessionId: 'codex-thread-stale-import-done', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const liveDup = store.sessions.getOrCreateSession(
            'dup-live-blocked', { codexSessionId: 'codex-thread-stale-import-done', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const staleImportDup = store.sessions.getOrCreateSession(
            'dup-stale-import-done', { codexSessionId: 'codex-thread-stale-import-done', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const base = Date.now() - 600_000

        for (let i = 0; i < 20; i++) {
            store.messages.addImportedMessage(canonical.id, {
                role: 'agent',
                content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: `pad ${i}` }] } } }
            }, `stale-import-done-canon-pad-${i}`, base)
        }

        // The LIVE session: genuine, recent blocked footer.
        const blockedFooter = 'Stuck.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'needs a key' })
        store.messages.addMessage(liveDup.id, {
            role: 'agent',
            content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: blockedFooter }] } } }
        }, undefined, null, base + 5_000, base + 5_000)

        // The STALE IMPORT duplicate: its last row has no real per-row
        // timestamp, so the import path stamps it with the import's own
        // moment — later in raw numeric terms than the live blocked
        // report, even though the episode it describes is actually older.
        const doneFooter = 'Done.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'done', summary: 'all set' })
        store.messages.addImportedMessage(staleImportDup.id, {
            role: 'agent',
            content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: doneFooter }] } } }
        }, 'stale-import-done-footer', base + 100_000)

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))

        try {
            const response = await app.request('/api/codex/merge-duplicate-sessions', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ sessionIds: ['codex-thread-stale-import-done'] })
            })
            expect(response.status).toBe(200)

            const merged = store.sessions.getSessionByNamespace(canonical.id, 'default')
            expect(merged?.lastNotifyStatus).toBe('blocked')
        } finally {
            engine.stop()
            store.close()
        }
    })

    it('does not let a stale import\'s done report outrank a live session reporting a non-literal blocking status (#1717 cold-review round 34)', async () => {
        // Round 33 only excluded non-blocking reports from the pool when the
        // literal string was "blocked". The list treats several OTHER
        // statuses (stalled, needs_decision, ...) as blockers too via
        // `isBlockedNotifyStatus` — a live session reporting one of those
        // lost to a stale import's `done` for the exact same reason round 33
        // fixed for the literal status.
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        const canonical = store.sessions.getOrCreateSession(
            'canon-stalled-vs-done', { codexSessionId: 'codex-thread-stalled-vs-done', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const liveDup = store.sessions.getOrCreateSession(
            'dup-live-stalled', { codexSessionId: 'codex-thread-stalled-vs-done', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const staleImportDup = store.sessions.getOrCreateSession(
            'dup-stale-done', { codexSessionId: 'codex-thread-stalled-vs-done', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const base = Date.now() - 600_000

        for (let i = 0; i < 20; i++) {
            store.messages.addImportedMessage(canonical.id, {
                role: 'agent',
                content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: `pad ${i}` }] } } }
            }, `stalled-vs-done-canon-pad-${i}`, base)
        }

        const stalledFooter = 'Stuck.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'stalled', summary: 'needs a key' })
        store.messages.addMessage(liveDup.id, {
            role: 'agent',
            content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: stalledFooter }] } } }
        }, undefined, null, base + 5_000, base + 5_000)

        const doneFooter = 'Done.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'done', summary: 'all set' })
        store.messages.addImportedMessage(staleImportDup.id, {
            role: 'agent',
            content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: doneFooter }] } } }
        }, 'stalled-vs-done-footer', base + 100_000)

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))

        try {
            const response = await app.request('/api/codex/merge-duplicate-sessions', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ sessionIds: ['codex-thread-stalled-vs-done'] })
            })
            expect(response.status).toBe(200)

            const merged = store.sessions.getSessionByNamespace(canonical.id, 'default')
            expect(merged?.lastNotifyStatus).toBe('stalled')
        } finally {
            engine.stop()
            store.close()
        }
    })

    it('does not let a newer, already-dismissed blocked report outrank an older, distinct unresolved blocker (#1717 cold-review round 34)', async () => {
        // A survivor's own dismissal state matters too, not just its
        // status: a session whose operator already acknowledged its
        // blocker is not an unresolved candidate anymore, even though its
        // signal is still literally "blocked" and numerically newer than a
        // sibling's genuinely unresolved, distinct blocker.
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        const canonical = store.sessions.getOrCreateSession(
            'canon-dismissed-vs-unresolved', { codexSessionId: 'codex-thread-dismissed-vs-unresolved', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const dismissedDup = store.sessions.getOrCreateSession(
            'dup-dismissed', { codexSessionId: 'codex-thread-dismissed-vs-unresolved', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const unresolvedDup = store.sessions.getOrCreateSession(
            'dup-unresolved', { codexSessionId: 'codex-thread-dismissed-vs-unresolved', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const base = Date.now() - 600_000

        for (let i = 0; i < 20; i++) {
            store.messages.addImportedMessage(canonical.id, {
                role: 'agent',
                content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: `pad ${i}` }] } } }
            }, `dismissed-vs-unresolved-canon-pad-${i}`, base)
        }

        // Newer blocked footer, but already dismissed by the operator.
        const dismissedFooter = 'Stuck.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'already handled' })
        store.messages.addImportedMessage(dismissedDup.id, {
            role: 'agent',
            content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: dismissedFooter }] } } }
        }, 'dismissed-footer', base + 50_000)
        store.sessions.setSessionBlockedAck(dismissedDup.id, {
            at: base + 60_000, reason: 'handled', keys: [notifyBlockerKey(base + 50_000)]
        }, 'default')

        // Older blocked footer, genuinely unresolved, distinct content.
        const unresolvedFooter = 'Stuck.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'still needs a key' })
        store.messages.addImportedMessage(unresolvedDup.id, {
            role: 'agent',
            content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: unresolvedFooter }] } } }
        }, 'unresolved-footer', base + 10_000)

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))

        try {
            const response = await app.request('/api/codex/merge-duplicate-sessions', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ sessionIds: ['codex-thread-dismissed-vs-unresolved'] })
            })
            expect(response.status).toBe(200)

            const merged = store.sessions.getSessionByNamespace(canonical.id, 'default')
            expect(merged?.lastNotifyStatus).toBe('blocked')
            expect(merged?.lastNotifyAt).toBe(base + 10_000)
        } finally {
            engine.stop()
            store.close()
        }
    })

    it('strips a stale canonical ack key that would coincidentally collide with a distinct merged footer at the same timestamp (#1717 cold-review round 36)', async () => {
        // notifyBlockerKey(at) is a pure function of the timestamp alone, with
        // no status/note component. If canonical dismissed its OWN (different)
        // footer at time T, and the merge later picks a DIFFERENT, genuinely
        // unresolved footer from a duplicate that also happens to land at time
        // T, canonical's stale key coincidentally matches the winner's key and
        // silently suppresses it — isAcknowledgedBlocker only ever sees keys,
        // never content.
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        const canonical = store.sessions.getOrCreateSession(
            'canon-coincidence', { codexSessionId: 'codex-thread-coincidence', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const duplicate = store.sessions.getOrCreateSession(
            'dup-coincidence', { codexSessionId: 'codex-thread-coincidence', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const base = Date.now() - 600_000

        for (let i = 0; i < 20; i++) {
            store.messages.addImportedMessage(canonical.id, {
                role: 'agent',
                content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: `pad ${i}` }] } } }
            }, `coincidence-canon-pad-${i}`, base - 10_000)
        }

        // Canonical's own, already-dismissed footer — lands at `base`.
        const dismissedFooter = 'Stuck.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'old issue, already handled' })
        store.messages.addImportedMessage(canonical.id, {
            role: 'agent',
            content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: dismissedFooter }] } } }
        }, 'coincidence-canon-footer', base)
        store.sessions.setSessionBlockedAck(canonical.id, {
            at: base + 1_000, reason: 'handled', keys: [notifyBlockerKey(base)]
        }, 'default')

        // Duplicate's distinct, genuinely unresolved footer — same timestamp.
        const distinctFooter = 'Stuck.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'completely different problem' })
        store.messages.addImportedMessage(duplicate.id, {
            role: 'agent',
            content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: distinctFooter }] } } }
        }, 'coincidence-dup-footer', base)

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))

        try {
            const response = await app.request('/api/codex/merge-duplicate-sessions', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ sessionIds: ['codex-thread-coincidence'] })
            })
            expect(response.status).toBe(200)

            const merged = store.sessions.getSessionByNamespace(canonical.id, 'default')
            expect(merged?.lastNotifyStatus).toBe('blocked')
            expect(merged?.blockedAckKeys ?? []).not.toContain(notifyBlockerKey(base))
            // The stripped key was canonical's ONLY key. An empty key set
            // serialises identically to "never dismissed," but a surviving
            // `blockedAckAt` would still re-cover this same winner through
            // isAcknowledgedBlocker's own watermark fallback (#1717
            // cold-review round 36) — so the ack must be gone entirely,
            // not just emptied of keys.
            expect(merged?.blockedAckAt).toBeNull()
        } finally {
            engine.stop()
            store.close()
        }
    })

    it('keeps a surviving, non-colliding ack key and timestamp when canonical has more than one dismissal (#1717 cold-review round 36)', async () => {
        // Positive control for the previous test: stripping the ONE stale
        // key that collides must not clear an ack that still has other,
        // genuinely unrelated live keys.
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        const canonical = store.sessions.getOrCreateSession(
            'canon-multi-key', { codexSessionId: 'codex-thread-multi-key', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const duplicate = store.sessions.getOrCreateSession(
            'dup-multi-key', { codexSessionId: 'codex-thread-multi-key', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const base = Date.now() - 600_000
        const earlierAt = base - 100_000

        for (let i = 0; i < 20; i++) {
            store.messages.addImportedMessage(canonical.id, {
                role: 'agent',
                content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: `pad ${i}` }] } } }
            }, `multi-key-canon-pad-${i}`, earlierAt - 10_000)
        }

        // An EARLIER, unrelated dismissal that must survive untouched.
        const earlierFooter = 'Stuck.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'unrelated, already handled' })
        store.messages.addImportedMessage(canonical.id, {
            role: 'agent',
            content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: earlierFooter }] } } }
        }, 'multi-key-canon-earlier-footer', earlierAt)

        // Canonical's own, already-dismissed footer at `base` — this key
        // collides with the duplicate's distinct footer below.
        const dismissedFooter = 'Stuck.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'old issue, already handled' })
        store.messages.addImportedMessage(canonical.id, {
            role: 'agent',
            content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: dismissedFooter }] } } }
        }, 'multi-key-canon-footer', base)
        store.sessions.setSessionBlockedAck(canonical.id, {
            at: base + 1_000,
            reason: 'handled',
            keys: [notifyBlockerKey(earlierAt), notifyBlockerKey(base)]
        }, 'default')

        // Duplicate's distinct, genuinely unresolved footer — same timestamp as `base`.
        const distinctFooter = 'Stuck.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'completely different problem' })
        store.messages.addImportedMessage(duplicate.id, {
            role: 'agent',
            content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: distinctFooter }] } } }
        }, 'multi-key-dup-footer', base)

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))

        try {
            const response = await app.request('/api/codex/merge-duplicate-sessions', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ sessionIds: ['codex-thread-multi-key'] })
            })
            expect(response.status).toBe(200)

            const merged = store.sessions.getSessionByNamespace(canonical.id, 'default')
            expect(merged?.lastNotifyStatus).toBe('blocked')
            expect(merged?.blockedAckKeys ?? []).not.toContain(notifyBlockerKey(base))
            expect(merged?.blockedAckKeys ?? []).toContain(notifyBlockerKey(earlierAt))
            expect(merged?.blockedAckAt).toBe(base + 1_000)
        } finally {
            engine.stop()
            store.close()
        }
    })

    it('strips a colliding canonical dismissal even when canonical has since been answered and derives no current signal (#1717 cold-review round 36)', async () => {
        // The first pass at the round-36 fix only stripped a colliding key
        // when canonical's CURRENT signal had different content from the
        // winner's — using that comparison to prove the key was for a
        // DIFFERENT footer. But a reply answering canonical's own footer
        // after the dismissal leaves canonical's derived signal null,
        // with nothing to compare against — so the stale key survived
        // unexamined and still hid the duplicate's distinct, genuinely
        // unresolved footer at the same coincidental timestamp.
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        const canonical = store.sessions.getOrCreateSession(
            'canon-answered-collision', { codexSessionId: 'codex-thread-answered-collision', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const duplicate = store.sessions.getOrCreateSession(
            'dup-answered-collision', { codexSessionId: 'codex-thread-answered-collision', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const base = Date.now() - 600_000

        for (let i = 0; i < 20; i++) {
            store.messages.addImportedMessage(canonical.id, {
                role: 'agent',
                content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: `pad ${i}` }] } } }
            }, `answered-collision-canon-pad-${i}`, base - 10_000)
        }

        // Canonical's own footer, dismissed...
        const dismissedFooter = 'Stuck.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'old issue, already handled' })
        store.messages.addImportedMessage(canonical.id, {
            role: 'agent',
            content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: dismissedFooter }] } } }
        }, 'answered-collision-canon-footer', base)
        store.sessions.setSessionBlockedAck(canonical.id, {
            at: base + 1_000, reason: 'handled', keys: [notifyBlockerKey(base)]
        }, 'default')
        // ...and THEN also genuinely answered, so canonical's own derived
        // signal is null by the time the merge runs.
        store.messages.addImportedMessage(canonical.id, {
            role: 'user', content: { type: 'text', text: 'here is the answer' }, meta: { sentFrom: 'webapp' }
        }, 'answered-collision-reply', base + 2_000)
        store.messages.markMessagesInvoked(canonical.id, ['answered-collision-reply'], base + 2_000)

        // Duplicate's distinct, genuinely unresolved footer — same timestamp as `base`.
        const distinctFooter = 'Stuck.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'completely different problem' })
        store.messages.addImportedMessage(duplicate.id, {
            role: 'agent',
            content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: distinctFooter }] } } }
        }, 'answered-collision-dup-footer', base)

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))

        try {
            const response = await app.request('/api/codex/merge-duplicate-sessions', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ sessionIds: ['codex-thread-answered-collision'] })
            })
            expect(response.status).toBe(200)

            const merged = store.sessions.getSessionByNamespace(canonical.id, 'default')
            expect(merged?.lastNotifyStatus).toBe('blocked')
            expect(merged?.blockedAckKeys ?? []).not.toContain(notifyBlockerKey(base))
        } finally {
            engine.stop()
            store.close()
        }
    })

    it('strips a canonical dismissal even when its content exactly matches the winner, when their native message ids differ (#1717 cold-review round 36)', async () => {
        // The second pass at this fix compared CONTENT (status, note, at)
        // to prove a colliding key belonged to a different footer — but
        // content equality is not identity. Two imported rows can carry
        // the exact same displayed status/note/timestamp while being
        // genuinely distinct occurrences, each with its own native
        // message id. Canonical dismissed its OWN still-current footer;
        // the duplicate's distinct occurrence (different id, identical
        // content) is the one that wins the unresolved pool, since
        // canonical's own ack already resolves it from canonical's own
        // perspective. The stale key must still be stripped even though
        // every displayed field matches.
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        const canonical = store.sessions.getOrCreateSession(
            'canon-identical-content', { codexSessionId: 'codex-thread-identical-content', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const duplicate = store.sessions.getOrCreateSession(
            'dup-identical-content', { codexSessionId: 'codex-thread-identical-content', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const base = Date.now() - 600_000

        for (let i = 0; i < 20; i++) {
            store.messages.addImportedMessage(canonical.id, {
                role: 'agent',
                content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: `pad ${i}` }] } } }
            }, `identical-content-canon-pad-${i}`, base - 10_000)
        }

        // Canonical's own footer, still its current signal, dismissed by
        // canonical's own ack.
        const sharedFooterText = 'Stuck.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'shared wording' })
        store.messages.addImportedMessage(canonical.id, {
            role: 'agent',
            content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: sharedFooterText }] } } }
        }, 'identical-content-canon-footer', base)
        store.sessions.setSessionBlockedAck(canonical.id, {
            at: base + 1_000, reason: 'handled', keys: [notifyBlockerKey(base)]
        }, 'default')

        // Duplicate's DISTINCT occurrence: identical status, note, and
        // timestamp, but a different native message id — the one thing
        // that actually tells the two apart.
        store.messages.addImportedMessage(duplicate.id, {
            role: 'agent',
            content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: sharedFooterText }] } } }
        }, 'identical-content-dup-footer', base)

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))

        try {
            const response = await app.request('/api/codex/merge-duplicate-sessions', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ sessionIds: ['codex-thread-identical-content'] })
            })
            expect(response.status).toBe(200)

            const merged = store.sessions.getSessionByNamespace(canonical.id, 'default')
            expect(merged?.lastNotifyStatus).toBe('blocked')
            expect(merged?.blockedAckKeys ?? []).not.toContain(notifyBlockerKey(base))
        } finally {
            engine.stop()
            store.close()
        }
    })

    it('preserves the winning dismissal when canonical answered its own footer at the same coincidental timestamp (#1717 cold-review round 36)', async () => {
        // Canonical answered its OWN dismissed footer (its derived signal
        // is now null), making the collision check strip its stale key.
        // The winner — a distinct footer from the duplicate, ALSO
        // dismissed by the duplicate's own ack, sharing the same
        // coincidental timestamp key — transfers that SAME key onto
        // canonical. Applying the strip (computed against canonical's
        // PRE-transfer keys) after the transfer had already written the
        // winner's key would wipe out a dismissal the operator actually
        // made. The merged session must keep the winning key, not lose
        // it to a strip meant for a stale, unrelated one.
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        const canonical = store.sessions.getOrCreateSession(
            'canon-winning-dismissal', { codexSessionId: 'codex-thread-winning-dismissal', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const duplicate = store.sessions.getOrCreateSession(
            'dup-winning-dismissal', { codexSessionId: 'codex-thread-winning-dismissal', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const base = Date.now() - 600_000

        for (let i = 0; i < 20; i++) {
            store.messages.addImportedMessage(canonical.id, {
                role: 'agent',
                content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: `pad ${i}` }] } } }
            }, `winning-dismissal-canon-pad-${i}`, base - 10_000)
        }

        // Canonical's own footer, dismissed, then ALSO genuinely answered —
        // its derived signal is null by the time the merge runs.
        const canonFooter = 'Stuck.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'old issue, already handled' })
        store.messages.addImportedMessage(canonical.id, {
            role: 'agent',
            content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: canonFooter }] } } }
        }, 'winning-dismissal-canon-footer', base)
        store.sessions.setSessionBlockedAck(canonical.id, {
            at: base + 1_000, reason: 'handled', keys: [notifyBlockerKey(base)]
        }, 'default')
        store.messages.addImportedMessage(canonical.id, {
            role: 'user', content: { type: 'text', text: 'here is the answer' }, meta: { sentFrom: 'webapp' }
        }, 'winning-dismissal-reply', base + 2_000)
        store.messages.markMessagesInvoked(canonical.id, ['winning-dismissal-reply'], base + 2_000)

        // Duplicate's distinct footer, at the SAME timestamp, dismissed
        // by the DUPLICATE's own ack — this is the key that must survive.
        const dupFooter = 'Stuck.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'completely different problem' })
        store.messages.addImportedMessage(duplicate.id, {
            role: 'agent',
            content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: dupFooter }] } } }
        }, 'winning-dismissal-dup-footer', base)
        store.sessions.setSessionBlockedAck(duplicate.id, {
            at: base + 500, reason: 'handled elsewhere', keys: [notifyBlockerKey(base)]
        }, 'default')

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))

        try {
            const response = await app.request('/api/codex/merge-duplicate-sessions', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ sessionIds: ['codex-thread-winning-dismissal'] })
            })
            expect(response.status).toBe(200)

            const merged = store.sessions.getSessionByNamespace(canonical.id, 'default')
            expect(merged?.blockedAckKeys ?? []).toContain(notifyBlockerKey(base))
        } finally {
            engine.stop()
            store.close()
        }
    })

    it('does not strip a colliding canonical dismissal when the merge itself is refused (#1717 cold-review round 36)', async () => {
        // The strip computed above used to write immediately, before the
        // merge loop even reaches source deletion. If deletion is then
        // refused — an unconfirmed Codex resume, here — the request
        // fails, but the write had already committed: canonical's own
        // footer could reappear on a cache refresh with no replacement
        // ever actually applied, since the merge that was supposed to
        // bring the replacement in never completed. The strip must only
        // commit once the merge actually succeeds.
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        const canonical = store.sessions.getOrCreateSession(
            'canon-refused-merge', { codexSessionId: 'codex-thread-refused-merge', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const duplicate = store.sessions.getOrCreateSession(
            'dup-refused-merge',
            {
                codexSessionId: 'codex-thread-refused-merge', path: '/tmp', host: 'h',
                // Makes `engine.deleteSession` refuse this session once the
                // merge loop reaches it, mirroring the finding's own
                // trigger ("an inactive Codex resume is still unconfirmed").
                codexResumePending: { machineId: 'm', nativeSessionId: 'n' }
            },
            {},
            'default'
        )
        const base = Date.now() - 600_000

        for (let i = 0; i < 20; i++) {
            store.messages.addImportedMessage(canonical.id, {
                role: 'agent',
                content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: `pad ${i}` }] } } }
            }, `refused-merge-canon-pad-${i}`, base - 10_000)
        }

        const sharedFooterText = 'Stuck.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'shared wording' })
        store.messages.addImportedMessage(canonical.id, {
            role: 'agent',
            content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: sharedFooterText }] } } }
        }, 'refused-merge-canon-footer', base)
        store.sessions.setSessionBlockedAck(canonical.id, {
            at: base + 1_000, reason: 'handled', keys: [notifyBlockerKey(base)]
        }, 'default')

        store.messages.addImportedMessage(duplicate.id, {
            role: 'agent',
            content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: sharedFooterText }] } } }
        }, 'refused-merge-dup-footer', base)

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))

        try {
            const response = await app.request('/api/codex/merge-duplicate-sessions', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ sessionIds: ['codex-thread-refused-merge'] })
            })
            const body = await response.json() as { success: boolean }
            expect(body.success).toBe(false)

            const merged = store.sessions.getSessionByNamespace(canonical.id, 'default')
            expect(merged?.blockedAckKeys ?? []).toContain(notifyBlockerKey(base))
        } finally {
            engine.stop()
            store.close()
        }
    })

    it('does not transfer the winner\'s own ack onto canonical when the merge itself is refused (#1717 cold-review round 36)', async () => {
        // The transfer is also snapshotted (read before a source winner
        // could be deleted) but committed only in applyReconciledNotifyState,
        // same as the strip. If source deletion is refused, that commit
        // point is never reached at all — the winner's dismissal must
        // stay exactly where it was, not partially or fully applied to
        // canonical.
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        const canonical = store.sessions.getOrCreateSession(
            'canon-refused-transfer', { codexSessionId: 'codex-thread-refused-transfer', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const duplicate = store.sessions.getOrCreateSession(
            'dup-refused-transfer',
            {
                codexSessionId: 'codex-thread-refused-transfer', path: '/tmp', host: 'h',
                codexResumePending: { machineId: 'm', nativeSessionId: 'n' }
            },
            {},
            'default'
        )
        const base = Date.now() - 600_000

        for (let i = 0; i < 20; i++) {
            store.messages.addImportedMessage(canonical.id, {
                role: 'agent',
                content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: `pad ${i}` }] } } }
            }, `refused-transfer-canon-pad-${i}`, base - 10_000)
        }

        // Canonical has no footer of its own — the duplicate's footer is
        // the only candidate, so it wins and its own ack is a transfer
        // candidate.
        const footer = 'Stuck.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'needs a key' })
        store.messages.addImportedMessage(duplicate.id, {
            role: 'agent',
            content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: footer }] } } }
        }, 'refused-transfer-dup-footer', base)
        store.sessions.setSessionBlockedAck(duplicate.id, {
            at: base + 500, reason: 'handled', keys: [notifyBlockerKey(base)]
        }, 'default')

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))

        try {
            const response = await app.request('/api/codex/merge-duplicate-sessions', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ sessionIds: ['codex-thread-refused-transfer'] })
            })
            const body = await response.json() as { success: boolean }
            expect(body.success).toBe(false)

            const mergedCanonical = store.sessions.getSessionByNamespace(canonical.id, 'default')
            expect(mergedCanonical?.blockedAckKeys ?? []).not.toContain(notifyBlockerKey(base))
            const stillSeparateDuplicate = store.sessions.getSessionByNamespace(duplicate.id, 'default')
            expect(stillSeparateDuplicate?.blockedAckKeys ?? []).toContain(notifyBlockerKey(base))
        } finally {
            engine.stop()
            store.close()
        }
    })

    it('does not let an untimestamped import\'s own initiating prompt resolve its own still-open footer through a merge\'s cross-session override check (#1717)', async () => {
        // Within ONE session, the untimestamped-import tiebreak (seq) is
        // already proven correct (#1717 round 27). But the cross-session
        // "is this content already answered elsewhere" override check
        // compared a candidate message's bare `receivedAt` against the
        // OTHER session's `boundaryAt` NUMBER, dropping that same seq
        // tiebreak — so when a duplicate's own initiating prompt and its
        // own still-open footer share the SAME untimestamped-batch stamp,
        // the override read the footer as "at or before" the prompt that
        // merely preceded it, and cleared a blocker nothing ever answered.
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        const canonical = store.sessions.getOrCreateSession(
            'canon-tiebreak', { codexSessionId: 'codex-thread-tiebreak', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const duplicate = store.sessions.getOrCreateSession(
            'dup-tiebreak', { codexSessionId: 'codex-thread-tiebreak', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const importedAt = Date.now() - 600_000
        const footerText = 'Stuck.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'needs creds' })

        // Canonical: padding only, no signal of its own.
        for (let i = 0; i < 6; i++) {
            store.messages.addImportedMessage(canonical.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'assistant', message: { content: [{ type: 'text', text: `pad ${i}` }] } }
                }
            }, `tiebreak-pad-${i}`, importedAt)
        }

        // Duplicate: a genuinely untimestamped import batch — the
        // initiating prompt and the footer it caused share the EXACT same
        // stamp, with only transcript order (seq) telling them apart.
        store.messages.addImportedMessage(duplicate.id, {
            role: 'user', content: { type: 'text', text: 'Continue' }, meta: { sentFrom: 'webapp' }
        }, 'tiebreak-prompt', importedAt)
        store.messages.addImportedMessage(duplicate.id, {
            role: 'agent',
            content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: footerText }] } } }
        }, 'tiebreak-footer', importedAt)

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))

        try {
            const response = await app.request('/api/codex/merge-duplicate-sessions', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ sessionIds: ['codex-thread-tiebreak'] })
            })
            expect(response.status).toBe(200)

            const merged = store.sessions.getSessionByNamespace(canonical.id, 'default')
            expect(merged?.lastNotifyStatus).toBe('blocked')
        } finally {
            engine.stop()
            store.close()
        }
    })

    it('does not let a copied distractor row\'s live-ingestion replay overwrite the precomputed blocker (#1717)', async () => {
        // The merge copies new rows into canonical, then replays each
        // through live ingestion — which unconditionally re-derives the
        // notify signal from whatever ONE row it is looking at, with no
        // knowledge of the correct, already-computed reconciliation. An
        // UNRELATED footer, already answered within its OWN source
        // session and therefore irrelevant to the merge's real blocker,
        // still gets copied in (distinct content from anything canonical
        // already has) and still carries a genuine AGENT_NOTIFY_SUMMARY —
        // replaying it overwrote the correct blocker's own status/note
        // with this unrelated, already-resolved one's. Applying the
        // precomputed projection BEFORE that replay let the replay's
        // one-sided side effect (a footer replay sets the signal; a reply
        // replay never clears it, since an imported row never goes
        // through the delivery-confirmation callback a real one does) win
        // last.
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        const canonical = store.sessions.getOrCreateSession(
            'canon-clobber', { codexSessionId: 'codex-thread-clobber', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const realBlocker = store.sessions.getOrCreateSession(
            'dup-real-blocker', { codexSessionId: 'codex-thread-clobber', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const distractor = store.sessions.getOrCreateSession(
            'dup-distractor', { codexSessionId: 'codex-thread-clobber', path: '/tmp', host: 'h' }, {}, 'default'
        )
        // Both duplicates have an equal message count, so the merge's own
        // deterministic order (used for its row-copy loop, and which this
        // test's bug hinges on) ties on message count and falls back to
        // `updatedAt` descending. Pinned explicitly so the distractor's
        // footer is the LAST thing replayed — ahead of real `Date.now()`
        // since `touchSessionUpdatedAt` is monotonic and both sessions'
        // creation-time `updatedAt` already sit at real "now".
        store.sessions.touchSessionUpdatedAt(realBlocker.id, Date.now() + 10_000, 'default')
        store.sessions.touchSessionUpdatedAt(distractor.id, Date.now() + 5_000, 'default')
        const base = Date.now() - 600_000
        const realFooter = 'Stuck.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'needs X' })
        const distractorFooter = 'Stuck too.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'needs Y' })

        // Canonical: padding only, to win canonical selection.
        for (let i = 0; i < 8; i++) {
            store.messages.addImportedMessage(canonical.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'assistant', message: { content: [{ type: 'text', text: `pad ${i}` }] } }
                }
            }, `clobber-pad-${i}`, base)
        }

        // The REAL blocker: a reply that precedes the footer (so it does
        // NOT answer it) gives this session a real, non-null boundary —
        // without one, the precomputed projection's own `boundaryAt` falls
        // back to "now", which would coincidentally protect this test for
        // the wrong reason.
        store.messages.addMessage(realBlocker.id, {
            role: 'user', content: { type: 'text', text: 'starting' }, meta: { sentFrom: 'webapp' }
        }, 'clobber-early-reply', null, base + 500, base + 500)
        store.messages.markMessagesInvoked(realBlocker.id, ['clobber-early-reply'], base + 500)
        store.messages.addMessage(realBlocker.id, {
            role: 'agent',
            content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: realFooter }] } } }
        }, undefined, null, base + 1_000, base + 1_000)

        // The distractor: a DIFFERENT, already-answered footer — distinct
        // content, so it is copied into canonical rather than
        // deduplicated, and its own `createdAt` lands AFTER the real
        // blocker's boundary, so the store's monotonic guard does not
        // reject the replay.
        store.messages.addMessage(distractor.id, {
            role: 'agent',
            content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: distractorFooter }] } } }
        }, undefined, null, base + 2_000, base + 2_000)
        store.messages.addMessage(distractor.id, {
            role: 'user', content: { type: 'text', text: 'Fixed Y' }, meta: { sentFrom: 'webapp' }
        }, 'clobber-distractor-reply', null, base + 3_000, base + 3_000)
        store.messages.markMessagesInvoked(distractor.id, ['clobber-distractor-reply'], base + 3_000)

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))

        try {
            const response = await app.request('/api/codex/merge-duplicate-sessions', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ sessionIds: ['codex-thread-clobber'] })
            })
            expect(response.status).toBe(200)

            const rows = store.messages.getAllMessages(canonical.id)
            expect(rows.some((row) => JSON.stringify(row.content).includes('needs Y'))).toBe(true)

            const merged = store.sessions.getSessionByNamespace(canonical.id, 'default')
            expect(merged?.lastNotifyStatus).toBe('blocked')
            expect(merged?.lastNotifyNote).toBe('needs X')
        } finally {
            engine.stop()
            store.close()
        }
    })

    it('does not let a live session\'s own resolution silently suppress a sibling\'s independently unresolved occurrence (#1717 cold-review round 31)', async () => {
        // Was "does not let an untimestamped Desktop import outrank a live
        // session that already answered the exact same footer" — asserting
        // the OPPOSITE of what it now should. That test's premise (the live
        // session's reply answers the import's footer because the text
        // matches) is the cross-session content-match round 31 retired:
        // two sessions' copies of "the same" footer are not provably the
        // same real occurrence without a stable cross-copy identity, which
        // #1717 (hapi#2577) found does not exist for a live-vs-imported
        // pairing specifically. The live session's own transcript genuinely
        // answers ITS OWN footer — that derivation is untouched, still
        // correct, and still produces no signal from the live session's
        // side. But the import's footer is unanswered within ITS OWN
        // transcript, and nothing can safely prove the live reply covers
        // it too — so it now correctly surfaces as the group's
        // representative instead of being silently suppressed.
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        const live = store.sessions.getOrCreateSession(
            'live-answered', { codexSessionId: 'codex-thread-untimestamped', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const stale = store.sessions.getOrCreateSession(
            'stale-import', { codexSessionId: 'codex-thread-untimestamped', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const base = Date.now() - 600_000
        const footerText = 'Stuck.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'needs creds' })

        // Live session: padding (wins canonical selection), the footer, then
        // a REAL reply that answers it — all genuinely timestamped, in the
        // past.
        for (let i = 0; i < 6; i++) {
            store.messages.addImportedMessage(live.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'assistant', message: { content: [{ type: 'text', text: `pad ${i}` }] } }
                }
            }, `untimestamped-pad-${i}`, base)
        }
        store.messages.addMessage(live.id, {
            role: 'agent',
            content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: footerText }] } } }
        }, undefined, null, base + 1_000, base + 1_000)
        store.messages.addMessage(live.id, {
            role: 'user', content: { type: 'text', text: 'Continue' }, meta: { sentFrom: 'webapp' }
        }, 'untimestamped-live-reply', null, base + 1_500, base + 1_500)
        store.messages.markMessagesInvoked(live.id, ['untimestamped-live-reply'], base + 2_000)

        // Stale import: its OWN projection of the SAME footer, with no
        // explicit timestamp of its own — exactly like a real Codex
        // transcript, which carries none — so it is stamped with the
        // import's own `Date.now()`, necessarily after `base`.
        store.messages.addImportedMessage(stale.id, {
            role: 'agent',
            content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: footerText }] } } }
        }, 'untimestamped-import-footer', Date.now())

        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))

        try {
            const response = await app.request('/api/codex/merge-duplicate-sessions', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ sessionIds: ['codex-thread-untimestamped'] })
            })
            expect(response.status).toBe(200)
            const body = await response.json() as { merged: Array<{ canonicalSessionId?: string }> }
            const survivorId = body.merged[0]?.canonicalSessionId
            expect(survivorId).toBe(live.id)

            const merged = store.sessions.getSessionByNamespace(survivorId!, 'default')
            // The live session's own transcript genuinely answers its own
            // footer — canonical selection is unaffected and still picks
            // the live session. But the stale import's footer is
            // unanswered within ITS OWN transcript, and nothing safely
            // proves the live reply covers it too, so the group's overall
            // signal is now the import's, not silently cleared by a
            // sibling's unrelated-by-proof resolution.
            expect(merged?.lastNotifyStatus).toBe('blocked')
        } finally {
            engine.stop()
            store.close()
        }
    })

    it('picks the representative by deterministic session order, but no longer remaps a dismissal from the OTHER duplicate onto it (#1717 cold-review round 31)', async () => {
        // Was "remaps a LATER dismissal onto the representative..." —
        // asserting a transfer round 31 retired. Neither duplicate's
        // footer is answered anywhere, so the overall status is
        // unambiguously blocked either way — what is still genuinely under
        // test is WHICH occurrence becomes the representative. Picking
        // "whichever footer's raw timestamp is latest" is unsound here: a
        // Codex Desktop import carries no per-row timestamp at all, so
        // `base + 1_000` and `base + 2_000` reflect nothing but each
        // duplicate's own import batch stamp, not which one is
        // conversationally more current. The representative is instead
        // the first survivor in the SAME deterministic order the merge
        // sorts sessions into for canonical selection — that part is
        // unchanged and still correct. What changed: the second
        // duplicate's dismissal no longer transfers onto the first
        // duplicate's (winning) occurrence just because the footer text
        // matches — that match is exactly the content-based cross-session
        // assumption round 31 retired, so the representative now correctly
        // stays undismissed.
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        const canonical = store.sessions.getOrCreateSession(
            'tri-copy-canon', { codexSessionId: 'codex-thread-26b', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const firstDup = store.sessions.getOrCreateSession(
            'tri-copy-first', { codexSessionId: 'codex-thread-26b', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const secondDup = store.sessions.getOrCreateSession(
            'tri-copy-second', { codexSessionId: 'codex-thread-26b', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const base = Date.now() - 600_000
        const footerText = 'Stuck.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'needs creds' })

        // Duplicates with an equal message count (one footer each) process
        // in DESCENDING `updatedAt` order — pinned explicitly, to values
        // AHEAD of real `Date.now()` since `touchSessionUpdatedAt` is
        // monotonic and both sessions' creation-time `updatedAt` already sit
        // at real "now". Pinning so which duplicate supplies the copy and
        // which supplies the dismissal does not depend on wall-clock timing
        // between the two `getOrCreateSession` calls above.
        store.sessions.touchSessionUpdatedAt(firstDup.id, Date.now() + 10_000, 'default')
        store.sessions.touchSessionUpdatedAt(secondDup.id, Date.now() + 5_000, 'default')

        // Survivor: padding only, no footer of its own — the footer must be
        // COPIED from a duplicate, not matched against an existing row.
        for (let i = 0; i < 6; i++) {
            store.messages.addImportedMessage(canonical.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'assistant', message: { content: [{ type: 'text', text: `pad ${i}` }] } }
                }
            }, `tri-copy-pad-${i}`, base)
        }

        // First duplicate: processed first (newer `updatedAt`), supplies the
        // footer genuinely new to canonical — goes through the COPY path.
        store.messages.addImportedMessage(firstDup.id, {
            role: 'agent',
            content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: footerText }] } } }
        }, 'tri-copy-first-footer', base + 1_000)

        // Second duplicate: its OWN projection of the SAME footer, a
        // different `createdAt` — and the operator already dismissed THIS
        // occurrence. Processed after the first, so it lands in the
        // deduplicate branch once the copy above makes room for it.
        store.messages.addImportedMessage(secondDup.id, {
            role: 'agent',
            content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: footerText }] } } }
        }, 'tri-copy-second-footer', base + 2_000)
        const { notifyBlockerKey } = await import('@hapi/protocol')
        store.sessions.setSessionBlockedAck(secondDup.id, {
            at: base + 2_000,
            reason: 'handled',
            keys: [notifyBlockerKey(base + 2_000)]
        }, 'default')

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))

        try {
            const response = await app.request('/api/codex/merge-duplicate-sessions', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ sessionIds: ['codex-thread-26b'] })
            })
            expect(response.status).toBe(200)

            const footers = store.messages.getAllMessages(canonical.id)
                .filter((row) => JSON.stringify(row.content).includes('AGENT_NOTIFY_SUMMARY'))
            // One footer in the merged TRANSCRIPT — the second duplicate's
            // copy deduplicated against the first duplicate's COPIED row,
            // not appended again. This is still the unchanged base merge
            // rule: whichever content occurrence is seen first wins.
            expect(footers).toHaveLength(1)
            expect(footers[0]!.createdAt).toBe(base + 1_000)

            const merged = store.sessions.getSessionByNamespace(canonical.id, 'default')
            // The representative is still the FIRST duplicate's occurrence
            // — same deterministic order the merge itself used to decide
            // which row the content-dedup keeps, unaffected by round 31.
            // But the second duplicate's dismissal, for a content-matched
            // (not identity-certain) occurrence, no longer transfers onto
            // it — the representative correctly stays undismissed.
            expect(merged?.lastNotifyAt).toBe(base + 1_000)
            expect(merged?.blockedAckKeys ?? []).not.toContain(notifyBlockerKey(base + 1_000))
            expect(merged?.blockedAckKeys ?? []).not.toContain(notifyBlockerKey(base + 2_000))
            expect(merged?.lastNotifyStatus).toBe('blocked')
        } finally {
            engine.stop()
            store.close()
        }
    })

    it('does not duplicate an initiating prompt across a THREE-session merge', async () => {
        // Survivor holds a blocked footer. One duplicate supplies the live
        // prompt that preceded it; another supplies the Desktop import of that
        // SAME prompt. Bumping only the tally a row was measured against left
        // the other stale, so the second duplicate saw a count that did not
        // include the row just copied and appended the prompt again — with a
        // synthetic stamp after the footer, which reconciliation then read as
        // an answer and hid an unanswered blocker.
        const { SyncEngine } = await import('../../sync/syncEngine')
        const { RpcRegistry } = await import('../../socket/rpcRegistry')
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        // Created through the STORE, not the engine: `engine.getOrCreateSession`
        // with a shared `codexSessionId` engages the engine's own duplicate
        // handling, which raced the route-level merge under test and made this
        // flaky (2 of 3 runs) before I caught it.
        const canonical = store.sessions.getOrCreateSession(
            'tri-canon', { codexSessionId: 'codex-thread-14', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const liveDup = store.sessions.getOrCreateSession(
            'tri-live', { codexSessionId: 'codex-thread-14', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const importDup = store.sessions.getOrCreateSession(
            'tri-import', { codexSessionId: 'codex-thread-14', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const base = Date.now() - 600_000
        const footer = 'Prose.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'needs a key' })

        // Survivor: padding so it wins canonical selection, then the footer.
        for (let i = 0; i < 6; i++) {
            store.messages.addImportedMessage(canonical.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'assistant', message: { content: [{ type: 'text', text: `pad ${i}` }] } }
                }
            }, `tri-pad-${i}`, base)
        }
        store.messages.addMessage(canonical.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: { type: 'assistant', message: { content: [{ type: 'text', text: footer }] } }
            }
        }, undefined, null, base + 3_000, base + 3_000)
        // The footer is set directly rather than derived first: deriving it
        // pre-merge depended on engine cache priming and made this flaky. What
        // is under test is whether the MERGE's reconciliation keeps it, so the
        // starting state only has to be unambiguous.
        engine.handleRealtimeEvent({ type: 'session-updated', sessionId: canonical.id })
        store.sessions.setSessionLastNotify(
            canonical.id,
            { status: 'blocked', at: base + 3_000, note: 'needs a key', receivedAt: base + 3_000 },
            'default'
        )
        const blockedStatus = () => store.sessions
            .getSessionByNamespace(canonical.id, 'default')?.lastNotifyStatus
        expect(blockedStatus()).toBe('blocked')

        // Duplicate A: the live prompt, real hub acknowledgement.
        store.messages.addMessage(liveDup.id, {
            role: 'user', content: { type: 'text', text: 'Continue' }, meta: { sentFrom: 'webapp' }
        }, 'tri-live-id', null, base + 1_000, base + 1_000)
        store.messages.markMessagesInvoked(liveDup.id, ['tri-live-id'], base + 2_000)
        // Duplicate B: the Desktop import of the same prompt, synthetic stamp
        // AFTER the footer.
        store.messages.addImportedMessage(importDup.id, {
            role: 'user', content: { type: 'text', text: 'Continue' }, meta: { sentFrom: 'webapp' }
        }, 'tri-import-id', base + 9_000)

        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))
        try {
            const response = await app.request('/api/codex/merge-duplicate-sessions', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ sessionIds: ['codex-thread-14'] })
            })
            expect(response.status).toBe(200)

            const prompts = store.messages.getAllMessages(canonical.id)
                .filter((row) => JSON.stringify(row.content).includes('Continue'))
            expect(prompts).toHaveLength(1)
            expect(blockedStatus()).toBe('blocked')
        } finally {
            engine.stop()
            store.close()
        }
    })

    it('aligns a live prompt with its LATER Desktop import, under real reconciliation', async () => {
        // My previous test gave both copies the same delivery timestamp and
        // stubbed reconciliation, which is the easy version of this. In
        // reality the live projection carries a real hub acknowledgement time
        // while the untimestamped Desktop import synthesizes its own, so the
        // two never matched: the prompt was appended again and its later
        // timestamp let reconciliation read an initiating prompt as a reply
        // and hide the blocker. Real engine, real reconciliation here.
        const { SyncEngine } = await import('../../sync/syncEngine')
        const { RpcRegistry } = await import('../../socket/rpcRegistry')
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        const canonical = store.sessions.getOrCreateSession(
            'canon-real', { codexSessionId: 'codex-thread-13', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const duplicate = store.sessions.getOrCreateSession(
            'dup-real', { codexSessionId: 'codex-thread-13', path: '/tmp', host: 'h' }, {}, 'default'
        )
        const base = Date.now() - 600_000
        const footer = 'Prose.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'needs a key' })

        // Survivor: the live projection's prompt (real hub ack time), then an
        // unanswered blocked footer AFTER it.
        for (let i = 0; i < 4; i++) {
            store.messages.addImportedMessage(canonical.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'assistant', message: { content: [{ type: 'text', text: `pad ${i}` }] } }
                }
            }, `pad-${i}`, base)
        }
        store.messages.addMessage(canonical.id, {
            role: 'user', content: { type: 'text', text: 'Continue' }, meta: { sentFrom: 'webapp' }
        }, 'live-id', null, base + 1_000, base + 1_000)
        store.messages.markMessagesInvoked(canonical.id, ['live-id'], base + 2_000)
        store.messages.addMessage(canonical.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: { type: 'assistant', message: { content: [{ type: 'text', text: footer }] } }
            }
        }, undefined, null, base + 3_000, base + 3_000)
        // The footer is set directly rather than derived first: deriving it
        // pre-merge depended on engine cache priming and made this flaky. What
        // is under test is whether the MERGE's reconciliation keeps it, so the
        // starting state only has to be unambiguous.
        engine.handleRealtimeEvent({ type: 'session-updated', sessionId: canonical.id })
        store.sessions.setSessionLastNotify(
            canonical.id,
            { status: 'blocked', at: base + 3_000, note: 'needs a key', receivedAt: base + 3_000 },
            'default'
        )
        const blockedStatus = () => store.sessions
            .getSessionByNamespace(canonical.id, 'default')?.lastNotifyStatus
        expect(blockedStatus()).toBe('blocked')

        // The duplicate holds the SAME prompt as an untimestamped import, so
        // its delivery stamp is synthetic and LATER than the footer.
        store.messages.addImportedMessage(duplicate.id, {
            role: 'user', content: { type: 'text', text: 'Continue' }, meta: { sentFrom: 'webapp' }
        }, 'import-id', base + 9_000)

        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))
        try {
            const response = await app.request('/api/codex/merge-duplicate-sessions', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ sessionIds: ['codex-thread-13'] })
            })
            expect(response.status).toBe(200)

            const prompts = store.messages.getAllMessages(canonical.id)
                .filter((row) => JSON.stringify(row.content).includes('Continue'))
            expect(prompts).toHaveLength(1)
            // And the blocker is still there, because nothing answered it.
            expect(blockedStatus()).toBe('blocked')
        } finally {
            engine.stop()
            store.close()
        }
    })

    it('merges duplicate sessions discovered across SyncEngine cache and persistent store', async () => {
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        const store = new Store(':memory:')
        const storedSession = store.sessions.getOrCreateSession('stored-session', { codexSessionId: 'codex-thread-1' }, {}, 'default')
        const engineSession = store.sessions.getOrCreateSession('engine-session', { codexSessionId: 'codex-thread-1' }, {}, 'default')
        store.messages.addMessage(storedSession.id, { type: 'text', text: 'first stored message' }, 'stored-1')
        store.messages.addMessage(storedSession.id, { type: 'text', text: 'second stored message' }, 'stored-2')
        const scheduledAt = Date.now() + 60_000
        store.messages.addMessage(engineSession.id, { type: 'text', text: 'engine-only message' }, 'engine-1', scheduledAt)
        const eventsBeforeDelete: SyncEvent[] = []
        const events: SyncEvent[] = []
        const engine = {
            getSessionsByNamespace: () => [engineSession],
            transferBlockedAck: () => {},
            assertSessionDeletable: () => {},
            transferAttachedJobs: (fromSessionId: string, toSessionId: string) => {
                store.sessionJobs.transfer(fromSessionId, toSessionId)
            },
            deleteSession: async (sessionId: string) => {
                eventsBeforeDelete.push(...events)
                store.sessions.deleteSession(sessionId, 'default')
            },
            handleRealtimeEvent: (event: SyncEvent) => { events.push(event) },
            reconcileNotifySignalAfterImport: () => {},
            snapshotNotifyStateAcrossDuplicateSessions: () => ({ sessions: [], capturedAt: 0 }),
            computeNotifyStateAcrossDuplicateSessions: () => ({ signal: null, boundaryAt: null, authorCutoff: null }),
            applyReconciledNotifyState: () => {},
            recordSessionActivity: (sessionId: string, updatedAt: number) => {
                store.sessions.touchSessionUpdatedAt(sessionId, updatedAt, 'default')
            }
        } as unknown as SyncEngine
        app.route('/api', createCodexDesktopRoutes({
            store,
            getSyncEngine: () => engine
        }))

        try {
            const response = await app.request('/api/codex/merge-duplicate-sessions', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ sessionIds: ['codex-thread-1'] })
            })

            expect(response.status).toBe(200)
            const body = await response.json() as { success: true; merged: Array<{ canonicalSessionId?: string; removedSessionIds?: string[] }> }
            expect(body.success).toBe(true)
            expect(body.merged[0]?.canonicalSessionId).toBe(storedSession.id)
            expect(body.merged[0]?.removedSessionIds).toEqual([engineSession.id])
            const sessions = store.sessions.getSessionsByNamespace('default')
            expect(sessions.map((session) => session.id)).toEqual([storedSession.id])
            expect(store.messages.getAllMessages(storedSession.id)).toHaveLength(3)
            expect(eventsBeforeDelete).toContainEqual({
                type: 'session-schedule-updated',
                sessionId: storedSession.id
            })
        } finally {
            store.close()
        }
    })

    it('keeps completed sources and their dismissals merged when a later source is refused', async () => {
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        const store = new Store(':memory:')
        const createDuplicate = (tag: string, texts: string[], metadata: Record<string, unknown> = {}) => {
            const session = store.sessions.getOrCreateSession(
                tag,
                { path: 'C:\\work\\project', host: 'test', codexSessionId: 'codex-thread-partial', ...metadata },
                {},
                'default'
            )
            texts.forEach((text, index) => {
                store.messages.addMessage(session.id, codexUserMessage(text), `${tag}-${index}`)
            })
            return session
        }
        // Merge order follows message count: canonical, then removable, then refused.
        const canonical = createDuplicate('canonical', ['canonical 1', 'canonical 2', 'canonical 3', 'canonical 4'])
        const removable = createDuplicate('removable', ['removable 1', 'removable 2'])
        const refused = createDuplicate('refused', ['refused 1'], {
            codexResumePending: { machineId: 'machine', nativeSessionId: 'native-refused' }
        })
        const dismissedAt = Date.now() - 60_000
        const addBlockedFooter = (sessionId: string, note: string, at: number) => {
            const message = 'Stuck.\n\nAGENT_NOTIFY_SUMMARY '
                + JSON.stringify({ version: 1, status: 'blocked', summary: note })
            store.messages.addImportedMessage(sessionId, codexAgentMessage(message, note), note, at)
        }
        addBlockedFooter(removable.id, 'already handled', dismissedAt)
        store.sessions.setSessionBlockedAck(removable.id, {
            at: dismissedAt,
            reason: 'handled elsewhere',
            keys: [notifyBlockerKey(dismissedAt)]
        }, 'default')
        addBlockedFooter(refused.id, 'still needs attention', dismissedAt + 1_000)
        const refusedJobResult = store.sessionJobs.upsert(refused.id, 'import', {
            label: 'import', status: 'running', remaining: 5
        })
        expect(refusedJobResult.outcome).toBe('upserted')

        const events: SyncEvent[] = []
        const engine = new SyncEngine(store, {} as never, new RpcRegistry(), {
            broadcast: (event: SyncEvent) => events.push(event)
        } as never)
        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))

        try {
            const refusedBefore = store.sessions.getSessionByNamespace(refused.id, 'default')
            const refusedMessages = store.messages.getAllMessages(refused.id)
            const refusedJob = store.sessionJobs.getPrimaryRunning(refused.id)
            events.length = 0
            const response = await app.request('/api/codex/merge-duplicate-sessions', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ sessionIds: ['codex-thread-partial'] })
            })

            const body = await response.json() as { success: false; error: string }
            expect(body.success).toBe(false)
            expect(body.error).toBe('Codex resume startup is unconfirmed; archive to confirm termination before deleting')
            expect(store.sessions.getSessionByNamespace(removable.id, 'default')).toBeNull()
            expect(store.sessions.getSessionByNamespace(refused.id, 'default')).toEqual(refusedBefore)
            expect(store.messages.getAllMessages(refused.id)).toEqual(refusedMessages)
            expect(store.sessionJobs.getPrimaryRunning(refused.id)).toEqual(refusedJob)
            expect(store.sessionJobs.list(canonical.id)).toEqual([])
            expect(store.messages.getAllMessages(canonical.id).map(({ localId }) => localId)).toEqual([
                'canonical-0', 'canonical-1', 'canonical-2', 'canonical-3',
                'removable-0', 'removable-1', 'already handled'
            ])
            // The completed source is still announced to connected clients.
            expect(events.filter((event) => (
                event.type === 'message-received' && event.sessionId === canonical.id
            ))).toHaveLength(3)

            const merged = store.sessions.getSessionByNamespace(canonical.id, 'default')
            expect(merged?.lastNotifyStatus).toBe('blocked')
            expect(merged?.lastNotifyNote).toBe('already handled')
            expect(merged?.lastNotifyAt).toBe(dismissedAt)
            expect(merged?.blockedAckKeys).toEqual([notifyBlockerKey(dismissedAt)])
            expect(merged?.blockedAckReason).toBe('handled elsewhere')
        } finally {
            engine.stop()
            store.close()
        }
    })

    it('defers no-engine merge when the source still has attached jobs', async () => {
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        const store = new Store(':memory:')
        const canonical = store.sessions.getOrCreateSession(
            'canonical-with-history',
            { codexSessionId: 'codex-thread-jobs' },
            {},
            'default'
        )
        const source = store.sessions.getOrCreateSession(
            'source-with-job',
            { codexSessionId: 'codex-thread-jobs' },
            {},
            'default'
        )
        store.messages.addMessage(canonical.id, { type: 'text', text: 'keep me canonical' }, 'canon-1')
        const upserted = store.sessionJobs.upsert(source.id, 'beets', {
            label: 'beets import',
            status: 'running',
            remaining: 5
        })
        expect(upserted.outcome).toBe('upserted')

        app.route('/api', createCodexDesktopRoutes({
            store,
            getSyncEngine: () => null
        }))

        try {
            const response = await app.request('/api/codex/merge-duplicate-sessions', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ sessionIds: ['codex-thread-jobs'] })
            })
            expect(response.status).toBe(200)
            const body = await response.json() as { success: false; error: string }
            expect(body.success).toBe(false)
            expect(body.error).toMatch(/attached-job redirects/i)
            expect(store.sessions.getSessionByNamespace(source.id, 'default')).not.toBeNull()
            expect(store.sessions.getSessionByNamespace(canonical.id, 'default')).not.toBeNull()
            expect(store.sessionJobs.getPrimaryRunning(source.id)?.key).toBe('beets')
        } finally {
            store.close()
        }
    })

    it('treats source and fork ids as the same duplicate-sessions group', async () => {
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        const store = new Store(':memory:')
        const forkSession = store.sessions.getOrCreateSession('fork-session-id', { codexSessionId: 'fork-session-id', codexSourceSessionId: 'original-session-id' }, {}, 'default')
        const dupSession = store.sessions.getOrCreateSession('dup-session-id', { codexSessionId: 'original-session-id' }, {}, 'default')
        app.route('/api', createCodexDesktopRoutes({
            store,
            getSyncEngine: () => null
        }))

        const response = await app.request('/api/codex/duplicate-sessions', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionIds: ['original-session-id'] })
        })

        expect(response.status).toBe(200)
        const body = await response.json() as { success: true; duplicates: Array<{ codexSessionId: string; hapiSessionIds: string[] }> }
        expect(body.success).toBe(true)
        expect(body.duplicates).toHaveLength(1)
        expect(body.duplicates[0]?.codexSessionId).toBe('original-session-id')
        expect(body.duplicates[0]?.hapiSessionIds.sort()).toEqual([dupSession.id, forkSession.id].sort())
    })
})

describe('Codex Desktop restart helpers', () => {
    it('opens a concrete macOS app bundle path directly', () => {
        expect(getDarwinCodexOpenArgs('/Applications/Codex.app')).toEqual(['/Applications/Codex.app'])
    })

    it('uses open -a for a macOS application name', () => {
        expect(getDarwinCodexOpenArgs('Codex')).toEqual(['-a', 'Codex'])
    })
})
