import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

describe('composer-drafts', () => {
    let localData: Record<string, string>
    let sessionData: Record<string, string>
    let localSetItem: ReturnType<typeof vi.fn>

    beforeEach(() => {
        vi.useFakeTimers()
        localData = {}
        sessionData = {}
        localSetItem = vi.fn((key: string, value: string) => { localData[key] = value })
        vi.stubGlobal('localStorage', {
            getItem: vi.fn((key: string) => localData[key] ?? null),
            setItem: localSetItem,
            removeItem: vi.fn((key: string) => { delete localData[key] }),
        })
        vi.stubGlobal('sessionStorage', {
            getItem: vi.fn((key: string) => sessionData[key] ?? null),
            setItem: vi.fn((key: string, value: string) => { sessionData[key] = value }),
            removeItem: vi.fn((key: string) => { delete sessionData[key] }),
        })
        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
        // Force re-hydration by clearing the module's internal cache
        vi.resetModules()
    })

    afterEach(() => {
        vi.unstubAllGlobals()
        vi.useRealTimers()
    })

    it('returns empty string for unknown session', async () => {
        const mod = await import('./composer-drafts')
        expect(mod.getDraft('unknown-session')).toBe('')
    })

    it('saves and retrieves a draft', async () => {
        const mod = await import('./composer-drafts')
        mod.saveDraft('session-1', 'hello world')
        expect(mod.getDraft('session-1')).toBe('hello world')
    })

    it('persists drafts to localStorage with 500ms debounce', async () => {
        const mod = await import('./composer-drafts')
        mod.saveDraft('session-1', 't')
        mod.saveDraft('session-1', 'te')
        mod.saveDraft('session-1', 'test')

        expect(localSetItem).not.toHaveBeenCalled()

        vi.advanceTimersByTime(mod.DRAFT_PERSIST_DEBOUNCE_MS)
        expect(localSetItem).toHaveBeenCalledTimes(1)
        const stored = JSON.parse(localData['hapi:composer-drafts'] ?? '{}')
        expect(stored['session-1']).toBe('test')
    })

    it('flushes pending drafts immediately on pagehide and visibilitychange:hidden', async () => {
        const mod = await import('./composer-drafts')
        mod.saveDraft('session-1', 'before hide')
        expect(localSetItem).not.toHaveBeenCalled()

        Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
        document.dispatchEvent(new Event('visibilitychange'))
        expect(localSetItem).toHaveBeenCalledTimes(1)
        expect(JSON.parse(localData['hapi:composer-drafts'] ?? '{}')['session-1']).toBe('before hide')

        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
        mod.saveDraft('session-1', 'before pagehide')
        expect(localSetItem).toHaveBeenCalledTimes(1)

        window.dispatchEvent(new Event('pagehide'))
        expect(localSetItem).toHaveBeenCalledTimes(2)
        expect(JSON.parse(localData['hapi:composer-drafts'] ?? '{}')['session-1']).toBe('before pagehide')
    })

    it('migrates legacy sessionStorage drafts once into localStorage without overwriting newer localStorage entries', async () => {
        localData['hapi:composer-drafts'] = JSON.stringify({ 's-shared': 'from-local' })
        sessionData['hapi:composer-drafts'] = JSON.stringify({
            's-shared': 'from-session-stale',
            's-legacy': 'migrated-draft',
        })
        const mod = await import('./composer-drafts')

        expect(mod.getDraft('s-shared')).toBe('from-local')
        expect(mod.getDraft('s-legacy')).toBe('migrated-draft')
        expect(sessionData['hapi:composer-drafts']).toBeUndefined()
        expect(JSON.parse(localData['hapi:composer-drafts'] ?? '{}')).toEqual({
            's-shared': 'from-local',
            's-legacy': 'migrated-draft',
        })
    })

    it('degrades gracefully without throwing when localStorage quota is exceeded', async () => {
        localSetItem.mockImplementation((key: string, value: string) => {
            if (value.length > 60) {
                throw new DOMException('Quota exceeded', 'QuotaExceededError')
            }
            localData[key] = value
        })
        const mod = await import('./composer-drafts')
        mod.saveDraft('s1', 'a'.repeat(40))
        mod.saveDraft('s2', 'b'.repeat(20))
        expect(() => mod.flushDrafts()).not.toThrow()
        expect(mod.getDraft('s2')).toBe('b'.repeat(20))
        expect(JSON.parse(localData['hapi:composer-drafts'] ?? '{}')).toEqual({ s2: 'b'.repeat(20) })
    })

    it('syncs drafts across tabs on storage events', async () => {
        const mod = await import('./composer-drafts')
        const listener = vi.fn()
        const unsubscribe = mod.subscribeDrafts(listener)
        mod.saveDraft('session-1', 'tab-1')
        mod.flushDrafts()

        const nextPayload = JSON.stringify({ 'session-1': 'from-tab-2', 'session-2': 'new-tab-2' })
        localData['hapi:composer-drafts'] = nextPayload
        window.dispatchEvent(new StorageEvent('storage', {
            key: 'hapi:composer-drafts',
            newValue: nextPayload,
        }))

        expect(mod.getDraft('session-1')).toBe('from-tab-2')
        expect(mod.getDraft('session-2')).toBe('new-tab-2')
        expect(listener).toHaveBeenCalledTimes(1)
        unsubscribe()
    })

    it('clears a draft', async () => {
        const mod = await import('./composer-drafts')
        mod.saveDraft('session-1', 'hello')
        mod.clearDraft('session-1')
        expect(mod.getDraft('session-1')).toBe('')
    })

    it('deletes entry when saving empty or whitespace-only text', async () => {
        const mod = await import('./composer-drafts')
        mod.saveDraft('session-1', 'hello')
        expect(mod.getDraft('session-1')).toBe('hello')

        mod.saveDraft('session-1', '   ')
        expect(mod.getDraft('session-1')).toBe('')
        mod.flushDrafts()

        const stored = JSON.parse(localData['hapi:composer-drafts'] ?? '{}')
        expect(stored).not.toHaveProperty('session-1')
    })

    it('preserves untrimmed text when saving non-empty draft', async () => {
        const mod = await import('./composer-drafts')
        mod.saveDraft('session-1', '  hello  ')
        expect(mod.getDraft('session-1')).toBe('  hello  ')
    })

    it('handles multiple sessions independently', async () => {
        const mod = await import('./composer-drafts')
        mod.saveDraft('session-a', 'text A')
        mod.saveDraft('session-b', 'text B')

        expect(mod.getDraft('session-a')).toBe('text A')
        expect(mod.getDraft('session-b')).toBe('text B')

        mod.clearDraft('session-a')
        expect(mod.getDraft('session-a')).toBe('')
        expect(mod.getDraft('session-b')).toBe('text B')
    })

    it('hydrates from existing localStorage data', async () => {
        localData['hapi:composer-drafts'] = JSON.stringify({ 'existing': 'draft text' })
        const mod = await import('./composer-drafts')
        expect(mod.getDraft('existing')).toBe('draft text')
    })

    it('recovers from invalid localStorage data', async () => {
        localData['hapi:composer-drafts'] = 'not valid json'
        const mod = await import('./composer-drafts')
        expect(mod.getDraft('any')).toBe('')
        // Should still be able to save
        mod.saveDraft('any', 'recovered')
        expect(mod.getDraft('any')).toBe('recovered')
    })

    it('ignores non-string values during hydration', async () => {
        localData['hapi:composer-drafts'] = JSON.stringify({
            'valid': 'text',
            'invalid-number': 42,
            'invalid-null': null,
        })
        const mod = await import('./composer-drafts')
        expect(mod.getDraft('valid')).toBe('text')
        expect(mod.getDraft('invalid-number')).toBe('')
        expect(mod.getDraft('invalid-null')).toBe('')
    })

    it('refreshes eviction order when updating an existing draft', async () => {
        const mod = await import('./composer-drafts')
        // Save 50 drafts (at capacity)
        for (let i = 0; i < 50; i++) {
            mod.saveDraft(`session-${i}`, `text-${i}`)
        }
        // Update the oldest one (session-0) — should move to end of eviction queue
        mod.saveDraft('session-0', 'updated')
        // Add one more to trigger eviction
        mod.saveDraft('session-50', 'new')
        // session-1 (the new oldest) should be evicted, not session-0
        expect(mod.getDraft('session-0')).toBe('updated')
        expect(mod.getDraft('session-1')).toBe('')
        expect(mod.getDraft('session-50')).toBe('new')
    })

    it('evicts oldest entries when exceeding MAX_DRAFTS', async () => {
        const mod = await import('./composer-drafts')
        // Save 55 drafts (MAX_DRAFTS is 50)
        for (let i = 0; i < 55; i++) {
            mod.saveDraft(`session-${i}`, `text-${i}`)
        }
        // Oldest 5 should be evicted
        for (let i = 0; i < 5; i++) {
            expect(mod.getDraft(`session-${i}`)).toBe('')
        }
        // Remaining 50 should still exist
        for (let i = 5; i < 55; i++) {
            expect(mod.getDraft(`session-${i}`)).toBe(`text-${i}`)
        }
    })
})

it('distinguishes same-text writes without invalidating another session draft', async () => {
    const mod = await import('./composer-drafts')
    mod.saveDraft('generation-source', 'continue')
    const submitted = mod.getDraftRevision('generation-source')
    mod.saveDraft('generation-other', 'other text')
    expect(mod.getDraftRevision('generation-source')).toBe(submitted)
    mod.saveDraft('generation-source', 'continue')
    expect(mod.getDraftRevision('generation-source')).not.toBe(submitted)
    expect(mod.getDraft('generation-source')).toBe('continue')
})

it('does not reuse a submitted generation after revision eviction', async () => {
    const mod = await import('./composer-drafts')
    mod.saveDraft('generation-evicted', 'continue')
    const submitted = mod.getDraftRevision('generation-evicted')
    for (let index = 0; index < 60; index++) mod.markDraftEdited(`generation-live-${index}`)
    expect(mod.getDraftRevision('generation-evicted')).not.toBe(submitted)
    expect(mod.getDraft('generation-evicted')).toBe('continue')
})
