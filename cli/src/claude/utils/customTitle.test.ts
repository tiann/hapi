import { describe, expect, it, vi } from 'vitest'
import type { Metadata } from '@/api/types'
import { CustomTitleSync, customTitleOf } from './customTitle'

function fakeClient(initial: Partial<Metadata> = {}) {
    let metadata = initial as Metadata
    const updateMetadata = vi.fn((handler: (m: Metadata) => Metadata) => {
        metadata = handler(metadata)
    })
    return { client: { updateMetadata }, updateMetadata, name: () => metadata.name }
}

describe('Claude custom-title sync', () => {
    it('parses /rename transcript records only', () => {
        expect(customTitleOf({ type: 'custom-title', customTitle: '  my\n title ' })).toBe('my title')
        expect(customTitleOf({ type: 'custom-title', customTitle: '   ' })).toBeNull()
        expect(customTitleOf({ type: 'agent-name', agentName: 'x' })).toBeNull()
        expect(customTitleOf(null)).toBeNull()
    })


    it('renames only when the title changes, so re-appended copies do not undo web renames', () => {
        const { client, updateMetadata, name } = fakeClient({ name: 'Agent title' })
        const sync = new CustomTitleSync(client)

        sync.observe('A')
        expect(name()).toBe('A')

        // Web rename, then Claude Code re-appends the same custom-title record.
        client.updateMetadata((m) => ({ ...m, name: 'Web title' }))
        sync.observe('A')
        expect(name()).toBe('Web title')

        sync.observe('B')
        sync.observe('A')
        expect(name()).toBe('A')
        expect(updateMetadata).toHaveBeenCalledTimes(4)
    })

    it('seeds a pre-existing title only into an unnamed session', () => {
        const named = fakeClient({ name: 'Web title' })
        new CustomTitleSync(named.client).seed('Old rename')
        expect(named.name()).toBe('Web title')

        const unnamed = fakeClient({})
        const sync = new CustomTitleSync(unnamed.client)
        sync.seed('Old rename')
        expect(unnamed.name()).toBe('Old rename')

        // The seeded value is the baseline: its copies are not renames.
        unnamed.client.updateMetadata((m) => ({ ...m, name: 'Web title' }))
        sync.observe('Old rename')
        expect(unnamed.name()).toBe('Web title')
    })

    it('treats a seed that differs from a known title as a rename (mode switch)', () => {
        const { client, name } = fakeClient({ name: 'X' })
        const sync = new CustomTitleSync(client)
        sync.observe('A')
        sync.seed('B')
        expect(name()).toBe('B')
    })

    it('respects an active title lock', () => {
        const { client, name } = fakeClient({ name: 'Locked', titleLocked: true, titleLockSource: 'user' })
        new CustomTitleSync(client).observe('A')
        expect(name()).toBe('Locked')
    })
})
