import { afterEach, describe, expect, it, vi } from 'vitest'
import { SpawnPeerError } from '@/modules/spawnPeer/spawnPeer'
import { handleSpawnPeerCommand, parseSpawnPeerArgs, spawnPeerCommand } from './spawnPeer'

const hubMock = vi.hoisted(() => ({
    post: vi.fn(),
    get: vi.fn()
}))

vi.mock('axios', async (importOriginal) => {
    const actual = await importOriginal<typeof import('axios')>()
    return { ...actual, default: Object.assign(Object.create(actual.default), hubMock) }
})
vi.mock('@/ui/tokenInit', () => ({ initializeToken: vi.fn(async () => undefined) }))
vi.mock('@/persistence', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@/persistence')>()),
    readSettings: vi.fn(async () => ({ machineId: 'machine-local' }))
}))
vi.mock('@/api/auth', () => ({ getAuthToken: () => 'tok' }))

describe('parseSpawnPeerArgs', () => {
    it('parses --dir, --name, and positional message', () => {
        expect(parseSpawnPeerArgs([
            '--dir', '/tmp/project',
            '--name', 'Peer',
            'hello remit'
        ])).toEqual({
            help: false,
            directory: '/tmp/project',
            name: 'Peer',
            message: 'hello remit'
        })
    })

    it('parses --message-file, --agent, --session-type, and --wait', () => {
        expect(parseSpawnPeerArgs([
            '--dir', '/tmp/wt',
            '--name', 'Peer',
            '--message-file', 'brief.md',
            '--agent', 'cursor',
            '--session-type', 'worktree',
            '--wait', '30'
        ])).toEqual({
            help: false,
            directory: '/tmp/wt',
            name: 'Peer',
            messageFile: 'brief.md',
            agent: 'cursor',
            sessionType: 'worktree',
            waitActiveSecs: 30
        })
    })

    it('parses --machine UUID or hostname', () => {
        expect(parseSpawnPeerArgs([
            '--dir', '/tmp/wt',
            '--name', 'Peer',
            '--machine', 'oos-llm-lab',
            'hello remit'
        ])).toEqual({
            help: false,
            directory: '/tmp/wt',
            name: 'Peer',
            machine: 'oos-llm-lab',
            message: 'hello remit'
        })
        expect(parseSpawnPeerArgs([
            '--dir=/tmp/wt',
            '--name=Peer',
            '--machine=5f5a87e8-25b2-4732-ba4c-aba95f695bd7',
            'hello'
        ]).machine).toBe('5f5a87e8-25b2-4732-ba4c-aba95f695bd7')
    })

    it('accepts --agent museai as a creatable first-class flavor', () => {
        expect(parseSpawnPeerArgs([
            '--dir', '/tmp/muse',
            '--name', 'Jessica',
            '--agent', 'museai',
            '--permission-mode', 'default',
            'hello remit'
        ])).toMatchObject({
            agent: 'museai',
            permissionMode: 'default'
        })
    })

    it('parses --help', () => {
        expect(parseSpawnPeerArgs(['--help']).help).toBe(true)
    })

    it('rejects unknown flags', () => {
        expect(() => parseSpawnPeerArgs(['--host', 'evil'])).toThrow(SpawnPeerError)
    })

    it('rejects --session-type other than simple|worktree', () => {
        expect(() => parseSpawnPeerArgs([
            '--dir', '/tmp/x',
            '--name', 'P',
            '--session-type', 'relocate'
        ])).toThrow(SpawnPeerError)
    })
})

describe('handleSpawnPeerCommand', () => {
    it('rejects --name over 255 characters before touching the hub', async () => {
        await expect(handleSpawnPeerCommand([
            '--dir', '/tmp/project',
            '--name', 'n'.repeat(256),
            'do the work'
        ])).rejects.toMatchObject({ code: 'bad_args' })
    })
})

describe('spawnPeerCommand exit status', () => {
    afterEach(() => {
        vi.restoreAllMocks()
        hubMock.post.mockReset()
        hubMock.get.mockReset()
    })

    it('keeps exit status 1 when the spawn POST times out and the runner diagnostic is unavailable', async () => {
        hubMock.post.mockImplementation(async (url: string) => {
            if (url.endsWith('/api/auth')) {
                return { status: 200, data: { token: 'jwt' } }
            }
            throw Object.assign(new Error('timeout of 60000ms exceeded'), { code: 'ECONNABORTED' })
        })
        hubMock.get.mockImplementation(async (url: string) => {
            if (url.endsWith('/api/hub-settings')) {
                return { status: 200, data: { peerSpawnDefaults: { agent: 'claude', permissionMode: 'default', models: {} } } }
            }
            throw new Error('diagnostic lookup failed')
        })
        const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined)
        vi.spyOn(console, 'log').mockImplementation(() => undefined)
        const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
            throw new Error(`process.exit:${code ?? 'undefined'}`)
        }) as never)

        await expect(spawnPeerCommand.run({
            commandArgs: ['--dir', '/tmp', '--machine', '11111111-1111-4111-8111-111111111111', '--name', 'Peer', 'do the work']
        } as never)).rejects.toThrow('process.exit:1')

        expect(exit).toHaveBeenCalledWith(1)
        expect(stderr.mock.calls.flat().join(' ')).toContain('timeout of 60000ms exceeded')
    })
})
