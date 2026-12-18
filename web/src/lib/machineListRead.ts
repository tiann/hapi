import type { QueryClient } from '@tanstack/react-query'
import type { MachinesResponse } from '@/types/api'

const pending = new WeakMap<QueryClient, Set<Map<string, boolean>>>()

export function observeMachineActivity(client: QueryClient, id: string, active: boolean): void {
    pending.get(client)?.forEach(changes => changes.set(id, active))
}

export async function readMachinesWithLiveUpdates(
    client: QueryClient,
    read: () => Promise<MachinesResponse>
): Promise<MachinesResponse> {
    const requests = pending.get(client) ?? new Set<Map<string, boolean>>()
    const changes = new Map<string, boolean>()
    pending.set(client, requests)
    requests.add(changes)
    try {
        const result = await read()
        if (!changes.size) return result

        const online = new Set(result.machines.map(machine => machine.id))
        for (const [id, active] of changes) {
            if (online.has(id) !== active) {
                throw new Error('Machine list changed during refresh')
            }
        }
        return result
    } finally {
        requests.delete(changes)
    }
}
