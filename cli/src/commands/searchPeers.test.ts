import { beforeEach, describe, expect, it, vi } from 'vitest'
import { HAPI_SESSION_ID_ENV } from '@/agent/hapiSessionEnv'
import { PingPeerError } from '@/modules/pingPeer/pingPeer'

const { searchPeerSessions, formatPeerSessionsList, initializeToken } = vi.hoisted(() => ({
    searchPeerSessions: vi.fn(),
    formatPeerSessionsList: vi.fn((_sessions: unknown, _opts: unknown) => 'formatted'),
    initializeToken: vi.fn(async () => undefined),
}))

vi.mock('@/ui/tokenInit', () => ({
    initializeToken,
}))

vi.mock('@/modules/pingPeer/pingPeer', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/modules/pingPeer/pingPeer')>()
    return {
        ...actual,
        searchPeerSessions,
        formatPeerSessionsList,
    }
})

import { handleSearchPeersCommand, parseSearchPeersArgs, sanitizeSearchPeersStderr } from './searchPeers'

describe('parseSearchPeersArgs', () => {
    it('parses query and limit', () => {
        expect(parseSearchPeersArgs(['hetzner', '--limit', '20'])).toEqual({
            help: false,
            query: 'hetzner',
            limit: 20
        })
    })

    it('joins multi-word query args', () => {
        expect(parseSearchPeersArgs(['Arthur', 'Scout', 'deploy'])).toEqual({
            help: false,
            query: 'Arthur Scout deploy'
        })
    })

    it('rejects bad limit', () => {
        expect(() => parseSearchPeersArgs(['q', '--limit', '0'])).toThrow(PingPeerError)
    })

    it('supports -- end-of-options for queries that start with a dash', () => {
        expect(parseSearchPeersArgs(['--', '--dry-run'])).toEqual({
            help: false,
            query: '--dry-run'
        })
        expect(parseSearchPeersArgs(['--limit', '10', '--', '--dry-run', 'flag'])).toEqual({
            help: false,
            query: '--dry-run flag',
            limit: 10
        })
    })

    it('still rejects unknown flags before --', () => {
        expect(() => parseSearchPeersArgs(['--dry-run'])).toThrow(PingPeerError)
    })

    it('rejects a control-bearing dash flag without echoing VT to the diagnostic', () => {
        const dirty = `--dry\u001b[31m-run\u001b[0m\u0007`
        expect(() => parseSearchPeersArgs([dirty])).toThrow(PingPeerError)
        try {
            parseSearchPeersArgs([dirty])
        } catch (error) {
            expect(error).toBeInstanceOf(PingPeerError)
            expect((error as PingPeerError).message).not.toMatch(/\u001b|\u0007/)
            expect((error as PingPeerError).message).not.toContain(dirty)
            expect((error as PingPeerError).message).toMatch(/unexpected flag before --/)
            // stderr leave-site also strips if a future throw embeds raw argv.
            expect(sanitizeSearchPeersStderr((error as PingPeerError).message)).not.toMatch(/\u001b|\u0007/)
        }
    })

    it('sanitizes stderr messages at the print boundary', () => {
        const dirty = 'boom\u001b[31m\u0007'
        expect(sanitizeSearchPeersStderr(dirty)).not.toMatch(/\u001b|\u0007/)
        expect(sanitizeSearchPeersStderr(dirty)).toContain('boom')
    })
})

describe('handleSearchPeersCommand overflow probe', () => {
    beforeEach(() => {
        searchPeerSessions.mockReset()
        formatPeerSessionsList.mockReset()
        formatPeerSessionsList.mockReturnValue('formatted')
        initializeToken.mockClear()
        delete process.env[HAPI_SESSION_ID_ENV]
        delete process.env.HAPI_DISABLE_PEER_TOOLS
        vi.spyOn(console, 'log').mockImplementation(() => undefined)
        vi.spyOn(console, 'error').mockImplementation(() => undefined)
    })

    it('rejects a missing query before initializeToken', async () => {
        await expect(handleSearchPeersCommand([])).rejects.toMatchObject({
            code: 'bad_args',
            message: expect.stringContaining('missing query'),
        })
        expect(initializeToken).not.toHaveBeenCalled()
        expect(searchPeerSessions).not.toHaveBeenCalled()
    })

    it('rejects a whitespace-only query before initializeToken', async () => {
        await expect(handleSearchPeersCommand(['   '])).rejects.toMatchObject({
            code: 'bad_args',
        })
        expect(initializeToken).not.toHaveBeenCalled()
    })

    it('refuses HAPI_DISABLE_PEER_TOOLS before initializeToken', async () => {
        process.env.HAPI_DISABLE_PEER_TOOLS = '1'
        await expect(handleSearchPeersCommand(['hetzner'])).rejects.toMatchObject({
            code: 'disabled',
            message: expect.stringContaining('HAPI_DISABLE_PEER_TOOLS'),
        })
        expect(initializeToken).not.toHaveBeenCalled()
        expect(searchPeerSessions).not.toHaveBeenCalled()
        delete process.env.HAPI_DISABLE_PEER_TOOLS
    })

    it('fetches page+1 and sets hasMore when more matches than the displayed limit', async () => {
        const rows = Array.from({ length: 31 }, (_, i) => ({
            id: `id-${i}`,
            updatedAt: 1000 - i,
            active: false,
            metadata: { name: `peer ${i}`, path: `/tmp/${i}`, host: 'h', flavor: 'codex' as const },
        }))
        searchPeerSessions.mockResolvedValue(rows)

        await handleSearchPeersCommand(['hetzner'])

        expect(initializeToken).toHaveBeenCalledOnce()
        expect(searchPeerSessions).toHaveBeenCalledWith({
            query: 'hetzner',
            limit: 31, // peerListFetchLimit(30)
        })
        expect(formatPeerSessionsList).toHaveBeenCalledWith(rows, expect.objectContaining({
            maxRows: 30,
            hasMore: true,
            preserveOrder: true,
            dense: true,
        }))
    })

    it('does not claim overflow when the fetch fits the page', async () => {
        const rows = Array.from({ length: 10 }, (_, i) => ({
            id: `id-${i}`,
            updatedAt: 1000 - i,
            active: false,
            metadata: { name: `peer ${i}`, path: `/tmp/${i}`, host: 'h', flavor: 'codex' as const },
        }))
        searchPeerSessions.mockResolvedValue(rows)

        await handleSearchPeersCommand(['hetzner', '--limit', '30'])

        expect(formatPeerSessionsList).toHaveBeenCalledWith(rows, expect.objectContaining({
            maxRows: 30,
            hasMore: false,
        }))
    })

    it('passes a control-free emptyMessage while still searching with the raw query', async () => {
        const dirty = 'Scout\u001b[31m hetzner\u001b[0m\u0007'
        searchPeerSessions.mockResolvedValue([])

        await handleSearchPeersCommand([dirty])

        expect(searchPeerSessions).toHaveBeenCalledWith({
            query: dirty,
            limit: 31,
        })
        expect(formatPeerSessionsList).toHaveBeenCalledWith(
            [],
            expect.objectContaining({
                emptyMessage: "No peer sessions matched query 'Scout hetzner'.",
            })
        )
        const emptyMessage = (formatPeerSessionsList.mock.calls[0]?.[1] as { emptyMessage?: string } | undefined)
            ?.emptyMessage
        expect(emptyMessage).toBeTruthy()
        expect(emptyMessage).not.toMatch(/\u001b|\u0007/)
    })

    it('excludes the wrapped caller and pads the fetch like MCP search_peers', async () => {
        const callerId = 'caller-session-id'
        process.env[HAPI_SESSION_ID_ENV] = callerId
        const rows = [
            {
                id: callerId,
                updatedAt: 2000,
                active: true,
                metadata: { name: 'hetzner self', path: '/tmp/self', host: 'h', flavor: 'claude' as const },
            },
            {
                id: 'peer-1',
                updatedAt: 1000,
                active: false,
                metadata: { name: 'hetzner peer', path: '/tmp/peer', host: 'h', flavor: 'codex' as const },
            },
        ]
        searchPeerSessions.mockResolvedValue(rows)

        await handleSearchPeersCommand(['hetzner', '--limit', '1'])

        expect(searchPeerSessions).toHaveBeenCalledWith({
            query: 'hetzner',
            limit: 3, // peerListFetchLimit(1, { excludeCaller: true })
        })
        expect(formatPeerSessionsList).toHaveBeenCalledWith(
            [rows[1]],
            expect.objectContaining({
                maxRows: 1,
                hasMore: false,
                preserveOrder: true,
                dense: true,
            })
        )
    })

    it('treats a matching caller as overflow padding when the page is full of peers', async () => {
        const callerId = 'caller-session-id'
        process.env[HAPI_SESSION_ID_ENV] = callerId
        const rows = [
            {
                id: callerId,
                updatedAt: 3000,
                active: true,
                metadata: { name: 'hetzner self', path: '/tmp/self', host: 'h', flavor: 'claude' as const },
            },
            {
                id: 'peer-1',
                updatedAt: 2000,
                active: false,
                metadata: { name: 'hetzner a', path: '/tmp/a', host: 'h', flavor: 'codex' as const },
            },
            {
                id: 'peer-2',
                updatedAt: 1000,
                active: false,
                metadata: { name: 'hetzner b', path: '/tmp/b', host: 'h', flavor: 'codex' as const },
            },
        ]
        searchPeerSessions.mockResolvedValue(rows)

        await handleSearchPeersCommand(['hetzner', '--limit', '1'])

        expect(formatPeerSessionsList).toHaveBeenCalledWith(
            [rows[1], rows[2]],
            expect.objectContaining({
                maxRows: 1,
                hasMore: true,
            })
        )
    })

    it('caps wrapped max page at 498 so hub-capped fetches still show overflow', async () => {
        const callerId = 'caller-session-id'
        process.env[HAPI_SESSION_ID_ENV] = callerId
        const rows = Array.from({ length: 500 }, (_, i) => ({
            id: i === 0 ? callerId : `peer-${i}`,
            updatedAt: 10000 - i,
            active: false,
            metadata: { name: `hetzner ${i}`, path: `/tmp/${i}`, host: 'h', flavor: 'codex' as const },
        }))
        searchPeerSessions.mockResolvedValue(rows)

        await handleSearchPeersCommand(['hetzner', '--limit', '499'])

        expect(searchPeerSessions).toHaveBeenCalledWith({
            query: 'hetzner',
            limit: 500, // peerListFetchLimit(498, { excludeCaller: true })
        })
        const peers = rows.filter((row) => row.id !== callerId)
        expect(peers).toHaveLength(499)
        expect(formatPeerSessionsList).toHaveBeenCalledWith(
            peers,
            expect.objectContaining({
                maxRows: 498,
                hasMore: true,
            })
        )
    })
})
