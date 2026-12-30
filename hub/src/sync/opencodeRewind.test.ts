import { describe, expect, it, spyOn } from 'bun:test'
import { createHash } from 'node:crypto'
import type { Database } from 'bun:sqlite'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { SyncEngine, hashOpenCodeRewindTranscript } from './syncEngine'
import { registerSessionHandlers } from '../socket/handlers/cli/sessionHandlers'
import type { CliSocketWithData } from '../socket/socketTypes'
import type { OpenCodeRewindOperation } from '@hapi/protocol/schemas'

function fixture(searchable = false, dbPath = ':memory:') {
    const store = new Store(dbPath)
    const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
    const session = engine.getOrCreateSession('opencode-rewind', { path: '/tmp/project', host: 'fixture', flavor: 'opencode',
        opencodeSessionId: 'native', opencodeWorkerId: 'worker', opencodeWorkerProcess: { workerId: 'worker', pid: 4321, startMarker: 'worker-generation' }, conversationHistoryIndexes: { one: 0, two: 1 },
        opencodeHistoryCheckpoint: { sessionId: 'native', messageIds: ['u1', 'a1', 'u2', 'a2'], userMessageIds: ['u1', 'u2'], localMessageIds: [] },
        capabilities: { conversationHistory: { rewindToMessage: true } } }, null, 'default')
    engine.handleSessionAlive({ sid: session.id, time: Date.now(), mode: 'remote' })
    for (const [role, localId, text] of [
        ['user', 'one', 'retainedprefix user'], ['agent', undefined, 'retainedprefix assistant'],
        ['user', 'two', 'removedsuffix user'], ['agent', undefined, 'removedsuffix assistant']
    ] as const) {
        const content = !searchable ? 'synthetic' : role === 'user'
            ? { type: 'text', text }
            : { type: 'codex', data: { type: 'message', id: text, message: text } }
        store.messages.addMessage(session.id, { role, content }, localId)
        if (localId) store.messages.markMessagesInvoked(session.id, [localId], Date.now())
    }
    const version = () => store.sessions.getSession(session.id)!.metadataVersion
    return { store, engine, id: session.id, version }
}

describe('OpenCode durable Hub rewind commit', () => {
    it('snapshots the worker process generation into the reservation and correlates it on reports', async () => {
        const f = fixture()
        const current = f.store.sessions.getSession(f.id)!
        f.store.sessions.updateSessionMetadata(f.id, { ...current.metadata as object,
            opencodeWorkerProcess: { workerId: 'worker', pid: 4321, startMarker: 'worker-generation' } }, f.version(), 'default')
        ;(f.engine as any).sessionCache.refreshSession(f.id)
        let operation!: OpenCodeRewindOperation
        try {
            ;(f.engine as any).rpcGateway.rewindConversation = async (_id: string, request: { opencodeRewind: OpenCodeRewindOperation }) => {
                operation = request.opencodeRewind
                return { success: false, outcome: 'unknown', error: 'synthetic transport failure' }
            }
            await f.engine.rewindConversation(f.id, 'default', 'two')
            expect(operation).toMatchObject({ workerId: 'worker', workerPid: 4321, workerStartMarker: 'worker-generation' })
            expect(() => f.engine.reportOpenCodeRewind(f.id, 'default', { operation: { ...operation, workerPid: 4322 }, phase: 'rejected' }, f.version())).toThrow('mismatch')
            expect(f.engine.reportOpenCodeRewind(f.id, 'default', { operation, phase: 'rejected' }, f.version()).phase).toBe('rejected')
        } finally { f.engine.stop(); f.store.close() }
    })

    it('does not create a new reservation without an immutable worker process generation', async () => {
        const f = fixture()
        try {
            const current = f.store.sessions.getSession(f.id)!
            f.store.sessions.updateSessionMetadata(f.id, { ...current.metadata as object,
                opencodeWorkerProcess: undefined }, f.version(), 'default')
            ;(f.engine as any).sessionCache.refreshSession(f.id)
            expect(await f.engine.rewindConversation(f.id, 'default', 'two')).toMatchObject({ type: 'error' })
            expect((f.store.sessions.getSession(f.id)!.metadata as any).opencodeRewind).toBeUndefined()
        } finally { f.engine.stop(); f.store.close() }
    })

    it('refuses a new reservation when an older CLI changes only the outer worker ID', async () => {
        const f = fixture()
        const handlers = new Map<string, (data: unknown, ack: (result: unknown) => void) => void>()
        const socket = { on: (name: string, handler: (data: unknown, ack: (result: unknown) => void) => void) => handlers.set(name, handler),
            to: () => ({ emit() {} }) }
        registerSessionHandlers(socket as unknown as CliSocketWithData, { store: f.store,
            resolveSessionAccess: () => ({ ok: true, value: f.store.sessions.getSession(f.id)! }), emitAccessError() {} })
        let rpcCount = 0
        ;(f.engine as any).rpcGateway.rewindConversation = async () => { rpcCount++; throw new Error('must not dispatch') }
        try {
            const before = f.store.sessions.getSession(f.id)!
            let acknowledgement: any
            handlers.get('update-metadata')!({ sid: f.id, expectedVersion: before.metadataVersion,
                metadata: { ...before.metadata as object, opencodeWorkerId: 'older-wrapper' } }, result => { acknowledgement = result })
            expect(acknowledgement.result).toBe('success')
            const changed = f.store.sessions.getSession(f.id)!.metadata as any
            expect(changed.opencodeWorkerProcess.workerId).toBe('worker')
            ;(f.engine as any).sessionCache.refreshSession(f.id)
            expect(await f.engine.rewindConversation(f.id, 'default', 'two')).toMatchObject({ type: 'error' })
            expect((f.store.sessions.getSession(f.id)!.metadata as any).opencodeRewind).toBeUndefined()
            expect(rpcCount).toBe(0)
        } finally { f.engine.stop(); f.store.close() }
    })

    it.each([{ workerId: 'other', pid: 4321, startMarker: 'worker-generation' },
        { workerId: 'worker', pid: 4321 }, { workerId: 'worker', startMarker: 'worker-generation' }])(
        'refuses an unmatched or incomplete worker process proof', async proof => {
            const f = fixture(); const current = f.store.sessions.getSession(f.id)!
            f.store.sessions.updateSessionMetadata(f.id, { ...current.metadata as object, opencodeWorkerProcess: proof }, f.version(), 'default')
            ;(f.engine as any).sessionCache.refreshSession(f.id)
            let rpcCount = 0
            ;(f.engine as any).rpcGateway.rewindConversation = async () => { rpcCount++; throw new Error('must not dispatch') }
            try {
                expect(await f.engine.rewindConversation(f.id, 'default', 'two')).toMatchObject({ type: 'error' })
                expect((f.store.sessions.getSession(f.id)!.metadata as any).opencodeRewind).toBeUndefined()
                expect(rpcCount).toBe(0)
            } finally { f.engine.stop(); f.store.close() }
        })

    it.each(['prepare-first', 'reject-first'] as const)('serializes preparation and rejection with file SQLite (%s)', async order => {
        const f = fixture(true, join(mkdtempSync(join(tmpdir(), 'hapi-rewind-cas-')), 'hub.sqlite'))
        let operation!: OpenCodeRewindOperation
        const hashes = { sourceHash: 'a'.repeat(64), prefixHash: 'b'.repeat(64) }
        try {
            ;(f.engine as any).rpcGateway.rewindConversation = async (_id: string, request: { opencodeRewind: OpenCodeRewindOperation }) => {
                operation = request.opencodeRewind
                return { success: false, outcome: 'unknown', error: 'synthetic lost RPC' }
            }
            await f.engine.rewindConversation(f.id, 'default', 'two')
            const reservedVersion = f.version()
            if (order === 'prepare-first') {
                expect(f.engine.reportOpenCodeRewind(f.id, 'default', { operation, phase: 'prepared', ...hashes }, reservedVersion).phase).toBe('prepared')
                expect(() => f.engine.reportOpenCodeRewind(f.id, 'default', { operation, phase: 'rejected' }, reservedVersion)).toThrow('version changed')
                expect(() => f.engine.reportOpenCodeRewind(f.id, 'default', { operation, phase: 'rejected' }, f.version())).toThrow('without recovery evidence')
                expect((f.store.sessions.getSession(f.id)!.metadata as any).opencodeRewind.phase).toBe('prepared')
            } else {
                expect(f.engine.reportOpenCodeRewind(f.id, 'default', { operation, phase: 'rejected' }, reservedVersion).phase).toBe('rejected')
                expect(f.engine.reportOpenCodeRewind(f.id, 'default', { operation, phase: 'prepared', ...hashes }, reservedVersion).phase).toBe('rejected')
                expect((f.store.sessions.getSession(f.id)!.metadata as any).opencodeRewind.phase).toBe('rejected')
            }
            expect(f.store.messages.getAllMessages(f.id)).toHaveLength(4)
        } finally { f.engine.stop(); f.store.close() }
    })

    it('keeps an unprepared unknown report reserved and admission blocked until rejection', async () => {
        const f = fixture(true)
        let operation!: OpenCodeRewindOperation
        const reports: OpenCodeRewindOperation[] = []
        const before = f.store.messages.getAllMessages(f.id)
        const epoch = f.store.messages.getMessageEpoch(f.id)
        try {
            ;(f.engine as any).rpcGateway.rewindConversation = async (_id: string, request: { opencodeRewind: OpenCodeRewindOperation }) => {
                operation = request.opencodeRewind
                reports.push(f.engine.reportOpenCodeRewind(f.id, 'default', { operation, phase:'unknown' }, f.version()))
                reports.push(f.engine.reportOpenCodeRewind(f.id, 'default', { operation, phase:'unknown' }, f.version()))
                return { success:false, outcome:'unknown', error:'prepared report failed before persistence' }
            }
            expect((await f.engine.rewindConversation(f.id, 'default', 'two')).type).toBe('error')
            expect(reports.map(report => report.phase)).toEqual(['reserved', 'reserved'])
            expect(reports.every(report => report.sourceHash === undefined && report.prefixHash === undefined)).toBe(true)
            await expect(f.engine.sendMessage(f.id, { text:'must remain blocked' })).rejects.toThrow('in progress')
            expect(f.store.messages.getAllMessages(f.id)).toEqual(before)
            expect(f.store.messages.getMessageEpoch(f.id)).toBe(epoch)
            expect(f.store.messages.searchContentInSession('removedsuffix', 'default', f.id).total).toBe(2)
            expect(f.engine.reportOpenCodeRewind(f.id, 'default', { operation, phase:'rejected', unchanged:true,
                sourceHash:'a'.repeat(64), prefixHash:'b'.repeat(64) }, f.version()).phase).toBe('rejected')
        } finally { f.engine.stop(); f.store.close() }
    })

    it('keeps prepared unknown proofs and refuses rejection without matching unchanged-source evidence', async () => {
        const f = fixture(true)
        let operation!: OpenCodeRewindOperation
        const hashes = { sourceHash:'a'.repeat(64), prefixHash:'b'.repeat(64) }
        try {
            ;(f.engine as any).rpcGateway.rewindConversation = async (_id: string, request: { opencodeRewind: OpenCodeRewindOperation }) => {
                operation = request.opencodeRewind
                f.engine.reportOpenCodeRewind(f.id, 'default', { operation, phase:'prepared', ...hashes }, f.version())
                return { success:false, outcome:'unknown', error:'prepared ACK lost' }
            }
            await f.engine.rewindConversation(f.id, 'default', 'two')
            expect(f.engine.reportOpenCodeRewind(f.id, 'default', { operation, phase:'unknown' }, f.version()))
                .toMatchObject({ phase:'unknown', ...hashes })
            const before = { rows:f.store.messages.getAllMessages(f.id), session:f.store.sessions.getSession(f.id),
                epoch:f.store.messages.getMessageEpoch(f.id) }
            for (const report of [{ operation, phase:'rejected' as const },
                { operation, phase:'rejected' as const, unchanged:true as const, sourceHash:'c'.repeat(64), prefixHash:hashes.prefixHash }]) {
                expect(() => f.engine.reportOpenCodeRewind(f.id, 'default', report, f.version())).toThrow('without recovery evidence')
                expect({ rows:f.store.messages.getAllMessages(f.id), session:f.store.sessions.getSession(f.id),
                    epoch:f.store.messages.getMessageEpoch(f.id) }).toEqual(before)
            }
            expect(f.engine.reportOpenCodeRewind(f.id, 'default', { operation, phase:'rejected', unchanged:true, ...hashes }, f.version()).phase)
                .toBe('rejected')
        } finally { f.engine.stop(); f.store.close() }
    })

    for (const requestedQueuedBoundary of [false, true]) {
        it(`refuses uninvoked boundaries before reservation (${requestedQueuedBoundary ? 'requested boundary' : 'another future scheduled input'})`, async () => {
            const f = fixture(true)
            let nativeCalls = 0
            try {
                const queued = f.store.messages.addMessage(f.id, { role: 'user', content: { type: 'text', text: 'pending scheduled input' } },
                    'pending', Date.now() + 60_000)
                const before = { rows: f.store.messages.getAllMessages(f.id), session: f.store.sessions.getSession(f.id),
                    epoch: f.store.messages.getMessageEpoch(f.id), search: f.store.messages.searchContent('removedsuffix', 'default') }
                ;(f.engine as any).rpcGateway.rewindConversation = async () => { nativeCalls++; throw new Error('must not reach native') }
                expect(await f.engine.rewindConversation(f.id, 'default', requestedQueuedBoundary ? 'pending' : 'two'))
                    .toMatchObject({ type: 'error', message: 'Session has queued messages' })
                expect(nativeCalls).toBe(0)
                expect({ rows: f.store.messages.getAllMessages(f.id), session: f.store.sessions.getSession(f.id),
                    epoch: f.store.messages.getMessageEpoch(f.id), search: f.store.messages.searchContent('removedsuffix', 'default') }).toEqual(before)
                expect(f.store.messages.getMessageById(f.id, queued.id)?.invokedAt).toBeNull()
                expect((f.store.sessions.getSession(f.id)!.metadata as any).opencodeRewind).toBeUndefined()
            } finally { f.engine.stop(); f.store.close() }
        })
    }

    for (const phase of ['reserved', 'prepared'] as const) {
        for (const invoked of [false, true]) {
            it(`preserves post-reservation changes instead of truncating (${phase}, ${invoked ? 'newly invoked' : 'uninvoked scheduled'})`, async () => {
                const f = fixture(true)
                const db = (f.store as unknown as { db: Database }).db
                const invalidations: unknown[] = []
                const unsubscribe = f.engine.subscribe(event => { if (event.type === 'messages-invalidated') invalidations.push(event) })
                const snapshot = () => ({ rows: f.store.messages.getAllMessages(f.id), session: f.store.sessions.getSession(f.id),
                    epoch: f.store.messages.getMessageEpoch(f.id),
                    read: db.query('SELECT content_revision, read_revision, read_state_version, manual_unread FROM sessions WHERE id = ?').get(f.id),
                    lookup: db.query('SELECT * FROM message_content_search_lookup ORDER BY search_rowid').all(),
                    fts: db.query('SELECT rowid, * FROM message_content_search ORDER BY rowid').all(),
                    short: db.query('SELECT * FROM message_content_search_short ORDER BY gram, search_rowid').all() })
                let checkedRejection = false
                try {
                    ;(f.engine as any).rpcGateway.rewindConversation = async (_id: string, request: { opencodeRewind: OpenCodeRewindOperation }) => {
                        const operation = request.opencodeRewind
                        const hashes = { sourceHash: 'a'.repeat(64), prefixHash: 'b'.repeat(64) }
                        if (phase === 'prepared') f.engine.reportOpenCodeRewind(f.id, 'default', { operation, phase: 'prepared', ...hashes }, f.version())
                        const queued = f.store.messages.addMessage(f.id, { role: 'user', content: { type: 'text', text: 'post reservation input' } },
                            'new-input', Date.now() + (invoked ? -1 : 60_000))
                        if (invoked) f.store.messages.markMessagesInvoked(f.id, ['new-input'], Date.now())
                        const before = snapshot()
                        expect(() => f.engine.reportOpenCodeRewind(f.id, 'default', { operation,
                            phase: phase === 'reserved' ? 'prepared' : 'applied', ...hashes,
                            checkpoint: { sessionId: 'native', messageIds: ['u1', 'a1'], userMessageIds: ['u1'], localMessageIds: [] },
                            indexes: { one: 0 } }, f.version())).toThrow('OpenCode source transcript changed')
                        expect(snapshot()).toEqual(before)
                        expect((f.store.sessions.getSession(f.id)!.metadata as any).opencodeRewind.phase).toBe(phase)
                        expect(f.store.messages.getMessageById(f.id, queued.id)).not.toBeNull()
                        expect(invalidations).toEqual([])
                        checkedRejection = true
                        return { success: false, outcome: 'unknown', error: 'source changed' }
                    }
                    expect((await f.engine.rewindConversation(f.id, 'default', 'two')).type).toBe('error')
                    expect(checkedRejection).toBe(true)
                    const beforeAdmission = snapshot()
                    expect(f.engine.getDeliverableMessagesAfter(f.id, { afterSeq: 0, limit: 100, now: Date.now() + 120_000 })).toEqual([])
                    await expect(f.engine.sendMessage(f.id, { text: 'blocked input', localId: 'must-not-create' })).rejects.toThrow('in progress')
                    expect(snapshot()).toEqual(beforeAdmission)
                } finally { unsubscribe(); f.engine.stop(); f.store.close() }
            })
        }
    }

    it('preserves the native prefix when an earlier-inserted scheduled boundary is invoked after an ordinary turn', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        const sourceCheckpoint = { sessionId: 'native', messageIds: ['u1', 'a1', 'u2', 'a2'],
            userMessageIds: ['u1', 'u2'], localMessageIds: [] }
        const checkpoint = { ...sourceCheckpoint, messageIds: ['u1', 'a1'], userMessageIds: ['u1'] }
        const session = engine.getOrCreateSession('scheduled-rewind', { path: '/tmp/project', host: 'fixture', flavor: 'opencode',
            opencodeSessionId: 'native', opencodeWorkerId: 'worker', opencodeWorkerProcess: { workerId: 'worker', pid: 4321, startMarker: 'worker-generation' }, conversationHistoryIndexes: { one: 0, two: 1 },
            opencodeHistoryCheckpoint: sourceCheckpoint,
            capabilities: { conversationHistory: { rewindToMessage: true } } }, null, 'default')
        engine.handleSessionAlive({ sid: session.id, time: Date.now(), mode: 'remote' })
        const db = (store as unknown as { db: Database }).db
        const at = Date.now() - 10_000
        const version = () => store.sessions.getSession(session.id)!.metadataVersion
        const hashes = { sourceHash: 'a'.repeat(64), prefixHash: 'b'.repeat(64) }
        const invalidations: unknown[] = []
        let operation!: OpenCodeRewindOperation
        const unsubscribe = engine.subscribe(event => {
            if (event.type === 'messages-invalidated') invalidations.push({ inTransaction: db.inTransaction,
                phase: (store.sessions.getSession(session.id)!.metadata as any).opencodeRewind.phase,
                retained: store.messages.searchContentInSession('ordinaryprefix', 'default', session.id).total,
                removed: store.messages.searchContentInSession('scheduledsuffix', 'default', session.id).total })
        })
        try {
            const scheduled = store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'scheduledsuffix' } },
                'two', at + 3_000, at)
            const ordinary = store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'ordinaryprefix' } },
                'one', undefined, at + 1_000)
            store.messages.markMessagesInvoked(session.id, ['one'], at + 1_000)
            const ordinaryReply = store.messages.addMessage(session.id,
                { role: 'agent', content: { type: 'codex', data: { type: 'message', id: 'ordinary', message: 'ordinaryprefix' } } },
                undefined, undefined, at + 2_000)
            store.messages.markMessagesInvoked(session.id, ['two'], at + 3_000)
            const scheduledReply = store.messages.addMessage(session.id,
                { role: 'agent', content: { type: 'codex', data: { type: 'message', id: 'scheduled', message: 'scheduledsuffix' } } },
                undefined, undefined, at + 4_000)
            expect(scheduled.seq).toBeLessThan(ordinary.seq)
            expect(store.messages.getMessageById(session.id, scheduled.id)!.invokedAt).toBeGreaterThan(ordinaryReply.invokedAt!)
            const epoch = store.messages.getMessageEpoch(session.id)
            const lookups = db.query('SELECT * FROM message_content_search_lookup WHERE target_message_id IN (?, ?) ORDER BY search_rowid')
                .all(ordinary.id, ordinaryReply.id)
            ;(engine as any).rpcGateway.rewindConversation = async (_id: string, request: { opencodeRewind: OpenCodeRewindOperation }) => {
                operation = request.opencodeRewind
                engine.reportOpenCodeRewind(session.id, 'default', { operation, phase: 'prepared', ...hashes }, version())
                engine.reportOpenCodeRewind(session.id, 'default', { operation, phase: 'applied', ...hashes, checkpoint, indexes: { one: 0 } }, version())
                return { success: true, truncateFromLocalId: 'two' }
            }
            expect(await engine.rewindConversation(session.id, 'default', 'two')).toEqual({ type: 'success' })
            expect(operation.cutoffSeq).toBe(scheduled.seq)
            expect(store.messages.getAllMessages(session.id).map(row => row.id)).toEqual([ordinary.id, ordinaryReply.id])
            expect(store.messages.searchContentInSession('ordinaryprefix', 'default', session.id).total).toBe(2)
            expect(store.messages.searchContent('scheduledsuffix', 'default')).toEqual([])
            expect(store.messages.searchContentInSession('sc', 'default', session.id).matches).toEqual([])
            expect(db.query('SELECT * FROM message_content_search_lookup ORDER BY search_rowid').all()).toEqual(lookups)
            for (const row of [scheduled, scheduledReply]) {
                expect(store.messages.getMessageById(session.id, row.id)).toBeNull()
                expect(engine.getMessageContext(session.id, row.id)).toBeNull()
            }
            expect(engine.getMessageContext(session.id, ordinary.id)?.messages.map(row => row.id)).toEqual([ordinary.id, ordinaryReply.id])
            expect(store.sessions.getSession(session.id)!.metadata).toMatchObject({ opencodeHistoryCheckpoint: checkpoint,
                conversationHistoryIndexes: { one: 0 }, opencodeRewind: { phase: 'committed' } })
            expect(store.messages.getMessageEpoch(session.id)).toBe(epoch + 1)
            expect(invalidations).toEqual([{ inTransaction: false, phase: 'committed', retained: 2, removed: 0 }])
            const later = store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'afterrewind' } }, 'later')
            store.messages.markMessagesInvoked(session.id, ['later'], Date.now())
            const committedVersion = version()
            expect(engine.reportOpenCodeRewind(session.id, 'default', { operation, phase: 'applied', ...hashes,
                checkpoint, indexes: { one: 0 } }, 0).phase).toBe('committed')
            expect(store.messages.getMessageById(session.id, later.id)).not.toBeNull()
            expect(store.messages.getMessageEpoch(session.id)).toBe(epoch + 1)
            expect(version()).toBe(committedVersion)
            expect(invalidations).toHaveLength(1)
        } finally { unsubscribe(); engine.stop(); store.close() }
    })

    it('atomically removes only cutoff search rows before invalidation and preserves later rows on committed replay', async () => {
        const f = fixture(true)
        const rows = f.store.messages.getAllMessages(f.id)
        const db = (f.store as unknown as { db: Database }).db
        const invalidations: unknown[] = []
        const unsubscribe = f.engine.subscribe(event => {
            if (event.type === 'messages-invalidated') invalidations.push({
                inTransaction: db.inTransaction,
                phase: (f.store.sessions.getSession(f.id)!.metadata as any).opencodeRewind.phase,
                matches: f.store.messages.searchContent('removedsuffix', 'default')
            })
        })
        const checkpoint = { sessionId: 'native', messageIds: ['u1', 'a1'], userMessageIds: ['u1'], localMessageIds: [] }
        const hashes = { sourceHash: 'a'.repeat(64), prefixHash: 'b'.repeat(64) }
        let operation!: OpenCodeRewindOperation
        try {
            const prefixContext = f.engine.getMessageContext(f.id, rows[0]!.id)
            expect(prefixContext).not.toBeNull()
            expect(f.store.messages.searchContentInSession('removedsuffix', 'default', f.id).total).toBe(2)
            expect(f.store.messages.searchContentInSession('re', 'default', f.id).total).toBe(4)
            const prefixLookups = db.query('SELECT * FROM message_content_search_lookup WHERE target_message_id IN (?, ?) ORDER BY search_rowid')
                .all(rows[0]!.id, rows[1]!.id)
            const beforeRevision = f.store.sessions.getSession(f.id)!.contentRevision
            db.query(`UPDATE sessions SET manual_unread = 1, read_revision = (
                SELECT MAX(content_revision) FROM messages WHERE session_id = ? AND seq < 3
            ) WHERE id = ?`).run(f.id, f.id)
            const beforeRead = db.query('SELECT read_revision, content_revision, read_state_version FROM sessions WHERE id = ?')
                .get(f.id) as { read_revision: number; content_revision: number; read_state_version: number }
            expect(beforeRead.read_revision).toBeLessThan(beforeRead.content_revision)
            ;(f.engine as any).rpcGateway.rewindConversation = async (_id: string, request: { opencodeRewind: OpenCodeRewindOperation }) => {
                operation = request.opencodeRewind
                f.engine.reportOpenCodeRewind(f.id, 'default', { operation, phase: 'prepared', ...hashes }, f.version())
                f.engine.reportOpenCodeRewind(f.id, 'default', { operation, phase: 'applied', ...hashes, checkpoint, indexes: { one: 0 } }, f.version())
                return { success: true, truncateFromLocalId: 'two' }
            }
            expect(await f.engine.rewindConversation(f.id, 'default', 'two')).toEqual({ type: 'success' })
            expect(f.store.messages.getAllMessages(f.id).map(row => row.id)).toEqual(rows.slice(0, 2).map(row => row.id))
            expect(f.store.messages.searchContent('removedsuffix', 'default')).toEqual([])
            expect(f.store.messages.searchContentInSession('removedsuffix', 'default', f.id)).toMatchObject({ total: 0, matches: [] })
            expect(f.store.messages.searchContentInSession('re', 'default', f.id).matches.map(match => match.messageId).sort())
                .toEqual(rows.slice(0, 2).map(row => row.id).sort())
            expect(f.store.messages.searchContent('retainedprefix', 'default')).toHaveLength(1)
            expect(f.store.messages.searchContentInSession('retainedprefix', 'default', f.id).total).toBe(2)
            for (const row of rows.slice(2)) {
                expect(f.store.messages.getMessageById(f.id, row.id)).toBeNull()
                expect(f.engine.getMessageContext(f.id, row.id)).toBeNull()
                expect(db.query('SELECT * FROM message_content_search_lookup WHERE target_message_id = ? OR message_id = ?').all(row.id, row.id)).toEqual([])
            }
            expect(db.query('SELECT * FROM message_content_search_lookup ORDER BY search_rowid').all()).toEqual(prefixLookups)
            expect(db.query('SELECT * FROM message_content_search_short WHERE search_rowid NOT IN (SELECT search_rowid FROM message_content_search_lookup)').all()).toEqual([])
            expect(db.query('SELECT rowid FROM message_content_search WHERE rowid NOT IN (SELECT search_rowid FROM message_content_search_lookup)').all()).toEqual([])
            expect(f.engine.getMessageContext(f.id, rows[0]!.id)?.messages.map(row => row.id)).toEqual(rows.slice(0, 2).map(row => row.id))
            expect(f.store.messages.getMessageEpoch(f.id)).toBe(1)
            expect(f.store.sessions.getSession(f.id)!.contentRevision).toBe(beforeRevision)
            expect(db.query('SELECT read_revision, content_revision, read_state_version, manual_unread FROM sessions WHERE id = ?').get(f.id))
                .toEqual({ read_revision: beforeRead.content_revision, content_revision: beforeRead.content_revision,
                    read_state_version: beforeRead.read_state_version + 1, manual_unread: 1 })
            expect(invalidations).toEqual([{ inTransaction: false, phase: 'committed', matches: [] }])

            const later = f.store.messages.addMessage(f.id, { role: 'user', content: { type: 'text', text: 'latersearch' } }, 'later')
            f.store.messages.markMessagesInvoked(f.id, ['later'], Date.now())
            expect(later.seq).toBe(operation.cutoffSeq)
            const beforeReplay = f.store.messages.searchContentInSession('latersearch', 'default', f.id)
            const metadataVersion = f.version()
            const result = f.engine.reportOpenCodeRewind(f.id, 'default', { operation, phase: 'applied', ...hashes, checkpoint, indexes: { one: 0 } }, 0)
            expect(result.phase).toBe('committed')
            expect(f.store.messages.getMessageById(f.id, later.id)).not.toBeNull()
            expect(f.store.messages.searchContentInSession('latersearch', 'default', f.id)).toEqual(beforeReplay)
            expect(beforeReplay.matches[0]?.messageId).toBe(later.id)
            expect(f.engine.getMessageContext(f.id, later.id)?.targetMessageId).toBe(later.id)
            expect(f.store.messages.getMessageEpoch(f.id)).toBe(1)
            expect(f.version()).toBe(metadataVersion)
            expect(invalidations).toHaveLength(1)
        } finally { unsubscribe(); f.engine.stop(); f.store.close() }
    })

    for (const failureAt of ['metadata CAS', 'search cleanup'] as const) {
        it(`rolls back transcript, every search table and read state when ${failureAt} fails`, async () => {
            const f = fixture(true)
            const db = (f.store as unknown as { db: Database }).db
            const invalidations: unknown[] = []
            let checkedRollback = false
            const unsubscribe = f.engine.subscribe(event => { if (event.type === 'messages-invalidated') invalidations.push(event) })
            const snapshot = () => ({
                rows: f.store.messages.getAllMessages(f.id),
                epoch: f.store.messages.getMessageEpoch(f.id),
                readState: db.query('SELECT content_revision, read_revision, read_state_version, manual_unread FROM sessions WHERE id = ?').get(f.id),
                fts: db.query('SELECT rowid, * FROM message_content_search ORDER BY rowid').all(),
                lookup: db.query('SELECT * FROM message_content_search_lookup ORDER BY search_rowid').all(),
                short: db.query('SELECT * FROM message_content_search_short ORDER BY gram, search_rowid').all(),
                global: f.store.messages.searchContent('removedsuffix', 'default'),
                inSession: f.store.messages.searchContentInSession('removedsuffix', 'default', f.id),
                shortSearch: f.store.messages.searchContentInSession('re', 'default', f.id)
            })
            try {
                ;(f.engine as any).rpcGateway.rewindConversation = async (_id: string, request: { opencodeRewind: OpenCodeRewindOperation }) => {
                    const operation = request.opencodeRewind
                    const hashes = { sourceHash: 'a'.repeat(64), prefixHash: 'b'.repeat(64) }
                    f.engine.reportOpenCodeRewind(f.id, 'default', { operation, phase: 'prepared', ...hashes }, f.version())
                    const before = snapshot()
                    const failure = failureAt === 'metadata CAS'
                        ? spyOn(f.store.sessions, 'updateSessionMetadata').mockReturnValue({ result: 'error' }) : null
                    if (failureAt === 'search cleanup') db.exec(`
                        CREATE TRIGGER fail_rewind_search_cleanup BEFORE DELETE ON message_content_search_lookup
                        BEGIN SELECT RAISE(ABORT, 'forced search cleanup failure'); END;
                    `)
                    try {
                        expect(() => f.engine.reportOpenCodeRewind(f.id, 'default', { operation, phase: 'applied', ...hashes,
                            checkpoint: { sessionId: 'native', messageIds: ['u1', 'a1'], userMessageIds: ['u1'], localMessageIds: [] },
                            indexes: { one: 0 } }, f.version())).toThrow(failureAt === 'metadata CAS' ? 'CAS failed' : 'forced search cleanup failure')
                    } finally { failure?.mockRestore() }
                    expect(snapshot()).toEqual(before)
                    expect((f.store.sessions.getSession(f.id)!.metadata as any).opencodeRewind.phase).toBe('prepared')
                    expect(invalidations).toEqual([])
                    checkedRollback = true
                    return { success: false, outcome: 'unknown', error: failureAt }
                }
                expect((await f.engine.rewindConversation(f.id, 'default', 'two')).type).toBe('error')
                expect(checkedRollback).toBe(true)
                expect(f.store.messages.getAllMessages(f.id)).toHaveLength(4)
                expect(f.store.messages.searchContentInSession('removedsuffix', 'default', f.id).total).toBe(2)
            } finally { unsubscribe(); f.engine.stop(); f.store.close() }
        })
    }

    for (const rollback of [false, true]) {
        it(`invalidates injected-turn cache for the exact cutoff${rollback ? ' and lazily restores it after rollback' : ''}`, () => {
            const store = new Store(':memory:')
            const session = store.sessions.getOrCreateSession('rewind-cache', { path: '/tmp/project' }, null, 'default')
            const db = (store as unknown as { db: Database }).db
            const injected = (uuid: string) => ({ role: 'agent', content: { type: 'output', data: {
                type: 'user', uuid, message: { content: '<system-reminder>injected</system-reminder>' }
            } } })
            const sentinel = (parentUuid: string) => ({ role: 'agent', content: { type: 'output', data: {
                type: 'assistant', parentUuid, message: { content: [{ type: 'text', text: 'No response requested.' }] }
            } } })
            try {
                store.messages.addMessage(session.id, injected('retained-injected'))
                store.messages.addMessage(session.id, sentinel('retained-injected'))
                const cutoff = store.messages.addMessage(session.id, injected('removed-injected'))
                store.messages.addMessage(session.id, sentinel('removed-injected'))
                expect(store.messages.searchContent('No response requested', 'default')).toEqual([])
                if (rollback) {
                    expect(() => store.runInTransaction(() => {
                        store.messages.truncateOpenCodeRewind(session.id, cutoff.seq, cutoff.id)
                        throw new Error('rollback cache cleanup')
                    })).toThrow('rollback cache cleanup')
                    expect(store.messages.getAllMessages(session.id)).toHaveLength(4)
                    expect(store.messages.getMessageEpoch(session.id)).toBe(0)
                } else store.messages.truncateOpenCodeRewind(session.id, cutoff.seq, cutoff.id)
                store.messages.addMessage(session.id, sentinel('retained-injected'))
                const removedParentReply = store.messages.addMessage(session.id, sentinel('removed-injected'))
                const matches = store.messages.searchContentInSession('No response requested', 'default', session.id)
                expect(matches.matches.map(match => match.messageId)).toEqual(rollback ? [] : [removedParentReply.id])
                expect(matches.total).toBe(rollback ? 0 : 1)
                expect(db.inTransaction).toBe(false)
            } finally { store.close() }
        })
    }

    it('reserves before RPC and atomically commits exact cutoff, metadata and epoch; replay cannot delete a new turn', async () => {
        const f = fixture(); let operation!: OpenCodeRewindOperation
        const checkpoint = { sessionId: 'native', messageIds: ['u1', 'a1'], userMessageIds: ['u1'], localMessageIds: [] }
        const hashes = { sourceHash: 'a'.repeat(64), prefixHash: 'b'.repeat(64) }
        try {
            ;(f.engine as any).rpcGateway.rewindConversation = async (_id: string, request: { opencodeRewind: OpenCodeRewindOperation }) => {
                operation = request.opencodeRewind
                expect((f.store.sessions.getSession(f.id)!.metadata as any).opencodeRewind.operationId).toBe(operation.operationId)
                f.engine.reportOpenCodeRewind(f.id, 'default', { operation, phase: 'prepared', ...hashes }, f.version())
                f.engine.reportOpenCodeRewind(f.id, 'default', { operation, phase: 'applied', ...hashes, checkpoint, indexes: { one: 0 } }, f.version())
                return { success: true, truncateFromLocalId: 'two' }
            }
            expect(await f.engine.rewindConversation(f.id, 'default', 'two')).toEqual({ type: 'success' })
            expect(f.store.messages.getAllMessages(f.id)).toHaveLength(2)
            const epoch = f.store.messages.getMessageEpoch(f.id)
            expect(epoch).toBe(1)
            f.store.messages.addMessage(f.id, { role: 'user', content: 'new turn' }, 'later')
            const replay = f.engine.reportOpenCodeRewind(f.id, 'default', { operation, phase: 'applied', ...hashes, checkpoint, indexes: { one: 0 } }, 0)
            expect(replay.phase).toBe('committed')
            expect(f.store.messages.getAllMessages(f.id).at(-1)?.localId).toBe('later')
            expect(f.store.messages.getMessageEpoch(f.id)).toBe(epoch)
        } finally { f.engine.stop() }
    })

    it('commits a backfilled pair with its native message: retained pair kept whole, dropped pair deleted whole', async () => {
        const f = fixture()
        let operation!: OpenCodeRewindOperation
        const hashes = { sourceHash: 'a'.repeat(64), prefixHash: 'b'.repeat(64) }
        const backfillContent = (kind: 'call' | 'result', nativeMessageId: string) => ({
            role: 'agent',
            content: { type: 'backfill', kind, nativeMessageId },
            meta: { sentFrom: 'cli', isBackfilledToolCall: true, nativeMessageId }
        })
        try {
            // The boundary row is the `two` user message; its invoked time is
            // the positional cut. The dropped pair sits wholly before it and
            // the retained pair wholly after it, so only the native message id
            // can decide each pair's fate.
            const boundaryRow = f.store.messages.getAllMessages(f.id).find(message => message.localId === 'two')!
            const boundaryAt = boundaryRow.invokedAt!
            const dropped = f.store.messages.addBackfilledToolCallPair(
                f.id,
                { content: backfillContent('call', 'a2'), localId: 'opencode-backfill:bounce-dropped:call', createdAt: boundaryAt - 2_000 },
                { content: backfillContent('result', 'a2'), localId: 'opencode-backfill:bounce-dropped:result', createdAt: boundaryAt - 1_000 }
            )
            const retained = f.store.messages.addBackfilledToolCallPair(
                f.id,
                { content: backfillContent('call', 'a1'), localId: 'opencode-backfill:bounce-retained:call', createdAt: boundaryAt + 1_000 },
                { content: backfillContent('result', 'a1'), localId: 'opencode-backfill:bounce-retained:result', createdAt: boundaryAt + 2_000 }
            )
            ;(f.engine as any).rpcGateway.rewindConversation = async (_id: string, request: { opencodeRewind: OpenCodeRewindOperation }) => {
                operation = request.opencodeRewind
                const clearedCheckpoint = { sessionId: 'native', messageIds: ['u1', 'a1'], userMessageIds: ['u1'], localMessageIds: [] }
                f.engine.reportOpenCodeRewind(f.id, 'default', { operation, phase: 'prepared', ...hashes }, f.version())
                f.engine.reportOpenCodeRewind(f.id, 'default', { operation, phase: 'applied', ...hashes, checkpoint: clearedCheckpoint, indexes: { one: 0 } }, f.version())
                return { success: true, truncateFromLocalId: 'two' }
            }
            expect(await f.engine.rewindConversation(f.id, 'default', 'two')).toEqual({ type: 'success' })
            const remaining = new Set(f.store.messages.getAllMessages(f.id).map(message => message.id))
            expect(remaining.has(dropped.call.id)).toBe(false)
            expect(remaining.has(dropped.result.id)).toBe(false)
            expect(remaining.has(retained.call.id)).toBe(true)
            expect(remaining.has(retained.result.id)).toBe(true)
        } finally { f.engine.stop(); f.store.close() }
    })

    it('rewind preview matches the committed rewind for a straddling backfilled pair', async () => {
        const f = fixture()
        let operation!: OpenCodeRewindOperation
        const hashes = { sourceHash: 'a'.repeat(64), prefixHash: 'b'.repeat(64) }
        const backfillContent = (kind: 'call' | 'result', nativeMessageId: string) => ({
            role: 'agent',
            content: { type: 'backfill', kind, nativeMessageId },
            meta: { sentFrom: 'cli', isBackfilledToolCall: true, nativeMessageId }
        })
        try {
            const boundaryRow = f.store.messages.getAllMessages(f.id).find(message => message.localId === 'two')!
            const boundaryAt = boundaryRow.invokedAt!
            // Retained pair (native a1) straddles the cut: call before, result after.
            const straddling = f.store.messages.addBackfilledToolCallPair(
                f.id,
                { content: backfillContent('call', 'a1'), localId: 'opencode-backfill:straddle-retained:call', createdAt: boundaryAt - 1_000 },
                { content: backfillContent('result', 'a1'), localId: 'opencode-backfill:straddle-retained:result', createdAt: boundaryAt + 1_000 }
            )
            const preview = await (f.engine as any).forkPreview(f.id, 'default', 'rewind', 'two')
            expect(preview.type).toBe('success')
            if (preview.type !== 'success') throw new Error(preview.message)

            ;(f.engine as any).rpcGateway.rewindConversation = async (_id: string, request: { opencodeRewind: OpenCodeRewindOperation }) => {
                operation = request.opencodeRewind
                const clearedCheckpoint = { sessionId: 'native', messageIds: ['u1', 'a1'], userMessageIds: ['u1'], localMessageIds: [] }
                f.engine.reportOpenCodeRewind(f.id, 'default', { operation, phase: 'prepared', ...hashes }, f.version())
                f.engine.reportOpenCodeRewind(f.id, 'default', { operation, phase: 'applied', ...hashes, checkpoint: clearedCheckpoint, indexes: { one: 0 } }, f.version())
                return { success: true, truncateFromLocalId: 'two' }
            }
            expect(await f.engine.rewindConversation(f.id, 'default', 'two')).toEqual({ type: 'success' })
            const remainingIds = f.store.messages.getAllMessages(f.id).map(message => message.id)
            const keptTailIds = preview.preview.keptTail.map((row: { id: string }) => row.id)
            expect(remainingIds).toContain(straddling.call.id)
            expect(remainingIds).toContain(straddling.result.id)
            expect(preview.preview.counts).toEqual({ kept: remainingIds.length, excluded: 6 - remainingIds.length })
            expect([...keptTailIds].sort()).toEqual([...remainingIds].sort())
            expect(preview.preview.excluded[0]?.localId).toBe('two')
        } finally { f.engine.stop(); f.store.close() }
    })

    it('keeps a fork-copied backfilled pair whose native id the child checkpoint does not know', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        // A fork child: OpenCode re-id'd the history, so the child's own
        // checkpoint knows only its own ids, while the copied pair still
        // carries the source session's native message id ('a2').
        const child = engine.getOrCreateSession('fork-child', { path: '/tmp/project', host: 'fixture', flavor: 'opencode',
            opencodeSessionId: 'child-native', opencodeWorkerId: 'worker', opencodeWorkerProcess: { workerId: 'worker', pid: 4321, startMarker: 'worker-generation' }, conversationHistoryIndexes: { one: 0, two: 1 },
            opencodeHistoryCheckpoint: { sessionId: 'child-native', messageIds: ['cu1', 'ca1', 'cu2'], userMessageIds: ['cu1', 'cu2'], localMessageIds: [] },
            capabilities: { conversationHistory: { rewindToMessage: true } } }, null, 'default')
        engine.handleSessionAlive({ sid: child.id, time: Date.now(), mode: 'remote' })
        for (const [role, localId] of [
            ['user', 'one'], ['agent', undefined], ['user', 'two'], ['agent', undefined]
        ] as const) {
            store.messages.addMessage(child.id, { role, content: 'synthetic' }, localId)
            if (localId) store.messages.markMessagesInvoked(child.id, [localId], Date.now())
        }
        const backfillContent = (kind: 'call' | 'result', nativeMessageId: string) => ({
            role: 'agent',
            content: { type: 'backfill', kind, nativeMessageId },
            meta: { sentFrom: 'cli', isBackfilledToolCall: true, nativeMessageId }
        })
        const version = () => store.sessions.getSession(child.id)!.metadataVersion
        let operation!: OpenCodeRewindOperation
        const hashes = { sourceHash: 'a'.repeat(64), prefixHash: 'b'.repeat(64) }
        try {
            // The copied pair lies wholly before the boundary, so only the
            // checkpoint can decide its fate.
            const boundaryRow = store.messages.getAllMessages(child.id).find(message => message.localId === 'two')!
            const copied = store.messages.addBackfilledToolCallPair(
                child.id,
                { content: backfillContent('call', 'a2'), localId: 'opencode-backfill:fork-copied:call', createdAt: boundaryRow.invokedAt! - 2_000 },
                { content: backfillContent('result', 'a2'), localId: 'opencode-backfill:fork-copied:result', createdAt: boundaryRow.invokedAt! - 1_000 }
            )
            ;(engine as any).rpcGateway.rewindConversation = async (_id: string, request: { opencodeRewind: OpenCodeRewindOperation }) => {
                operation = request.opencodeRewind
                const retainedCheckpoint = { sessionId: 'child-native', messageIds: ['cu1', 'ca1'], userMessageIds: ['cu1'], localMessageIds: [] }
                engine.reportOpenCodeRewind(child.id, 'default', { operation, phase: 'prepared', ...hashes }, version())
                engine.reportOpenCodeRewind(child.id, 'default', { operation, phase: 'applied', ...hashes, checkpoint: retainedCheckpoint, indexes: { one: 0 } }, version())
                return { success: true, truncateFromLocalId: 'two' }
            }
            expect(await engine.rewindConversation(child.id, 'default', 'two')).toEqual({ type: 'success' })
            const remaining = new Set(store.messages.getAllMessages(child.id).map(message => message.id))
            expect(remaining.has(copied.call.id)).toBe(true)
            expect(remaining.has(copied.result.id)).toBe(true)
        } finally { engine.stop(); store.close() }
    })

    it('preserves both histories on output/epoch change instead of applying a stale cutoff', async () => {
        const f = fixture()
        try {
            ;(f.engine as any).rpcGateway.rewindConversation = async (_id: string, request: { opencodeRewind: OpenCodeRewindOperation }) => {
                const operation = request.opencodeRewind
                const hashes = { sourceHash: 'a'.repeat(64), prefixHash: 'b'.repeat(64) }
                f.engine.reportOpenCodeRewind(f.id, 'default', { operation, phase: 'prepared', ...hashes }, f.version())
                f.store.messages.addMessage(f.id, { role: 'agent', content: 'late peer output' })
                expect(() => f.engine.reportOpenCodeRewind(f.id, 'default', { operation, phase: 'applied', ...hashes,
                    checkpoint: { sessionId: 'native', messageIds: ['u1', 'a1'], userMessageIds: ['u1'], localMessageIds: [] }, indexes: { one: 0 } }, f.version())).toThrow()
                return { success: false, outcome: 'unknown', error: 'conflict' }
            }
            expect((await f.engine.rewindConversation(f.id, 'default', 'two')).type).toBe('error')
            expect(f.store.messages.getAllMessages(f.id)).toHaveLength(5)
            expect(f.store.messages.getMessageEpoch(f.id)).toBe(0)
            await expect(f.engine.sendMessage(f.id, { text: 'do not admit', localId: 'blocked' })).rejects.toThrow()
        } finally { f.engine.stop() }
    })

    it('retains durable admission locks after Hub reconstruction, independent of the volatile history set', async () => {
        const f = fixture(); let restarted: SyncEngine | undefined
        try {
            ;(f.engine as any).rpcGateway.rewindConversation = async (_id: string, request: { opencodeRewind: OpenCodeRewindOperation }) => {
                f.engine.reportOpenCodeRewind(f.id, 'default', { operation: request.opencodeRewind, phase: 'unknown' }, f.version())
                throw new Error('CLI disconnected')
            }
            expect((await f.engine.rewindConversation(f.id, 'default', 'two')).type).toBe('error')
            f.engine.stop()
            restarted = new SyncEngine(f.store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
            expect(restarted.getDeliverableMessagesAfter(f.id, { afterSeq: 0, limit: 100, now: Date.now() })).toEqual([])
            await expect(restarted.sendMessage(f.id, { text: 'blocked' })).rejects.toThrow('in progress')
            await expect(restarted.applySessionConfig(f.id, { model: 'blocked-model' })).rejects.toThrow('reconciliation')
            await expect(restarted.switchSession(f.id, 'local')).rejects.toThrow('reconciliation')
            expect(f.store.messages.getAllMessages(f.id)).toHaveLength(4)
        } finally { restarted?.stop(); f.engine.stop() }
    })

    it('rolls back deletion/epoch when metadata CAS fails and emits no premature invalidation', async () => {
        const f = fixture(); const invalidations: unknown[] = []
        const unsubscribe = f.engine.subscribe(event => { if (event.type === 'messages-invalidated') invalidations.push(event) })
        try {
            ;(f.engine as any).rpcGateway.rewindConversation = async (_id: string, request: { opencodeRewind: OpenCodeRewindOperation }) => {
                const operation = request.opencodeRewind; const hashes = { sourceHash: 'a'.repeat(64), prefixHash: 'b'.repeat(64) }
                f.engine.reportOpenCodeRewind(f.id, 'default', { operation, phase: 'prepared', ...hashes }, f.version())
                const failure = spyOn(f.store.sessions, 'updateSessionMetadata').mockReturnValue({ result: 'error' })
                try {
                    expect(() => f.engine.reportOpenCodeRewind(f.id, 'default', { operation, phase: 'applied', ...hashes,
                        checkpoint: { sessionId: 'native', messageIds: ['u1', 'a1'], userMessageIds: ['u1'], localMessageIds: [] }, indexes: { one: 0 } }, f.version())).toThrow('CAS failed')
                } finally { failure.mockRestore() }
                return { success: false, outcome: 'unknown', error: 'CAS failed' }
            }
            await f.engine.rewindConversation(f.id, 'default', 'two')
            expect(f.store.messages.getAllMessages(f.id)).toHaveLength(4)
            expect(f.store.messages.getMessageEpoch(f.id)).toBe(0)
            expect(invalidations).toHaveLength(0)
        } finally { unsubscribe(); f.engine.stop() }
    })

    it('rejects namespace, operation identity and current-version mismatches before native completion', async () => {
        const f = fixture()
        try {
            ;(f.engine as any).rpcGateway.rewindConversation = async (_id: string, request: { opencodeRewind: OpenCodeRewindOperation }) => {
                const operation = request.opencodeRewind; const hashes = { sourceHash: 'a'.repeat(64), prefixHash: 'b'.repeat(64) }
                expect(() => f.engine.reportOpenCodeRewind(f.id, 'other-namespace', { operation, phase: 'prepared', ...hashes }, f.version())).toThrow('access denied')
                expect(() => f.engine.reportOpenCodeRewind(f.id, 'default', { operation: { ...operation, cutoffSeq: 1 }, phase: 'prepared', ...hashes }, f.version())).toThrow('mismatch')
                expect(() => f.engine.reportOpenCodeRewind(f.id, 'default', { operation, phase: 'prepared', ...hashes }, f.version() - 1)).toThrow('version changed')
                return { success: false, outcome: 'unknown', error: 'pending' }
            }
            await f.engine.rewindConversation(f.id, 'default', 'two')
            expect(f.store.messages.getAllMessages(f.id)).toHaveLength(4)
        } finally { f.engine.stop() }
    })
})

describe('OpenCode rewind transcript hash survives a hub upgrade (#1717 cold-review round 21)', () => {
    // A reservation hashes `getAllMessages` output at reservation time, then
    // the hub re-hashes it to verify nothing changed before applying a native
    // report. `sweptAt` / `receivedAt` / `agentDelivered` are new in this PR:
    // migrated-but-unchanged rows emit them as `null`, which a hub running
    // the pre-upgrade code never did. Hashing the raw `StoredMessage` object
    // therefore changes the hash for a transcript that is, in every way that
    // matters, identical — stranding any reservation written before the
    // upgrade.
    const baseMessage = {
        id: 'm1',
        sessionId: 's1',
        content: { type: 'text', text: 'hello' },
        createdAt: 1_700_000_000_000,
        seq: 1,
        localId: 'local-1',
        invokedAt: 1_700_000_000_500,
        scheduledAt: null
    }

    it('is unaffected by fields a pre-upgrade hub never wrote', () => {
        const preUpgrade = [{ ...baseMessage }]
        const postUpgradeUnchangedRow = [{ ...baseMessage, sweptAt: null, receivedAt: null, agentDelivered: null }]

        expect(hashOpenCodeRewindTranscript(postUpgradeUnchangedRow))
            .toBe(hashOpenCodeRewindTranscript(preUpgrade))
    })

    it('still changes when a field the old hash already covered changes', () => {
        // Proves the projection is not accidentally hashing nothing: a real
        // content edit must still be caught.
        const original = [{ ...baseMessage }]
        const edited = [{ ...baseMessage, content: { type: 'text', text: 'edited' } }]

        expect(hashOpenCodeRewindTranscript(edited))
            .not.toBe(hashOpenCodeRewindTranscript(original))
    })

    // Cold-review round 22: the test above hashes BOTH sides through
    // `hashOpenCodeRewindTranscript`, so it cannot see a drift between the
    // helper and what the PRE-#1717 hub actually hashed — a key-order or
    // null-vs-omitted difference changes the string either way and the test
    // still passes, because the base serializer never appears in the
    // experiment. A migration-boundary compatibility claim needs an artifact
    // produced independently of the code under test: this hardcodes the
    // exact bytes `toStoredMessage`'s pre-#1717 shape would have produced
    // (`id, sessionId, content, createdAt, seq, localId, invokedAt,
    // scheduledAt` — no `contentRevision` for a plain row, no trailing
    // `deliveryState`/`deliveryPending` for an ordinary queued message) and
    // hashes THAT directly, the way the old hub's own `JSON.stringify` did.
    it('matches the hash a pre-upgrade hub would have written for this reservation', () => {
        const preUpgradeSerializedShape = {
            id: baseMessage.id,
            sessionId: baseMessage.sessionId,
            content: baseMessage.content,
            createdAt: baseMessage.createdAt,
            seq: baseMessage.seq,
            localId: baseMessage.localId,
            invokedAt: baseMessage.invokedAt,
            scheduledAt: baseMessage.scheduledAt
        }
        const preUpgradeHash = createHash('sha256')
            .update(JSON.stringify([preUpgradeSerializedShape]))
            .digest('hex')

        const migratedRow = [{ ...baseMessage, sweptAt: null, receivedAt: null, agentDelivered: null }]

        expect(hashOpenCodeRewindTranscript(migratedRow)).toBe(preUpgradeHash)
    })

    it('matches the pre-upgrade hash for the conditionally-present fields too', () => {
        // Same independent-artifact discipline, exercising the three fields
        // `toStoredMessage` only includes when they apply: `contentRevision`
        // must be OMITTED, not nulled, when it is the default (0); same for
        // `deliveryState` / `deliveryPending` on an ordinary queued message.
        const preUpgradeSerializedShape = {
            id: baseMessage.id,
            sessionId: baseMessage.sessionId,
            content: baseMessage.content,
            createdAt: baseMessage.createdAt,
            seq: baseMessage.seq,
            localId: baseMessage.localId,
            invokedAt: baseMessage.invokedAt,
            scheduledAt: baseMessage.scheduledAt
            // No contentRevision / deliveryState / deliveryPending keys at all.
        }
        const preUpgradeHash = createHash('sha256')
            .update(JSON.stringify([preUpgradeSerializedShape]))
            .digest('hex')

        const migratedRowWithDefaults = [{
            ...baseMessage,
            sweptAt: null,
            receivedAt: null,
            agentDelivered: null,
            contentRevision: undefined,
            deliveryState: undefined,
            deliveryPending: undefined
        }]

        expect(hashOpenCodeRewindTranscript(migratedRowWithDefaults)).toBe(preUpgradeHash)
    })
})
