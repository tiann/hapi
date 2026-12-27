import { QueryClient } from '@tanstack/react-query'
import { describe, expect, it, vi } from 'vitest'
import { queryKeys } from './query-keys'
import { getAppSseResyncQueryKeys, resyncAppQuery } from './sseResync'

it.each([true, false])('waits for sessions but not a stalled machine list (first=%s)', async first => {
    const client = new QueryClient()
    if (!first) client.setQueryData(queryKeys.machines, { machines: [] })
    const machines = Promise.withResolvers<void>()
    const sessions = Promise.withResolvers<void>()
    const invalidate = vi.spyOn(client, 'invalidateQueries').mockImplementation(filters => {
        if (filters?.queryKey === queryKeys.machines) return machines.promise
        if (filters?.queryKey === queryKeys.sessions) return sessions.promise
        return Promise.resolve()
    })
    const keys = getAppSseResyncQueryKeys({ resumed: false }, first)
    const endSync = vi.fn()
    const done = Promise.all(keys.map(key => resyncAppQuery(client, key))).finally(endSync)
    try {
        await vi.waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.machines }))
        expect(endSync).not.toHaveBeenCalled()
        sessions.resolve()
        await vi.waitFor(() => expect(endSync).toHaveBeenCalledOnce(), { timeout: 300 })
        expect(invalidate.mock.calls.filter(([filters]) => filters?.queryKey === queryKeys.machines)).toHaveLength(1)
    } finally {
        machines.resolve()
        sessions.resolve()
        await done
    }
})

describe('getAppSseResyncQueryKeys', () => {
    it('refreshes sessions, machines and scratchlist membership after a replay gap', () => {
        expect(getAppSseResyncQueryKeys({ resumed: false }, false)).toEqual([
            queryKeys.sessions,
            queryKeys.machines,
            queryKeys.scratchlistSessionIds,
            ['session']
        ])
    })

    it('does not force a full resync when a reconnect was replayed', () => {
        expect(getAppSseResyncQueryKeys({ resumed: true }, false)).toEqual([])
    })

    it('still resyncs on the first connection', () => {
        const keys = getAppSseResyncQueryKeys({ resumed: true }, true)
        expect(keys).toContainEqual(queryKeys.machines)
        expect(keys).toContainEqual(queryKeys.scratchlistSessionIds)
    })
})
