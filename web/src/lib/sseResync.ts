import type { QueryClient } from '@tanstack/react-query'
import { queryKeys } from './query-keys'

export type SseConnectInfo = { resumed: boolean }
export type QueryKey = readonly unknown[]

export async function resyncAppQuery(client: QueryClient, queryKey: QueryKey): Promise<void> {
    if (queryKey[0] === queryKeys.machines[0] && client.getQueryData(queryKey) === undefined) {
        await client.cancelQueries({ queryKey, exact: true })
    }
    await client.invalidateQueries({ queryKey })
}

export function getAppSseResyncQueryKeys(
    info: SseConnectInfo,
    isFirstConnect: boolean
): QueryKey[] {
    if (info.resumed && !isFirstConnect) {
        return []
    }

    return [
        queryKeys.sessions,
        queryKeys.machines,
        queryKeys.scratchlistSessionIds,
        ['session']
    ]
}
