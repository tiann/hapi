import { beforeEach, describe, expect, it, vi } from 'vitest'

const STORAGE_KEY = 'hapi:queued-edit-recovery'

async function loadStore() {
    return await import('./queued-edit-recovery')
}

beforeEach(() => {
    sessionStorage.clear()
    vi.resetModules()
})

describe('queued-edit-recovery', () => {
    it('drops records without text and keeps the text when a schedule is unreadable', async () => {
        const record = {
            id: 'old',
            text: 'queued edit',
            pendingSchedule: { type: 'preset', preset: '+30m' },
            composerTextAtEdit: '',
            pendingScheduleAtEdit: { type: 'absolute', ms: null },
        }
        sessionStorage.setItem(STORAGE_KEY, JSON.stringify({
            'session-1': record,
            noText: { ...record, text: null },
        }))

        const store = await loadStore()
        const kept = { ...record, pendingSchedule: null, pendingScheduleAtEdit: null }
        expect(store.getQueuedEditRecovery('session-1')).toEqual(kept)
        expect(store.getQueuedEditRecovery('noText')).toBeNull()
        expect(JSON.parse(sessionStorage.getItem(STORAGE_KEY)!)).toEqual({ 'session-1': kept })
    })

    it('notifies session listeners and returns isolated recovery copies', async () => {
        const store = await loadStore()
        const listener = vi.fn()
        const unsubscribe = store.subscribeQueuedEditRecovery('session-1', listener)

        store.saveQueuedEditRecovery('session-1', {
            text: 'queued edit',
            pendingSchedule: { type: 'absolute', ms: 1_700_000_000_000 },
            composerTextAtEdit: 'before edit',
            pendingScheduleAtEdit: null,
        })

        expect(listener).toHaveBeenCalledTimes(1)
        expect(store.isQueuedOperationPending('session-1')).toBe(true)
        expect(store.beginQueuedOperation('session-1')).toBeNull()
        const first = store.getQueuedEditRecovery('session-1')!
        first.pendingSchedule = null
        expect(store.getQueuedEditRecovery('session-1')?.pendingSchedule).toEqual({ type: 'absolute', ms: 1_700_000_000_000 })

        unsubscribe()
        store.saveQueuedEditRecovery('session-1', {
            text: 'latest edit',
            pendingSchedule: null,
            composerTextAtEdit: '',
            pendingScheduleAtEdit: null,
        })
        expect(listener).toHaveBeenCalledTimes(1)
    })

    it('keeps at most one pending operation per session and token-protects newer work', async () => {
        const store = await loadStore()
        const listener = vi.fn()
        const unsubscribe = store.subscribeQueuedOperation('session-1', listener)
        const first = store.beginQueuedOperation('session-1')

        expect(first).not.toBeNull()
        expect(store.isQueuedOperationPending('session-1')).toBe(true)
        expect(store.beginQueuedOperation('session-1')).toBeNull()
        expect(listener).toHaveBeenCalledTimes(1)

        store.endQueuedOperation('session-1', first!)
        const second = store.beginQueuedOperation('session-1')!
        store.endQueuedOperation('session-1', first!)
        expect(store.isQueuedOperationPending('session-1')).toBe(true)
        store.endQueuedOperation('session-1', second)
        expect(store.isQueuedOperationPending('session-1')).toBe(false)
        expect(listener).toHaveBeenCalledTimes(4)
        unsubscribe()
    })

    it('retains every unconsumed recovery beyond the former session cap', async () => {
        const store = await loadStore()
        for (let index = 0; index <= 50; index++) {
            store.saveQueuedEditRecovery(`session-${index}`, {
                text: String(index),
                pendingSchedule: null,
                composerTextAtEdit: '',
                pendingScheduleAtEdit: null,
            })
        }

        expect(store.getQueuedEditRecovery('session-0')?.text).toBe('0')
        expect(store.getQueuedEditRecovery('session-50')?.text).toBe('50')
    })
})
