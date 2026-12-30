import { describe, expect, it } from 'bun:test'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { SyncEngine } from './syncEngine'

function createEngine(store?: Store): SyncEngine {
    const engine = new SyncEngine(
        store ?? new Store(':memory:'),
        {} as never,
        new RpcRegistry(),
        { broadcast() {} } as never
    )
    engine.stop()
    return engine
}

// session-alive has no schema validation at the socket boundary (unlike
// update-metadata/update-state's safeParse), so these enum-typed keepalive
// fields are TypeScript types, not runtime guarantees. Each has a
// corresponding `preferred*` field in the strict Metadata schema; an
// unsupported value would otherwise persist and a later strict re-parse of
// the whole Metadata object would reject it entirely, losing path and
// native/session id. Same shape as the already-fixed museaiMode case
// (museaiModeValidation.test.ts).
describe('session-alive enum validation (siblings of museaiMode)', () => {
    it('ignores an unsupported copilotAgentMode from a keepalive instead of persisting it', () => {
        const store = new Store(':memory:')
        const engine = createEngine(store)

        const session = engine.getOrCreateSession(
            'copilot-mode-invalid',
            { path: '/tmp/project', host: 'localhost', flavor: 'copilot' },
            { requests: {}, completedRequests: {} },
            'default'
        )

        engine.handleSessionAlive({
            sid: session.id,
            time: Date.now(),
            copilotAgentMode: 'not-a-real-mode' as never
        })

        const reloaded = engine.getSession(session.id)
        expect(reloaded?.copilotAgentMode).toBeUndefined()
        expect(reloaded?.metadata?.preferredCopilotAgentMode).toBeUndefined()
    })

    it('still accepts a valid copilotAgentMode from a keepalive', () => {
        const store = new Store(':memory:')
        const engine = createEngine(store)

        const session = engine.getOrCreateSession(
            'copilot-mode-valid',
            { path: '/tmp/project', host: 'localhost', flavor: 'copilot' },
            { requests: {}, completedRequests: {} },
            'default'
        )

        engine.handleSessionAlive({
            sid: session.id,
            time: Date.now(),
            copilotAgentMode: 'plan'
        })

        const reloaded = engine.getSession(session.id)
        expect(reloaded?.copilotAgentMode).toBe('plan')
        expect(reloaded?.metadata?.preferredCopilotAgentMode).toBe('plan')
    })

    it('ignores an unsupported permissionMode from a keepalive instead of persisting it', () => {
        const store = new Store(':memory:')
        const engine = createEngine(store)

        const session = engine.getOrCreateSession(
            'permission-mode-invalid',
            { path: '/tmp/project', host: 'localhost', flavor: 'claude' },
            { requests: {}, completedRequests: {} },
            'default'
        )

        engine.handleSessionAlive({
            sid: session.id,
            time: Date.now(),
            permissionMode: 'not-a-real-mode' as never
        })

        const reloaded = engine.getSession(session.id)
        expect(reloaded?.permissionMode).toBeUndefined()
        expect(reloaded?.metadata?.preferredPermissionMode).toBeUndefined()
    })

    it('still accepts a valid permissionMode from a keepalive', () => {
        const store = new Store(':memory:')
        const engine = createEngine(store)

        const session = engine.getOrCreateSession(
            'permission-mode-valid',
            { path: '/tmp/project', host: 'localhost', flavor: 'claude' },
            { requests: {}, completedRequests: {} },
            'default'
        )

        engine.handleSessionAlive({
            sid: session.id,
            time: Date.now(),
            permissionMode: 'bypassPermissions'
        })

        const reloaded = engine.getSession(session.id)
        expect(reloaded?.permissionMode).toBe('bypassPermissions')
        expect(reloaded?.metadata?.preferredPermissionMode).toBe('bypassPermissions')
    })
})
