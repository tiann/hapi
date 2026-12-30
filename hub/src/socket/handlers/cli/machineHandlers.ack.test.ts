import { describe, expect, it } from 'bun:test'
import { EventEmitter } from 'node:events'
import { Store, type StoredMachine } from '../../../store'
import type { CliSocketWithData } from '../../socketTypes'
import { registerMachineHandlers, type MachineHandlersDeps } from './machineHandlers'

function registered(deps: Partial<MachineHandlersDeps> = {}) {
    const store = new Store(':memory:')
    const machine = store.machines.getOrCreateMachine('machine-1', { host: 'studio.local' }, null, 'default')
    // A plain socket: the handler is handed no acknowledgement at all, which is what a client that leaves it out sends.
    const socket = Object.assign(new EventEmitter(), { to: () => ({ emit: () => {} }) }) as unknown as EventEmitter
    registerMachineHandlers(socket as unknown as CliSocketWithData, {
        store,
        resolveMachineAccess: () => ({ ok: true, value: { namespace: 'default' } as StoredMachine }),
        emitAccessError: () => {
            throw new Error('unexpected access error')
        },
        ...deps
    })
    return { store, machine, socket }
}

describe('machine updates sent without an acknowledgement', () => {
    // A client that leaves out the acknowledgement is wrong; each of these used to throw inside the
    // socket handler, which ends the hub process.
    it('are applied all the same: machine-update-state and machine-update-metadata', () => {
        const { store, machine, socket } = registered()

        expect(() => socket.emit('machine-update-state', {
            machineId: machine.id,
            expectedVersion: machine.runnerStateVersion,
            runnerState: { status: 'running' }
        })).not.toThrow()
        expect(() => socket.emit('machine-update-metadata', {
            machineId: machine.id,
            expectedVersion: machine.metadataVersion,
            metadata: { host: 'elsewhere.local' }
        })).not.toThrow()

        const after = store.machines.getMachine(machine.id)
        expect(after?.runnerState).toMatchObject({ status: 'running' })
        expect(after?.metadata).toMatchObject({ host: 'elsewhere.local' })
    })

    it('are refused without throwing when the payload is malformed', () => {
        const { machine, socket } = registered()

        expect(() => socket.emit('machine-update-state', {})).not.toThrow()
        expect(() => socket.emit('machine-update-metadata', { machineId: machine.id })).not.toThrow()
    })
})

describe('session-child-exited', () => {
    it('is confirmed after the hub has handled it, and needs no acknowledgement', () => {
        const calls: string[] = []
        const { machine, socket } = registered({ onSessionChildExited: ({ sid }) => calls.push(sid) })
        const notice = { machineId: machine.id, pid: 4242, time: 1 }

        socket.emit('session-child-exited', { ...notice, sid: 'first' }, () => calls.push('confirmed'))
        socket.emit('session-child-exited', { ...notice, sid: 'second' })

        expect(calls).toEqual(['first', 'confirmed', 'second'])
    })
})
