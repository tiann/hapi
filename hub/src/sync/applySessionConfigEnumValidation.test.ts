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

// applySessionConfig's active-session branch (SyncEngine) feeds `applied`
// straight from the runner's own RPC reply into SessionCache.applySessionConfig
// with no independent validation — unlike the inactive-session branch
// (exercised here), which gets its config straight from an already-validated
// REST route. An outdated or buggy runner echoing an unsupported value would
// otherwise persist it, same shape as the session-alive keepalive case
// (sessionAliveEnumValidation.test.ts), but with a return path to signal
// failure instead of silently ignoring it.
describe('applySessionConfig enum validation', () => {
    it('rejects an unsupported museaiMode instead of persisting it', async () => {
        const store = new Store(':memory:')
        const engine = createEngine(store)

        const session = engine.getOrCreateSession(
            'apply-config-museai-invalid',
            { path: '/tmp/project', host: 'localhost', flavor: 'museai' },
            { requests: {}, completedRequests: {} },
            'default'
        )

        await expect(engine.applySessionConfig(session.id, { museaiMode: 'not-a-real-mode' as never }))
            .rejects.toThrow('Invalid Muse.ai mode')

        const reloaded = engine.getSession(session.id)
        expect(reloaded?.museaiMode).toBe('cloud_muse')
    })

    it('rejects an unsupported copilotAgentMode instead of persisting it', async () => {
        const store = new Store(':memory:')
        const engine = createEngine(store)

        const session = engine.getOrCreateSession(
            'apply-config-copilot-invalid',
            { path: '/tmp/project', host: 'localhost', flavor: 'copilot' },
            { requests: {}, completedRequests: {} },
            'default'
        )

        await expect(engine.applySessionConfig(session.id, { copilotAgentMode: 'not-a-real-mode' as never }))
            .rejects.toThrow('Invalid Copilot agent mode')

        const reloaded = engine.getSession(session.id)
        expect(reloaded?.copilotAgentMode).toBeUndefined()
    })

    it('rejects an unsupported permissionMode instead of persisting it', async () => {
        const store = new Store(':memory:')
        const engine = createEngine(store)

        const session = engine.getOrCreateSession(
            'apply-config-permission-invalid',
            { path: '/tmp/project', host: 'localhost', flavor: 'claude' },
            { requests: {}, completedRequests: {} },
            'default'
        )

        await expect(engine.applySessionConfig(session.id, { permissionMode: 'not-a-real-mode' as never }))
            .rejects.toThrow('Invalid permission mode')

        const reloaded = engine.getSession(session.id)
        expect(reloaded?.permissionMode).toBeUndefined()
    })

    it('leaves the session fully unchanged when one field in a mixed reply is invalid (all-or-nothing)', async () => {
        // Regression: the three enum fields were validated and applied one
        // at a time in sequence (permissionMode, then ..., then museaiMode
        // last). A reply with a VALID permissionMode alongside an INVALID
        // museaiMode let the permissionMode write land before the
        // museaiMode check threw — the caller saw the whole call fail, but
        // part of the config had already silently taken effect. All enums
        // are now validated before any mutation runs.
        const store = new Store(':memory:')
        const engine = createEngine(store)

        const session = engine.getOrCreateSession(
            'apply-config-mixed-valid-invalid',
            { path: '/tmp/project', host: 'localhost', flavor: 'museai' },
            { requests: {}, completedRequests: {} },
            'default'
        )

        await expect(engine.applySessionConfig(session.id, {
            permissionMode: 'yolo',
            museaiMode: 'not-a-real-mode' as never
        })).rejects.toThrow('Invalid Muse.ai mode')

        const reloaded = engine.getSession(session.id)
        expect(reloaded?.permissionMode).toBeUndefined()
        expect(reloaded?.museaiMode).toBe('cloud_muse')
    })

    it('still accepts valid values for all three', async () => {
        const store = new Store(':memory:')
        const engine = createEngine(store)

        const session = engine.getOrCreateSession(
            'apply-config-all-valid',
            { path: '/tmp/project', host: 'localhost', flavor: 'museai' },
            { requests: {}, completedRequests: {} },
            'default'
        )

        await engine.applySessionConfig(session.id, { museaiMode: 'local_coding', permissionMode: 'yolo' })

        const reloaded = engine.getSession(session.id)
        expect(reloaded?.museaiMode).toBe('local_coding')
        expect(reloaded?.permissionMode).toBe('yolo')
    })
})
