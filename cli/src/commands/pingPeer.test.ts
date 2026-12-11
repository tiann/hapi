import { afterEach, describe, expect, it, vi } from 'vitest'
import * as peerMessages from '@/modules/pingPeer/pingPeer'
import { PingPeerError } from '@/modules/pingPeer/pingPeer'
import * as tokenInit from '@/ui/tokenInit'
import { handlePingPeerCommand, parsePingPeerArgs } from './pingPeer'

describe('parsePingPeerArgs', () => {
    it('parses positional prefix + message', () => {
        expect(parsePingPeerArgs(['05d9f0f2', 'hello'])).toEqual({
            help: false,
            list: false,
            all: false,
            group: false,
            wake: false,
            sessionIdPrefix: '05d9f0f2',
            message: 'hello'
        })
    })

    it('parses --message-file and --wait', () => {
        expect(parsePingPeerArgs(['abc', '--message-file', 'brief.md', '--wait', '30'])).toEqual({
            help: false,
            list: false,
            all: false,
            group: false,
            wake: false,
            sessionIdPrefix: 'abc',
            messageFile: 'brief.md',
            waitActiveSecs: 30
        })
    })

    it('parses --list, --group and --help', () => {
        expect(parsePingPeerArgs(['--list'])).toEqual({ help: false, list: true, all: false, group: false, wake: false })
        expect(parsePingPeerArgs(['--list', '--all']).all).toBe(true)
        expect(parsePingPeerArgs(['--help']).help).toBe(true)
        // --group names the session it runs in, so it is refused before anything else when there is none.
        const saved = process.env.HAPI_SESSION_ID
        delete process.env.HAPI_SESSION_ID
        try {
            expect(() => parsePingPeerArgs(['--list', '--group'])).toThrow(PingPeerError)
            process.env.HAPI_SESSION_ID = 'leader-1111'
            expect(parsePingPeerArgs(['--list', '--group'])).toEqual({ help: false, list: true, all: false, group: true, wake: false })
            expect(parsePingPeerArgs(['--list', '--all', '--group']).group).toBe(true)
        } finally {
            if (saved === undefined) delete process.env.HAPI_SESSION_ID
            else process.env.HAPI_SESSION_ID = saved
        }
    })

    it('rejects --group without --list', () => {
        expect(() => parsePingPeerArgs(['--group'])).toThrow(PingPeerError)
        expect(() => parsePingPeerArgs(['abc', 'hello', '--group'])).toThrow(PingPeerError)
    })

    it('parses --wake as an explicit opt-in', () => {
        expect(parsePingPeerArgs(['abc', 'hello']).wake).toBe(false)
        expect(parsePingPeerArgs(['abc', 'hello', '--wake']).wake).toBe(true)
    })

    it('rejects unknown flags', () => {
        expect(() => parsePingPeerArgs(['--host', 'evil'])).toThrow(PingPeerError)
    })

    it.each(['auto', 'queue', 'steer'] as const)('parses delivery mode %s in both flag forms', (mode) => {
        for (const flags of [['--delivery-mode', mode], [`--delivery-mode=${mode}`]]) {
            expect(parsePingPeerArgs(['abc', 'hello', ...flags]).deliveryMode).toBe(mode)
        }
    })

    it.each([
        ['--delivery-mode'],
        ['--delivery-mode='],
        ['--delivery-mode', 'interrupt'],
        ['--delivery-mode', '--list'],
        ['--delivery-mode', 'queue', '--delivery-mode=steer']
    ])('rejects invalid or repeated delivery flags: %j', (...flags) => {
        expect(() => parsePingPeerArgs(['abc', 'hello', ...flags])).toThrow(PingPeerError)
    })
})

describe('handlePingPeerCommand receipts', () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    it.each([
        [undefined, 'accepted'],
        [undefined, 'steered'],
        ['auto', 'accepted'],
        ['auto', 'steered'],
        ['auto', 'invoked'],
        ['queue', 'accepted'],
        ['steer', 'steered'],
        ['steer', 'invoked']
    ] as const)('forwards mode %s and reports %s with the peer identity', async (deliveryMode, delivery) => {
        vi.spyOn(tokenInit, 'initializeToken').mockResolvedValue(undefined)
        const ping = vi.spyOn(peerMessages, 'pingPeer').mockResolvedValue({
            sessionId: 'peer-id', name: 'Peer', resumed: false,
            localId: 'ping-peer-test', delivery
        })
        const log = vi.spyOn(console, 'log').mockImplementation(() => {})

        await handlePingPeerCommand([
            'peer-id', 'hello', ...(deliveryMode ? ['--delivery-mode', deliveryMode] : [])
        ])

        expect(ping).toHaveBeenCalledWith(expect.objectContaining({
            sessionIdPrefix: 'peer-id', message: 'hello', deliveryMode
        }))
        expect(log).toHaveBeenCalledTimes(1)
        expect(log).toHaveBeenCalledWith(expect.stringContaining(delivery === 'accepted'
            ? 'OK - accepted for peer-id localId=ping-peer-test — delivery shows in the recipient chat when its runtime consumes it'
            : `OK - ${delivery} to peer-id localId=ping-peer-test`))
    })

    it.each([
        'steer not attempted: target is idle',
        'steer rejected by hub: Session not found',
        'steer not confirmed; delivery unresolved: Steer outcome is being reconciled'
    ])('appends the auto steer note to an accepted receipt: %s', async (steerNote) => {
        vi.spyOn(tokenInit, 'initializeToken').mockResolvedValue(undefined)
        vi.spyOn(peerMessages, 'pingPeer').mockResolvedValue({
            sessionId: 'peer-id', name: 'Peer', resumed: false,
            localId: 'ping-peer-test', delivery: 'accepted', steerNote
        })
        const log = vi.spyOn(console, 'log').mockImplementation(() => {})

        await handlePingPeerCommand(['peer-id', 'hello'])

        expect(log).toHaveBeenCalledWith(expect.stringContaining(
            `consumes it (${steerNote})`))
        expect(log).not.toHaveBeenCalledWith(expect.stringMatching(/no message sent/i))
    })
})

describe('ping-peer --list --group', () => {
    const prevSessionId = process.env.HAPI_SESSION_ID

    afterEach(() => {
        vi.restoreAllMocks()
        if (prevSessionId === undefined) delete process.env.HAPI_SESSION_ID
        else process.env.HAPI_SESSION_ID = prevSessionId
    })

    it('refuses --list --group outside a HAPI session before asking for a token', async () => {
        delete process.env.HAPI_SESSION_ID
        const initToken = vi.spyOn(tokenInit, 'initializeToken').mockResolvedValue(undefined)
        const list = vi.spyOn(peerMessages, 'listPeerSessions')
        await expect(handlePingPeerCommand(['--list', '--group'])).rejects.toMatchObject({
            code: 'bad_args',
            message: expect.stringContaining('HAPI_SESSION_ID')
        })
        // Outside a session with no token saved, the user is told why, not sent to log in first.
        expect(initToken).not.toHaveBeenCalled()
        expect(list).not.toHaveBeenCalled()
        expect(() => parsePingPeerArgs(['abc', 'hello', '--group'])).toThrow(PingPeerError)
    })

    it('forwards HAPI_SESSION_ID as groupLeaderId and renders [member]', async () => {
        process.env.HAPI_SESSION_ID = 'leader-1111'
        vi.spyOn(tokenInit, 'initializeToken').mockResolvedValue(undefined)
        const list = vi.spyOn(peerMessages, 'listPeerSessions').mockResolvedValue([
            {
                id: 'member-2222',
                active: true,
                thinking: false,
                pendingRequestsCount: 1,
                updatedAt: 10,
                metadata: { name: 'Worker', flavor: 'claude', path: '/repo', groupLeaderId: 'leader-1111' }
            }
        ])
        const log = vi.spyOn(console, 'log').mockImplementation(() => {})

        await handlePingPeerCommand(['--list', '--all', '--group'])

        expect(list).toHaveBeenCalledWith(expect.objectContaining({
            includeInactive: true,
            groupLeaderId: 'leader-1111'
        }))
        expect(log).toHaveBeenCalledWith(expect.stringContaining('idle [member] [waiting]'))
    })
})

describe('ping-peer help', () => {
    afterEach(() => vi.restoreAllMocks())

    it('includes remote Claude and OpenCode in the explicit steer contract', async () => {
        const log = vi.spyOn(console, 'log').mockImplementation(() => {})
        await handlePingPeerCommand(['--help'])
        expect(log).toHaveBeenCalledWith(expect.stringContaining('remote Claude, Pi, Codex'))
        expect(log).toHaveBeenCalledWith(expect.stringContaining('Codex, OpenCode,'))
    })
})
