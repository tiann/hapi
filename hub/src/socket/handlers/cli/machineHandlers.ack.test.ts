import { describe, expect, it } from 'bun:test'
import { EventEmitter } from 'node:events'
import { Store, type StoredMachine } from '../../../store'
import type { CliSocketWithData } from '../../socketTypes'
import { registerMachineHandlers } from './machineHandlers'

describe('machine updates sent without an acknowledgement', () => {
    function registered() {
        const store = new Store(':memory:')
        const machine = store.machines.getOrCreateMachine('machine-1', { host: 'studio.local' }, null, 'default')
        // A plain socket: the handler is handed no acknowledgement at all, which is what a client that leaves it out sends.
        const socket = Object.assign(new EventEmitter(), { to: () => ({ emit: () => {} }) }) as unknown as EventEmitter
        registerMachineHandlers(socket as unknown as CliSocketWithData, {
            store,
            resolveMachineAccess: () => ({ ok: true, value: { namespace: 'default' } as StoredMachine }),
            emitAccessError: () => {
                throw new Error('unexpected access error')
            }
        })
        return { store, machine, socket }
    }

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
