import { describe, expect, it } from 'bun:test'
import {
    stripIncomingArchivedLifecycle,
    withoutArchivedLifecycleFields,
} from './archivedLifecycleStrip'

describe('archived lifecycle strip (#2839)', () => {
    it('stripIncomingArchivedLifecycle restores or drops archived fields', () => {
        expect(stripIncomingArchivedLifecycle(
            { path: '/p', lifecycleState: 'archived', archivedBy: 'cli' },
            { path: '/p', host: 'h', lifecycleState: 'running' },
        )).toEqual({ path: '/p', lifecycleState: 'running' })
        expect(stripIncomingArchivedLifecycle(
            { path: '/p', lifecycleState: 'archived' },
            { path: '/p', host: 'h' },
        ).lifecycleState).toBeUndefined()
        expect(stripIncomingArchivedLifecycle(
            { path: '/p', lifecycleState: 'running' },
            {},
        )).toEqual({ path: '/p', lifecycleState: 'running' })
        // archiveCleanupUnconfirmed is hub-owned even when lifecycleState is running or absent.
        expect(stripIncomingArchivedLifecycle(
            { path: '/p', lifecycleState: 'running', archiveCleanupUnconfirmed: true },
            { path: '/p' },
        )).toEqual({ path: '/p', lifecycleState: 'running' })
        expect(stripIncomingArchivedLifecycle(
            { path: '/p', lifecycleState: 'running', archiveCleanupUnconfirmed: false },
            { path: '/p', archiveCleanupUnconfirmed: true },
        )).toEqual({ path: '/p', lifecycleState: 'running', archiveCleanupUnconfirmed: true })
    })

    it('withoutArchivedLifecycleFields drops archive keys', () => {
        expect(withoutArchivedLifecycleFields({
            path: '/p',
            hostPid: 1,
            lifecycleState: 'archived',
            archivedBy: 'cli',
            archiveReason: 'x',
            lifecycleStateSince: 1,
        })).toEqual({ path: '/p', hostPid: 1 })
    })
})
