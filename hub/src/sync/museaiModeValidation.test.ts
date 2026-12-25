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

describe('museaiMode keepalive validation', () => {
    it('ignores an unsupported museaiMode from a keepalive instead of persisting it', () => {
        const store = new Store(':memory:')
        const engine = createEngine(store)

        const session = engine.getOrCreateSession(
            'museai-mode-invalid',
            { path: '/tmp/project', host: 'localhost', flavor: 'museai' },
            { requests: {}, completedRequests: {} },
            'default'
        )

        engine.handleSessionAlive({
            sid: session.id,
            time: Date.now(),
            // Not a value isMuseaiOperatingMode accepts — session-alive has
            // no schema validation at the socket boundary, so a buggy or
            // outdated runner could send this.
            museaiMode: 'not-a-real-mode' as never
        })

        const reloaded = engine.getSession(session.id)
        // A fresh museai session seeds its own 'cloud_muse' default on
        // creation; the invalid keepalive value must not overwrite it.
        expect(reloaded?.museaiMode).toBe('cloud_muse')
        expect(reloaded?.metadata?.preferredMuseaiMode).toBeUndefined()
    })

    it('still accepts a valid museaiMode from a keepalive', () => {
        const store = new Store(':memory:')
        const engine = createEngine(store)

        const session = engine.getOrCreateSession(
            'museai-mode-valid',
            { path: '/tmp/project', host: 'localhost', flavor: 'museai' },
            { requests: {}, completedRequests: {} },
            'default'
        )

        engine.handleSessionAlive({
            sid: session.id,
            time: Date.now(),
            museaiMode: 'local_coding'
        })

        const reloaded = engine.getSession(session.id)
        expect(reloaded?.museaiMode).toBe('local_coding')
        expect(reloaded?.metadata?.preferredMuseaiMode).toBe('local_coding')
    })
})
