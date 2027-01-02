import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, rm, symlink, writeFile } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import { RpcHandlerManager } from '../../../api/rpc/RpcHandlerManager'
import { registerRipgrepHandlers } from './ripgrep'

const { runFileSearchMock, runMock } = vi.hoisted(() => ({ runFileSearchMock: vi.fn(), runMock: vi.fn() }))

vi.mock('@/modules/ripgrep/index', () => ({
    run: runMock,
    runFileSearch: runFileSearchMock,
}))

describe('ripgrep RPC handlers', () => {
    it('passes AbortError through without logging it as a ripgrep failure', async () => {
        const rootDir = await createTempDir('hapi-ripgrep-abort')
        const logs: unknown[] = []
        try {
            const manager = new RpcHandlerManager({
                scopePrefix: 'session-test',
                logger: (...args) => logs.push(args)
            })
            registerRipgrepHandlers(manager, rootDir)

            const abortError = new Error('Request aborted')
            abortError.name = 'AbortError'
            runFileSearchMock.mockRejectedValueOnce(abortError)

            const response = await manager.handleRequest({
                method: 'session-test:ripgrep',
                params: JSON.stringify({
                    args: ['--files'],
                    cwd: rootDir,
                    fileSearch: { query: 'src', limit: 1 }
                }),
                requestId: 'ripgrep-cancel'
            })

            expect(response).toBe(JSON.stringify({ error: 'Request aborted' }))
            expect(logs).toEqual([])
        } finally {
            await rm(rootDir, { recursive: true, force: true })
        }
    })
})
async function createTempDir(prefix: string): Promise<string> {
    const path = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`)
    await mkdir(path, { recursive: true })
    return path
}

describe('ripgrep RPC handler path containment', () => {
    let rootDir: string
    let outsideDir: string

    beforeEach(async () => {
        if (rootDir) await rm(rootDir, { recursive: true, force: true })
        if (outsideDir) await rm(outsideDir, { recursive: true, force: true })
        rootDir = await createTempDir('hapi-ripgrep-handler')
        outsideDir = await createTempDir('hapi-ripgrep-handler-outside')
        await writeFile(join(outsideDir, 'secret.txt'), 'secret')
        runFileSearchMock.mockReset()
        runFileSearchMock.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' })
    })

    it('rejects an explicit directory symlink before spawning ripgrep', async () => {
        try {
            await symlink(outsideDir, join(rootDir, 'linked'), 'junction')
        } catch {
            return
        }

        const rpc = new RpcHandlerManager({ scopePrefix: 'session-test' })
        registerRipgrepHandlers(rpc, rootDir)
        const response = await rpc.handleRequest({
            method: 'session-test:ripgrep',
            params: JSON.stringify({
                args: ['--files', '--', 'linked'],
                cwd: rootDir,
                fileSearch: { query: '', limit: 50 }
            })
        })

        const parsed = JSON.parse(response) as { success: boolean; error?: string }
        expect(parsed.success).toBe(false)
        expect(parsed.error).toBe('Invalid file search path')
        expect(runFileSearchMock).not.toHaveBeenCalled()
    })

    it('serves a file search from one abortable ripgrep run', async () => {
        const rpc = new RpcHandlerManager({ scopePrefix: 'session-test' })
        registerRipgrepHandlers(rpc, rootDir)
        const response = await rpc.handleRequest({
            method: 'session-test:ripgrep',
            params: JSON.stringify({
                args: ['--files'],
                cwd: rootDir,
                fileSearch: { query: 'src', limit: 1 }
            }),
            requestId: 'ripgrep-single-run'
        })

        expect(JSON.parse(response).success).toBe(true)
        expect(runMock).not.toHaveBeenCalled()
        expect(runFileSearchMock).toHaveBeenCalledOnce()
        expect(runFileSearchMock.mock.calls[0]?.[0]).toEqual(['--files'])
        expect(runFileSearchMock.mock.calls[0]?.[2]).toBeInstanceOf(AbortSignal)
    })
})
