import type { QueryClient } from '@tanstack/react-query'
import type { Machine, MachinesResponse } from '@/types/api'

type MachineUpdate = Machine | null | 'refetch'
type MachineUpdates = Map<string, MachineUpdate>
const pending = new WeakMap<QueryClient, Set<MachineUpdates>>()
const readCounts = new WeakMap<QueryClient, number>()

export function machineListReadCount(client: QueryClient): number {
    return readCounts.get(client) ?? 0
}

export function observeMachineUpdate(client: QueryClient, id: string, update: MachineUpdate): void {
    pending.get(client)?.forEach(changes => {
        const previous = changes.get(id)
        changes.set(id, previous && previous !== 'refetch' && update && update !== 'refetch'
            ? latestOnlineMachine(previous, update)
            : update)
    })
}

export function latestOnlineMachine(current: Machine, incoming: Machine): Machine {
    if (current.createdAt !== incoming.createdAt) return current.createdAt > incoming.createdAt ? current : incoming
    if (current.seq !== incoming.seq) return current.seq > incoming.seq ? current : incoming
    return current.activeAt > incoming.activeAt ? current : incoming
}

export async function readMachinesWithLiveUpdates(
    client: QueryClient,
    read: () => Promise<MachinesResponse>
): Promise<MachinesResponse> {
    readCounts.set(client, machineListReadCount(client) + 1)
    const requests = pending.get(client) ?? new Set<MachineUpdates>()
    const changes: MachineUpdates = new Map()
    pending.set(client, requests)
    requests.add(changes)
    try {
        const result = await read()
        if (!changes.size) return result

        const online = new Map(result.machines.map(machine => [machine.id, machine]))
        for (const [id, update] of changes) {
            const snapshot = online.get(id)
            if (update === 'refetch' || Boolean(snapshot) !== Boolean(update)) {
                throw new Error('Machine list changed during refresh')
            }
            if (snapshot && update) online.set(id, latestOnlineMachine(snapshot, update))
        }
        return { ...result, machines: [...online.values()] }
    } finally {
        requests.delete(changes)
    }
}
