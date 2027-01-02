import { describe, expect, it } from 'bun:test'
import { Store } from './index'
import { machineSpawnPreallocTag } from './sessions'
import { stripHubOwnedMetadata } from './hubOwnedMetadata'

describe('hub-owned metadata', () => {
    it('strips hub-owned fields and leaves everything else alone', () => {
        const stripped = stripHubOwnedMetadata({
            path: '/tmp/project',
            host: 'h',
            groupLeaderId: 'forged',
            supersededBySessionId: 'forged',
            forkedFrom: 'forged'
        })
        expect(stripped).toEqual({ path: '/tmp/project', host: 'h' })
        expect(stripHubOwnedMetadata(null)).toBeNull()
        expect(stripHubOwnedMetadata('text')).toBe('text')
    })

    it('keeps the stub values when adoption carries an explicit replacement', () => {
        const store = new Store(':memory:')
        try {
            const stub = store.sessions.getOrCreateSession(machineSpawnPreallocTag('stub-owned'), {
                path: '/project', host: 'localhost', groupLeaderId: 'leader-1'
            }, null, 'default', undefined, undefined, undefined, 'stub-owned')
            const adopted = store.sessions.adoptPreallocatedSession(stub.id, 'real-tag', {
                path: '/new', host: 'localhost',
                groupLeaderId: 'forged-leader',
                supersededBySessionId: 'forged-source',
                forkedFrom: 'parent-session'
            }, null, 'default')
            // Hub-owned values stay as the stub stored them.
            expect(adopted.metadata).toMatchObject({ groupLeaderId: 'leader-1' })
            expect(adopted.metadata).not.toHaveProperty('supersededBySessionId')
            // The one client-named field the route validates survives.
            expect(adopted.metadata).toMatchObject({ forkedFrom: 'parent-session' })
        } finally { store.close() }
    })
})
