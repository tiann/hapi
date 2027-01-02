import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RPC_METHODS } from '@hapi/protocol/rpcMethods'
import { gitEnv } from '@/utils/git'
import { RpcHandlerManager } from '../../../api/rpc/RpcHandlerManager'
import { registerGitHandlers } from './git'

describe('git RPC handlers', () => {
    let rootDir: string
    let rpc: RpcHandlerManager

    const git = (...args: string[]) => execFileSync('git', args, { cwd: rootDir, env: gitEnv() })
    const call = async (method: string, params: unknown = {}) => {
        const response = await rpc.handleRequest({
            method: `session-test:${method}`,
            params: JSON.stringify(params)
        })
        return JSON.parse(response) as { success: boolean; stdout: string }
    }

    beforeEach(async () => {
        rootDir = await mkdtemp(join(tmpdir(), 'hapi-git-handler-'))
        rpc = new RpcHandlerManager({ scopePrefix: 'session-test' })
        registerGitHandlers(rpc, rootDir)
    })

    afterEach(async () => {
        vi.unstubAllEnvs()
        await rm(rootDir, { recursive: true, force: true })
    })

    it('reports non-ASCII file names unescaped', async () => {
        git('init', '-q')
        await writeFile(join(rootDir, '中文.txt'), 'one\n')
        git('add', '.')
        git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'init')
        await writeFile(join(rootDir, '中文.txt'), 'one\ntwo\n')
        await writeFile(join(rootDir, 'é.txt'), 'new\n')

        const status = await call(RPC_METHODS.GitStatus)
        expect(status.stdout).toMatch(/^1 \.M .+ 中文\.txt$/m)
        expect(status.stdout).toMatch(/^\? é\.txt$/m)

        const numstat = await call(RPC_METHODS.GitDiffNumstat)
        expect(numstat.stdout).toBe('1\t0\t中文.txt\n')

        const diff = await call(RPC_METHODS.GitDiffFile, { filePath: '中文.txt' })
        expect(diff.stdout).toContain('+++ b/中文.txt')
    })

    it('reports on the session directory when GIT_DIR points at another repository', async () => {
        const other = join(rootDir, 'other')
        git('init', '-q')
        git('init', '-q', other)
        await writeFile(join(rootDir, 'mine.txt'), 'new\n')
        await writeFile(join(other, 'other.txt'), 'new\n')
        vi.stubEnv('GIT_DIR', join(other, '.git'))
        vi.stubEnv('GIT_WORK_TREE', other)

        const status = await call(RPC_METHODS.GitStatus)
        expect(status.stdout).toMatch(/^\? mine\.txt$/m)
        expect(status.stdout).not.toContain('other.txt')
    })
})
