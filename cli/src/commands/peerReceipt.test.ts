import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as receipts from '@/modules/pingPeer/sessionReceipt'
import * as peerMessages from '@/modules/pingPeer/pingPeer'
import * as peerSpawn from '@/modules/spawnPeer/spawnPeer'
import * as tokenInit from '@/ui/tokenInit'
import { SpawnPeerError } from '@/modules/spawnPeer/spawnPeer'
import { SessionReceiptError } from '@/modules/pingPeer/sessionReceipt'
import { HAPI_SESSION_ID_ENV } from '@/agent/hapiSessionEnv'
import { assertReceiptFeasible, handlePingPeerCommand, parsePingPeerArgs, settleReceipt } from './pingPeer'
import { handleSpawnPeerCommand, parseSpawnPeerArgs } from './spawnPeer'

const CHILD = 'child-1111-1111-1111-111111111111'
const pinged = { sessionId: CHILD, name: 'Worker', resumed: false, localId: 'ping-peer-abc', delivery: 'accepted' as const, flavor: 'codex' as const }
const spawned = { sessionId: CHILD, name: 'Worker', localId: 'ping-peer-abc', flavor: 'codex' as const }

describe('--receipt parsing', () => {
    it('is absent unless given, in both flag forms, and validates its value', () => {
        expect(parsePingPeerArgs(['abc', 'hello'])).not.toHaveProperty('receipt')
        expect(parsePingPeerArgs(['abc', 'hello', '--receipt', 'hub']).receipt).toBe('hub')
        expect(parsePingPeerArgs(['abc', 'hello', '--receipt=caller']).receipt).toBe('caller')
        expect(() => parsePingPeerArgs(['abc', 'hello', '--receipt', 'later'])).toThrow(/hub or caller/)
        expect(() => parsePingPeerArgs(['abc', 'hello', '--receipt'])).toThrow(/hub or caller/)
        expect(() => parsePingPeerArgs(['abc', 'hello', '--receipt', 'hub', '--receipt', 'caller'])).toThrow(/once/)

        expect(parseSpawnPeerArgs(['--dir', '/tmp', '--name', 'W', 'msg'])).not.toHaveProperty('receipt')
        expect(parseSpawnPeerArgs(['--dir', '/tmp', '--name', 'W', 'msg', '--receipt=hub']).receipt).toBe('hub')
        expect(parseSpawnPeerArgs(['--dir', '/tmp', '--name', 'W', 'msg', '--receipt', 'caller']).receipt).toBe('caller')
        expect(() => parseSpawnPeerArgs(['--dir', '/tmp', '--name', 'W', 'msg', '--receipt', 'x'])).toThrow(SpawnPeerError)
        expect(() => parseSpawnPeerArgs(['--dir', '/tmp', '--name', 'W', 'msg', '--receipt', ''])).toThrow(SpawnPeerError)
    })
})

describe('assertReceiptFeasible', () => {
    afterEach(() => { delete process.env[HAPI_SESSION_ID_ENV] })

    it('refuses an explicit receipt outside a session, and lets the default through', () => {
        delete process.env[HAPI_SESSION_ID_ENV]
        expect(() => assertReceiptFeasible('hub')).toThrow(/HAPI_SESSION_ID/)
        expect(() => assertReceiptFeasible(undefined)).not.toThrow()
        process.env[HAPI_SESSION_ID_ENV] = 'home-1'
        expect(() => assertReceiptFeasible('caller')).not.toThrow()
    })
})

describe('settleReceipt (shell path)', () => {
    beforeEach(() => {
        process.env[HAPI_SESSION_ID_ENV] = 'home-1'
    })

    afterEach(() => {
        vi.restoreAllMocks()
        delete process.env[HAPI_SESSION_ID_ENV]
    })

    it('does nothing without --receipt: nothing is registered and nobody watches', async () => {
        const register = vi.spyOn(receipts, 'registerSessionReceipt')
        const forward = vi.spyOn(peerMessages, 'forwardPeerReply')
        expect(await settleReceipt({ explicit: undefined, task: pinged, command: 'hapi x' })).toBe('')
        expect(register).not.toHaveBeenCalled()
        expect(forward).not.toHaveBeenCalled()
    })

    it('asks the hub for the reply on --receipt hub, and does not watch from here', async () => {
        const register = vi.spyOn(receipts, 'registerSessionReceipt').mockResolvedValue({ id: 'r1' } as never)
        const forward = vi.spyOn(peerMessages, 'forwardPeerReply')
        const note = await settleReceipt({ explicit: 'hub', task: pinged, command: 'hapi x' })
        expect(register).toHaveBeenCalledWith(CHILD, { parentSessionId: 'home-1', taskLocalId: 'ping-peer-abc' })
        expect(forward).not.toHaveBeenCalled()
        expect(note).toBe('; the hub will post its reply here when its turn ends')
    })

    it('explains instead of waiting when the hub refuses the receipt', async () => {
        vi.spyOn(receipts, 'registerSessionReceipt').mockRejectedValue(new SessionReceiptError('rejected', 'register reply receipt failed: HTTP 404', 404))
        const forward = vi.spyOn(peerMessages, 'forwardPeerReply')
        const note = await settleReceipt({ explicit: 'hub', task: pinged, command: 'hapi x' })
        expect(forward).not.toHaveBeenCalled()
        expect(note).toContain('the hub would not take the receipt (register reply receipt failed: HTTP 404)')
        expect(note).toContain('inspect_peer')
    })

    it('waits for the peer itself on --receipt caller', async () => {
        const register = vi.spyOn(receipts, 'registerSessionReceipt')
        const forward = vi.spyOn(peerMessages, 'forwardPeerReply').mockResolvedValue(undefined)
        const log = vi.spyOn(console, 'log').mockImplementation(() => {})
        const note = await settleReceipt({ explicit: 'caller', task: pinged, command: 'hapi x' })
        expect(register).not.toHaveBeenCalled()
        expect(forward).toHaveBeenCalledWith({ peerSessionId: CHILD, taskLocalId: 'ping-peer-abc', callerSessionId: 'home-1' })
        expect(log).toHaveBeenCalledWith(expect.stringContaining("waiting for the peer's turn to end"))
        expect(note).toBe('; its reply will be posted here')
    })

    it('an outcome the hub left unknown is asked once more, and then taken as given', async () => {
        const register = vi.spyOn(receipts, 'registerSessionReceipt')
            .mockRejectedValueOnce(new SessionReceiptError('failed', 'register reply receipt failed: timeout of 15000ms exceeded'))
            .mockResolvedValueOnce({ id: 'r1' } as never)
        const forward = vi.spyOn(peerMessages, 'forwardPeerReply')
        const note = await settleReceipt({ explicit: 'hub', task: pinged, command: 'hapi x' })
        expect(register).toHaveBeenCalledTimes(2)
        expect(forward).not.toHaveBeenCalled()
        expect(note).toBe('; the hub will post its reply here when its turn ends')
    })

    it('ping-peer prints the receipt note after the delivery line, and refuses --receipt outside a session', async () => {
        vi.spyOn(tokenInit, 'initializeToken').mockResolvedValue(undefined)
        vi.spyOn(peerMessages, 'pingPeer').mockResolvedValue(pinged)
        const register = vi.spyOn(receipts, 'registerSessionReceipt').mockResolvedValue({ id: 'r1' } as never)
        const log = vi.spyOn(console, 'log').mockImplementation(() => {})

        await handlePingPeerCommand([CHILD, 'hello'])
        expect(register).not.toHaveBeenCalled()
        expect(log).toHaveBeenCalledTimes(1)
        expect(log).toHaveBeenLastCalledWith(expect.stringMatching(/^hapi ping-peer: OK - accepted for .*localId=ping-peer-abc/))

        await handlePingPeerCommand([CHILD, 'hello', '--receipt', 'hub'])
        expect(register).toHaveBeenCalledWith(CHILD, { parentSessionId: 'home-1', taskLocalId: 'ping-peer-abc' })
        expect(log).toHaveBeenLastCalledWith(expect.stringMatching(/OK - accepted for .*; the hub will post its reply here when its turn ends$/))

        delete process.env[HAPI_SESSION_ID_ENV]
        await expect(handlePingPeerCommand([CHILD, 'hello', '--receipt', 'hub'])).rejects.toMatchObject({ code: 'bad_args' })
    })
})

describe('spawn-peer --receipt', () => {
    afterEach(() => {
        vi.restoreAllMocks()
        delete process.env[HAPI_SESSION_ID_ENV]
    })

    it('asks the hub for the worker\'s reply on --receipt hub, and nothing without the flag', async () => {
        process.env[HAPI_SESSION_ID_ENV] = 'home-1'
        vi.spyOn(tokenInit, 'initializeToken').mockResolvedValue(undefined)
        vi.spyOn(peerSpawn, 'spawnPeer').mockResolvedValue(spawned)
        const register = vi.spyOn(receipts, 'registerSessionReceipt').mockResolvedValue({ id: 'r1' } as never)
        const forward = vi.spyOn(peerMessages, 'forwardPeerReply')
        const log = vi.spyOn(console, 'log').mockImplementation(() => {})

        await handleSpawnPeerCommand(['--dir', '/tmp', '--name', 'W', 'msg'])
        expect(register).not.toHaveBeenCalled()
        expect(log).toHaveBeenLastCalledWith(expect.stringMatching(/^hapi spawn-peer: OK child-1111-1111-1111-111111111111  name="Worker"$/))

        await handleSpawnPeerCommand(['--dir', '/tmp', '--name', 'W', '--receipt', 'hub', 'msg'])
        expect(register).toHaveBeenCalledWith(CHILD, { parentSessionId: 'home-1', taskLocalId: 'ping-peer-abc' })
        expect(forward).not.toHaveBeenCalled()
        expect(log).toHaveBeenLastCalledWith(expect.stringMatching(/name="Worker"; the hub will post its reply here when its turn ends$/))
    })

    it('refuses --receipt outside a session', async () => {
        delete process.env[HAPI_SESSION_ID_ENV]
        vi.spyOn(tokenInit, 'initializeToken').mockResolvedValue(undefined)
        const spawn = vi.spyOn(peerSpawn, 'spawnPeer').mockResolvedValue(spawned)
        await expect(handleSpawnPeerCommand(['--dir', '/tmp', '--name', 'W', '--receipt', 'caller', 'msg']))
            .rejects.toMatchObject({ code: 'bad_args' })
        // Refused before anything is started.
        expect(spawn).not.toHaveBeenCalled()
    })
})
