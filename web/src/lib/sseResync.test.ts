import { describe, expect, it } from 'vitest'
import { queryKeys } from './query-keys'
import { getAppSseResyncQueryKeys } from './sseResync'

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
