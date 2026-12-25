import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { RPC_METHODS } from '@hapi/protocol/rpcMethods'
import { MachinePathPolicy } from '@/api/machinePathPolicy'
import { RpcHandlerManager } from '@/api/rpc/RpcHandlerManager'
import { GENERATED_MEDIA_CACHE_MARKER } from './generatedImages'
import { registerDirectoryHandlers } from './handlers/directories'
import { registerRipgrepHandlers } from './handlers/ripgrep'
import { registerWorkspaceFileHandlers } from './workspaceFileHandlers'

const SNAPSHOT = `${'a'.repeat(64)}.bin`

// The hub asks the live session first and falls back to the runner, so both
// must hide a cache that another CLI process placed inside the workspace.
describe('generated media cache exclusion', () => {
    let root: string
    let rpc: RpcHandlerManager

    const call = async (method: string, params: Record<string, unknown>) => JSON.parse(await rpc.handleRequest({
        method: `scope:${method}`,
        params: JSON.stringify({ cwd: root, ...params }),
    })) as Record<string, any>

    beforeEach(async () => {
        root = await mkdtemp(join(tmpdir(), 'hapi-cache-exclusion-'))
        await mkdir(join(root, 'cache', 'generated-media'), { recursive: true })
        await writeFile(join(root, 'cache', 'generated-media', GENERATED_MEDIA_CACHE_MARKER), '')
        await writeFile(join(root, 'cache', 'generated-media', SNAPSHOT), 'SNAPSHOT_BYTES')
        await mkdir(join(root, 'visible'))
        await writeFile(join(root, 'visible', 'mine.bin'), 'visible')
        rpc = new RpcHandlerManager({ scopePrefix: 'scope' })
        registerDirectoryHandlers(rpc, root)
        registerRipgrepHandlers(rpc, root)
        registerWorkspaceFileHandlers(rpc, new MachinePathPolicy({ workspaceRoots: [root] }))
    })

    afterEach(async () => {
        await rm(root, { recursive: true, force: true })
    })

    it.each([
        ['active session', RPC_METHODS.ListDirectory],
        ['runner', RPC_METHODS.WorkspaceListDirectory],
    ])('hides the cache from %s listings', async (_, method) => {
        const parent = await call(method, { path: 'cache' })
        expect(parent.success).toBe(true)
        expect(parent.entries).toEqual([])
        expect((await call(method, { path: 'cache/generated-media' })).success).toBe(false)
    })

    it.each([
        ['active session', RPC_METHODS.StatFiles],
        ['runner', RPC_METHODS.WorkspaceStatFiles],
    ])('returns no snapshot metadata from %s stat', async (_, method) => {
        const response = await call(method, { paths: [`cache/generated-media/${SNAPSHOT}`] })
        expect(response.entries?.[0]?.size).toBeUndefined()
        expect(response.entries?.[0]?.modified).toBeUndefined()
    })

    it.each([
        ['active session', RPC_METHODS.Ripgrep],
        ['runner', RPC_METHODS.WorkspaceRipgrep],
    ])('filters %s searches before applying the result limit', async (_, method) => {
        const files = await call(method, { args: ['--files', '--sort', 'path'], fileSearch: { query: 'bin', limit: 1 } })
        expect(files.success).toBe(true)
        expect(files.stdout.trim().replaceAll('\\', '/')).toBe('visible/mine.bin')

        const content = await call(method, { args: ['SNAPSHOT_BYTES', '.'] })
        expect(content.success).toBe(true)
        expect(content.stdout).toBe('')

        expect((await call(method, { args: ['--files', '--', 'cache/generated-media'] })).success).toBe(false)
    })

    it('omits the cache from the active-session directory tree', async () => {
        const response = await call(RPC_METHODS.GetDirectoryTree, { path: '', maxDepth: 5 })
        expect(response.success).toBe(true)
        expect(JSON.stringify(response.tree)).not.toContain('generated-media')
        expect(JSON.stringify(response.tree)).toContain('mine.bin')
    })
})
