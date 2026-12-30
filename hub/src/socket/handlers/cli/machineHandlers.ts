import type { ClientToServerEvents } from '@hapi/protocol'
import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import type { Store, StoredMachine } from '../../../store'
import type { SyncEvent } from '../../../sync/syncEngine'
import type { CliSocketWithData } from '../../socketTypes'
import type { AccessErrorReason, AccessResult } from './types'

type MachineAlivePayload = {
    machineId: string
    time: number
    health?: unknown
}

type ResolveMachineAccess = (machineId: string) => AccessResult<StoredMachine>

type EmitAccessError = (scope: 'session' | 'machine', id: string, reason: AccessErrorReason) => void

type MachineUpdateMetadataHandler = ClientToServerEvents['machine-update-metadata']
type MachineUpdateStateHandler = ClientToServerEvents['machine-update-state']

const machineUpdateMetadataSchema = z.object({
    machineId: z.string(),
    expectedVersion: z.number().int(),
    metadata: z.unknown()
})

const machineAgyModelsChangedSchema = z.object({
    machineId: z.string().min(1)
})

const machineUpdateStateSchema = z.object({
    machineId: z.string(),
    expectedVersion: z.number().int(),
    runnerState: z.unknown().nullable()
})

// A runner reports a child that exited without the CLI's session-end
// handshake. `pid` + `processStartMarker` identify the OS generation so the
// hub can refuse a notice about a process that was replaced by a resume.
const sessionChildExitedSchema = z.object({
    machineId: z.string(),
    sid: z.string(),
    pid: z.number().int().positive(),
    processStartMarker: z.string().optional(),
    time: z.number(),
    whileRunnerDown: z.boolean().optional(),
    killed: z.boolean().optional()
})

export type SessionChildExitedPayload = z.infer<typeof sessionChildExitedSchema>

export type MachineHandlersDeps = {
    store: Store
    resolveMachineAccess: ResolveMachineAccess
    emitAccessError: EmitAccessError
    onMachineAlive?: (payload: MachineAlivePayload) => void
    onSessionChildExited?: (payload: SessionChildExitedPayload & { namespace: string }) => void
    onWebappEvent?: (event: SyncEvent) => void
}

export function registerMachineHandlers(socket: CliSocketWithData, deps: MachineHandlersDeps): void {
    const { store, resolveMachineAccess, emitAccessError, onMachineAlive, onSessionChildExited, onWebappEvent } = deps

    socket.on('machine-alive', (data: MachineAlivePayload) => {
        if (!data || typeof data.machineId !== 'string' || typeof data.time !== 'number') {
            return
        }
        const machineAccess = resolveMachineAccess(data.machineId)
        if (!machineAccess.ok) {
            emitAccessError('machine', data.machineId, machineAccess.reason)
            return
        }
        onMachineAlive?.(data)
    })

    const handleMachineMetadataUpdate: MachineUpdateMetadataHandler = (data, cb) => {
        // The acknowledgement is the client's to send; one that leaves it out must not take the hub down.
        const reply = typeof cb === 'function' ? cb : () => {}
        const parsed = machineUpdateMetadataSchema.safeParse(data)
        if (!parsed.success) {
            reply({ result: 'error' })
            return
        }

        const { machineId: id, metadata, expectedVersion } = parsed.data
        const machineAccess = resolveMachineAccess(id)
        if (!machineAccess.ok) {
            reply({ result: 'error', reason: machineAccess.reason })
            return
        }

        const result = store.machines.updateMachineMetadata(id, metadata, expectedVersion, machineAccess.value.namespace)
        if (result.result === 'success') {
            reply({ result: 'success', version: result.version, metadata: result.value })
        } else if (result.result === 'version-mismatch') {
            reply({ result: 'version-mismatch', version: result.version, metadata: result.value })
        } else {
            reply({ result: 'error' })
        }

        if (result.result === 'success') {
            const update = {
                id: randomUUID(),
                seq: Date.now(),
                createdAt: Date.now(),
                body: {
                    t: 'update-machine' as const,
                    machineId: id,
                    metadata: { version: result.version, value: metadata },
                    runnerState: null
                }
            }
            socket.to(`machine:${id}`).emit('update', update)
            onWebappEvent?.({ type: 'machine-updated', machineId: id })
        }
    }

    const handleMachineStateUpdate: MachineUpdateStateHandler = (data, cb) => {
        // The acknowledgement is the client's to send; one that leaves it out must not take the hub down.
        const reply = typeof cb === 'function' ? cb : () => {}
        const parsed = machineUpdateStateSchema.safeParse(data)
        if (!parsed.success) {
            reply({ result: 'error' })
            return
        }

        const { machineId: id, runnerState, expectedVersion } = parsed.data
        const machineAccess = resolveMachineAccess(id)
        if (!machineAccess.ok) {
            reply({ result: 'error', reason: machineAccess.reason })
            return
        }

        const result = store.machines.updateMachineRunnerState(
            id,
            runnerState,
            expectedVersion,
            machineAccess.value.namespace
        )
        if (result.result === 'success') {
            reply({ result: 'success', version: result.version, runnerState: result.value })
        } else if (result.result === 'version-mismatch') {
            reply({ result: 'version-mismatch', version: result.version, runnerState: result.value })
        } else {
            reply({ result: 'error' })
        }

        if (result.result === 'success') {
            const update = {
                id: randomUUID(),
                seq: Date.now(),
                createdAt: Date.now(),
                body: {
                    t: 'update-machine' as const,
                    machineId: id,
                    metadata: null,
                    runnerState: { version: result.version, value: runnerState }
                }
            }
            socket.to(`machine:${id}`).emit('update', update)
            onWebappEvent?.({ type: 'machine-updated', machineId: id })
        }
    }

    socket.on('machine-agy-models-changed', (data: unknown) => {
        const parsed = machineAgyModelsChangedSchema.safeParse(data)
        if (!parsed.success) {
            return
        }
        const id = parsed.data.machineId
        const machineAccess = resolveMachineAccess(id)
        if (!machineAccess.ok) {
            emitAccessError('machine', id, machineAccess.reason)
            return
        }
        onWebappEvent?.({ type: 'machine-agy-models-updated', machineId: id })
    })

    socket.on('machine-update-metadata', handleMachineMetadataUpdate)
    socket.on('machine-update-state', handleMachineStateUpdate)

    socket.on('session-child-exited', (data: unknown, cb?: () => void) => {
        const parsed = sessionChildExitedSchema.safeParse(data)
        if (!parsed.success) {
            return
        }
        const machineAccess = resolveMachineAccess(parsed.data.machineId)
        if (!machineAccess.ok) {
            emitAccessError('machine', parsed.data.machineId, machineAccess.reason)
            return
        }
        onSessionChildExited?.({
            ...parsed.data,
            // The socket's namespace is the authorization scope; the session
            // owner check happens engine-side against this namespace.
            namespace: machineAccess.value.namespace
        })
        if (typeof cb === 'function') cb()
    })
}
