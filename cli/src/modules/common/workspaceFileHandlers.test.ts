import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { RPC_METHODS } from '@hapi/protocol/rpcMethods'
import { RpcHandlerManager } from '@/api/rpc/RpcHandlerManager'
import { MachinePathPolicy } from '@/api/machinePathPolicy'
import { configuration } from '@/configuration'
import {
    clearGeneratedImages,
    flushGeneratedImageDiskWritesForTesting,
    registerGeneratedImage,
    resetGeneratedMediaSessionForTesting,
    setGeneratedMediaSession
} from './generatedImages'
import { MAX_WORKSPACE_FILE_BYTES, registerWorkspaceFileHandlers, type WorkspaceFilePathPolicy } from './workspaceFileHandlers'

const execFileAsync = promisify(execFile)

async function callWorkspaceHandler(
    rpc: RpcHandlerManager,
    method: string,
    params: unknown,
): Promise<Record<string, unknown>> {
    const response = await rpc.handleRequest({
        method: `machine-test:${method}`,
        params: JSON.stringify(params),
    })
    return JSON.parse(response) as Record<string, unknown>
}

async function callCancelledWorkspaceHandler(
    rpc: RpcHandlerManager,
    method: string,
    params: unknown,
): Promise<Record<string, unknown>> {
    const requestId = `cancel-${method}`
    const pending = rpc.handleRequest({
        requestId,
        method: `machine-test:${method}`,
        params: JSON.stringify(params),
    })
    rpc.cancelRequest(requestId)
    const response = await pending
    return JSON.parse(response) as Record<string, unknown>
}

describe('workspace file RPC handlers', () => {
    let rootDir: string
    let rpc: RpcHandlerManager

    beforeEach(async () => {
        rootDir = await mkdtemp(join(tmpdir(), 'hapi-workspace-file-handler-'))
        await mkdir(join(rootDir, 'src'))
        await writeFile(join(rootDir, 'src', 'index.ts'), 'export const answer = 42\n')
        await writeFile(join(rootDir, '.env.example'), 'EXAMPLE=true\n')

        rpc = new RpcHandlerManager({ scopePrefix: 'machine-test' })
        const pathPolicy = new MachinePathPolicy({ workspaceRoots: [rootDir] })
        registerWorkspaceFileHandlers(rpc, pathPolicy)
    })

    afterEach(async () => {
        await rm(rootDir, { recursive: true, force: true })
    })

    it('registers all read-only workspace operations on the machine scope', () => {
        expect(rpc.hasHandler(RPC_METHODS.WorkspaceReadFile)).toBe(true)
        expect(rpc.hasHandler(RPC_METHODS.WorkspaceListDirectory)).toBe(true)
        expect(rpc.hasHandler(RPC_METHODS.WorkspaceStatFiles)).toBe(true)
        expect(rpc.hasHandler(RPC_METHODS.WorkspaceGitStatus)).toBe(true)
        expect(rpc.hasHandler(RPC_METHODS.WorkspaceGitDiffNumstat)).toBe(true)
        expect(rpc.hasHandler(RPC_METHODS.WorkspaceGitDiffFile)).toBe(true)
        expect(rpc.hasHandler(RPC_METHODS.WorkspaceRipgrep)).toBe(true)
    })

    it('lists, reads, and stats files beneath the requested workspace', async () => {
        const list = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceListDirectory, {
            cwd: rootDir,
            path: '',
        })
        expect(list.success).toBe(true)
        expect((list.entries as Array<{ name: string }>).map((entry) => entry.name).sort()).toEqual([
            '.env.example',
            'src',
        ])

        const read = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceReadFile, {
            cwd: rootDir,
            path: 'src/index.ts',
        })
        expect(read).toMatchObject({
            success: true,
            content: Buffer.from('export const answer = 42\n').toString('base64'),
            size: 25,
        })
        expect(read.modified).toEqual(expect.any(Number))

        const stats = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceStatFiles, {
            cwd: rootDir,
            paths: ['src/index.ts', 'missing.ts'],
        })
        expect(stats).toMatchObject({
            success: true,
            entries: [
                { path: 'src/index.ts', size: 25 },
                { path: 'missing.ts' },
            ],
        })
    })

    it('honors cancellation before starting workspace metadata work', async () => {
        const response = await callCancelledWorkspaceHandler(rpc, RPC_METHODS.WorkspaceStatFiles, {
            cwd: rootDir,
            paths: Array.from({ length: 64 }, (_, index) => `src/file-${index}.ts`),
        })

        expect(response).toEqual({ error: 'Request aborted' })
    })

    it('honors cancellation before spawning a workspace file search', async () => {
        const response = await callCancelledWorkspaceHandler(rpc, RPC_METHODS.WorkspaceRipgrep, {
            cwd: rootDir,
            args: ['--files'],
            fileSearch: { query: '*.ts', limit: 10 },
        })

        expect(response).toEqual({ error: 'Request aborted' })
    })

    it('classifies archived-session workspace files and directories for path search', async () => {
        const stats = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceStatFiles, {
            cwd: rootDir,
            paths: ['src/index.ts', 'src', 'missing.ts'],
        })

        expect(stats).toMatchObject({
            success: true,
            entries: [
                { path: 'src/index.ts', type: 'file', size: 25 },
                { path: 'src', type: 'directory' },
                { path: 'missing.ts' },
            ],
        })
    })

    it('rejects oversized and non-regular files before reading them', async () => {
        const oversizedPath = join(rootDir, 'oversized.bin')
        await writeFile(oversizedPath, '')
        await truncate(oversizedPath, MAX_WORKSPACE_FILE_BYTES + 1)

        const oversized = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceReadFile, {
            cwd: rootDir,
            path: 'oversized.bin',
        })
        expect(oversized).toEqual({ success: false, error: 'File is too large to display inline', reason: 'too-large', size: MAX_WORKSPACE_FILE_BYTES + 1 })

        const directoryPath = join(rootDir, 'not-a-file')
        await mkdir(directoryPath)
        const directory = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceReadFile, {
            cwd: rootDir,
            path: 'not-a-file',
        })
        expect(directory).toEqual({ success: false, error: 'Path is not a regular file', reason: 'not-regular-file' })

        if (process.platform !== 'win32') {
            const fifoPath = join(rootDir, 'named-pipe')
            await execFileAsync('mkfifo', [fifoPath])
            const fifo = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceReadFile, {
                cwd: rootDir,
                path: 'named-pipe',
            })
            expect(fifo).toEqual({ success: false, error: 'Path is not a regular file', reason: 'not-regular-file' })
        }
    })

    it('passes workspace paths to the runner policy without trimming them', async () => {
        const checkedPaths: string[] = []
        const pathPolicy: WorkspaceFilePathPolicy = {
            resolveForCheck: async (path) => {
                checkedPaths.push(path)
                return rootDir
            },
            isWithinSpawnRoots: () => true,
        }
        rpc = new RpcHandlerManager({ scopePrefix: 'machine-test' })
        registerWorkspaceFileHandlers(rpc, pathPolicy)

        const workspacePath = `${rootDir} `
        const result = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceListDirectory, {
            cwd: workspacePath,
            path: '',
        })

        expect(result.success).toBe(true)
        expect(checkedPaths[0]).toBe(workspacePath)
    })

    it('allows valid workspace paths beginning with two dots', async () => {
        await writeFile(join(rootDir, '..notes.txt'), 'notes\n')
        await mkdir(join(rootDir, '..assets'))
        await writeFile(join(rootDir, '..assets', 'file.txt'), 'asset\n')

        const note = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceReadFile, {
            cwd: rootDir,
            path: '..notes.txt',
        })
        expect(note).toMatchObject({
            success: true,
            content: Buffer.from('notes\n').toString('base64'),
        })

        const asset = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceReadFile, {
            cwd: rootDir,
            path: '..assets/file.txt',
        })
        expect(asset).toMatchObject({
            success: true,
            content: Buffer.from('asset\n').toString('base64'),
        })
    })

    // POSIX keeps such a link dangling because it walks the target literally; Windows normalizes the
    // `..` before touching the filesystem, so the link resolves there and nothing is substituted.
    it.skipIf(process.platform === 'win32')('does not serve a different file through a dangling link', async () => {
        await writeFile(join(rootDir, 'chart.png'), 'real-chart')
        const link = join(rootDir, 'link.png')
        try {
            await symlink('missing/../chart.png', link, 'file')
        } catch {
            return
        }

        const read = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceReadFile, {
            cwd: rootDir,
            path: 'link.png',
        })
        expect(read.success).toBe(false)
        expect(read.reason).toBe('not-found')
    })

    it('validates the canonical path it reads', async () => {
        const outsideDir = await mkdtemp(join(tmpdir(), 'hapi-workspace-file-leak-'))
        try {
            await writeFile(join(outsideDir, 'secret.txt'), 'secret')
            const link = join(rootDir, 'leak.png')
            try {
                await symlink(join(outsideDir, 'secret.txt'), link, 'file')
            } catch {
                return
            }

            const read = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceReadFile, {
                cwd: rootDir,
                path: 'leak.png',
            })
            expect(read).toEqual({ success: false, error: 'Path is outside workspace roots', reason: 'outside-workspace' })
        } finally {
            await rm(outsideDir, { recursive: true, force: true })
        }
    })

    it('keeps the workspace denial when a path component is a file', async () => {
        const outsideDir = await mkdtemp(join(tmpdir(), 'hapi-workspace-file-enotdir-'))
        try {
            await writeFile(join(outsideDir, 'secret.txt'), 'secret')
            const link = join(rootDir, 'filelink.png')
            try {
                await symlink(join(outsideDir, 'secret.txt'), link, 'file')
            } catch {
                return
            }

            // A child beneath a link to a regular file cannot be traversed, but the link itself
            // still shows the path belongs outside the workspace.
            const read = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceReadFile, {
                cwd: rootDir,
                path: 'filelink.png/child.png',
            })
            expect(read).toEqual({ success: false, error: 'Path is outside workspace roots', reason: 'outside-workspace' })
        } finally {
            await rm(outsideDir, { recursive: true, force: true })
        }
    })

    // A prefix the account can see but not traverse fails the whole resolution with EACCES, while
    // the nearest resolvable ancestor still says where the file would live.
    const cannotProduceEacces = process.platform === 'win32'
        || (typeof process.getuid === 'function' && process.getuid() === 0)
    it.skipIf(cannotProduceEacces)('keeps the workspace denial when a link target cannot be traversed', async () => {
        const outsideDir = await mkdtemp(join(tmpdir(), 'hapi-workspace-file-eacces-'))
        const secretDir = join(outsideDir, 'secret')
        try {
            await mkdir(secretDir)
            await writeFile(join(secretDir, 'chart.png'), 'secret')
            try {
                await symlink(secretDir, join(rootDir, 'denied'), 'dir')
            } catch {
                return
            }
            await chmod(secretDir, 0o000)

            const read = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceReadFile, {
                cwd: rootDir,
                path: 'denied/chart.png',
            })
            expect(read).toEqual({ success: false, error: 'Path is outside workspace roots', reason: 'outside-workspace' })

            // The link itself resolves inside the workspace, but its destination does not.
            await symlink(join(secretDir, 'chart.png'), join(rootDir, 'linked.png'))
            const linked = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceReadFile, {
                cwd: rootDir,
                path: 'linked.png',
            })
            expect(linked).toEqual({ success: false, error: 'Path is outside workspace roots', reason: 'outside-workspace' })
        } finally {
            await chmod(secretDir, 0o755).catch(() => undefined)
            await rm(outsideDir, { recursive: true, force: true })
        }
    })

    it('rejects workspace roots outside the runner allowlist', async () => {
        const outsideDir = await mkdtemp(join(tmpdir(), 'hapi-workspace-file-outside-'))
        try {
            await writeFile(join(outsideDir, 'secret.txt'), 'secret')
            const result = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceReadFile, {
                cwd: outsideDir,
                path: 'secret.txt',
            })
            expect(result).toEqual({ success: false, error: 'Path is outside workspace roots', reason: 'outside-workspace' })
        } finally {
            await rm(outsideDir, { recursive: true, force: true })
        }
    })

    it('rejects file paths that escape the session workspace', async () => {
        const outsideFile = join(tmpdir(), `hapi-workspace-file-secret-${Date.now()}.txt`)
        await writeFile(outsideFile, 'secret')
        try {
            rpc = new RpcHandlerManager({ scopePrefix: 'machine-test' })
            registerWorkspaceFileHandlers(rpc, new MachinePathPolicy({ workspaceRoots: [tmpdir()] }))
            const result = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceReadFile, {
                cwd: rootDir,
                path: `../${outsideFile.split(/[\\/]/).pop()}`,
            })
            expect(result).toEqual({ success: false, error: 'Path is outside the session workspace', reason: 'outside-workspace' })
        } finally {
            await rm(outsideFile, { force: true })
        }
    })

    it('runs Git and ripgrep against the requested workspace without a session CLI', async () => {
        await execFileAsync('git', ['init', '-q'], { cwd: rootDir })
        await execFileAsync('git', ['add', '.'], { cwd: rootDir })
        await execFileAsync('git', [
            '-c', 'user.name=HAPI test',
            '-c', 'user.email=hapi-test@example.invalid',
            'commit', '-qm', 'initial'
        ], { cwd: rootDir })
        await writeFile(join(rootDir, 'src', 'index.ts'), 'export const answer = 43\n')

        const status = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceGitStatus, { cwd: rootDir })
        expect(status).toMatchObject({ success: true })
        expect(status.stdout).toContain('src/index.ts')

        const diffNumstat = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceGitDiffNumstat, {
            cwd: rootDir,
            staged: false,
        })
        expect(diffNumstat).toMatchObject({ success: true })
        expect(diffNumstat.stdout).toContain('src/index.ts')

        const diffFile = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceGitDiffFile, {
            cwd: rootDir,
            filePath: 'src/index.ts',
            staged: false,
        })
        expect(diffFile).toMatchObject({ success: true })
        expect(diffFile.stdout).toContain('diff --git')

        const ripgrep = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceRipgrep, {
            cwd: rootDir,
            args: ['--files'],
            fileSearch: { query: 'src/*.ts', limit: 10 },
        })
        expect(ripgrep).toMatchObject({ success: true })
        expect(String(ripgrep.stdout).replaceAll('\\', '/')).toContain('src/index.ts')
    })

    it('keeps Git fallback operations inside a nested session workspace', async () => {
        const workspaceDir = join(rootDir, 'nested-workspace')
        await mkdir(workspaceDir)
        await writeFile(join(rootDir, 'sibling.txt'), 'sibling initial\n')
        await writeFile(join(workspaceDir, 'inside.txt'), 'inside initial\n')

        await execFileAsync('git', ['init', '-q'], { cwd: rootDir })
        await execFileAsync('git', ['add', '.'], { cwd: rootDir })
        await execFileAsync('git', [
            '-c', 'user.name=HAPI test',
            '-c', 'user.email=hapi-test@example.invalid',
            'commit', '-qm', 'initial'
        ], { cwd: rootDir })

        await writeFile(join(rootDir, 'sibling.txt'), 'sibling changed\n')
        await writeFile(join(workspaceDir, 'inside.txt'), 'inside changed\n')

        const status = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceGitStatus, { cwd: workspaceDir })
        expect(status).toMatchObject({ success: true })
        expect(String(status.stdout)).toContain('inside.txt')
        expect(String(status.stdout)).not.toContain('sibling.txt')

        const unstagedNumstat = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceGitDiffNumstat, {
            cwd: workspaceDir,
            staged: false,
        })
        expect(unstagedNumstat).toMatchObject({ success: true })
        expect(String(unstagedNumstat.stdout)).toContain('inside.txt')
        expect(String(unstagedNumstat.stdout)).not.toContain('sibling.txt')

        await execFileAsync('git', ['add', join('nested-workspace', 'inside.txt')], { cwd: rootDir })
        await writeFile(join(workspaceDir, 'inside.txt'), 'inside staged and changed\n')
        const stagedNumstat = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceGitDiffNumstat, {
            cwd: workspaceDir,
            staged: true,
        })
        expect(stagedNumstat).toMatchObject({ success: true })
        expect(String(stagedNumstat.stdout)).toContain('inside.txt')
        expect(String(stagedNumstat.stdout)).not.toContain('sibling.txt')

        const insideDiff = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceGitDiffFile, {
            cwd: workspaceDir,
            filePath: 'inside.txt',
            staged: false,
        })
        expect(insideDiff).toMatchObject({ success: true })
        expect(String(insideDiff.stdout)).toContain('inside staged and changed')

        for (const filePath of [':(top)sibling.txt', ':(exclude)sibling.txt']) {
            const escapedDiff = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceGitDiffFile, {
                cwd: workspaceDir,
                filePath,
                staged: false,
            })
            expect(escapedDiff).toMatchObject({ success: true })
            expect(String(escapedDiff.stdout)).not.toContain('sibling changed')
        }
    })

    it('blocks reading, listing, statting, and searching the generated media cache when a workspace contains it', async () => {
        const prevCacheDir = process.env.HAPI_GENERATED_MEDIA_CACHE_DIR
        const prevToken = configuration.cliApiToken
        const cacheBaseDir = join(rootDir, '.hapi', 'cache')
        try {
            process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = cacheBaseDir
            configuration._setCliApiToken('workspace-cache-test')
            resetGeneratedMediaSessionForTesting()
            setGeneratedMediaSession('owner-session')
            registerGeneratedImage({
                id: 'owner-secret-image',
                path: 'secret.png',
                mimeType: 'image/png',
                bytes: Buffer.from('TOP_SECRET_MEDIA_BYTES'),
                sessionId: 'owner-session',
            })
            await flushGeneratedImageDiskWritesForTesting()
            await writeFile(join(cacheBaseDir, 'sibling-visible.txt'), 'visible')

            const mediaDir = join(cacheBaseDir, 'generated-media')
            const { readdir } = await import('node:fs/promises')
            const binName = (await readdir(mediaDir)).find((name) => name.endsWith('.bin'))
            expect(binName).toBeTruthy()
            await symlink(mediaDir, join(cacheBaseDir, 'media-link'), process.platform === 'win32' ? 'junction' : 'dir').catch(() => undefined)

            const readDirect = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceReadFile, {
                cwd: rootDir,
                path: `.hapi/cache/generated-media/${binName}`,
            })
            expect(readDirect).toMatchObject({ success: false, reason: 'outside-workspace' })

            const readLink = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceReadFile, {
                cwd: rootDir,
                path: `.hapi/cache/media-link/${binName}`,
            })
            expect(readLink).toMatchObject({ success: false, reason: 'outside-workspace' })

            const listCacheDir = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceListDirectory, {
                cwd: rootDir,
                path: '.hapi/cache/generated-media',
            })
            expect(listCacheDir.success).toBe(false)

            const listParent = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceListDirectory, {
                cwd: rootDir,
                path: '.hapi/cache',
            })
            expect(listParent.success).toBe(true)
            expect((listParent.entries as Array<{ name: string }>).map((e) => e.name)).toEqual(['sibling-visible.txt'])

            const statSnapshot = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceStatFiles, {
                cwd: rootDir,
                paths: [`.hapi/cache/generated-media/${binName}`],
            })
            expect(statSnapshot.success).toBe(false)

            const statMediaDir = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceStatFiles, {
                cwd: rootDir,
                paths: ['.hapi/cache/generated-media'],
            })
            expect(statMediaDir.success).toBe(false)

            const rgInCache = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceRipgrep, {
                cwd: mediaDir,
                args: ['--files'],
            })
            expect(rgInCache.success).toBe(false)

            const rgExplicitPath = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceRipgrep, {
                cwd: rootDir,
                args: ['--files', '.hapi/cache/generated-media'],
            })
            expect(rgExplicitPath.success).toBe(false)

            const rgExplicitAfterSeparator = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceRipgrep, {
                cwd: rootDir,
                args: ['TOP_SECRET_MEDIA_BYTES', '--', `.hapi/cache/generated-media/${binName}`],
            })
            expect(rgExplicitAfterSeparator.success).toBe(false)

            const rgParentFiles = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceRipgrep, {
                cwd: rootDir,
                args: ['--files', '--hidden', '--no-ignore'],
                fileSearch: { query: 'generated-media', limit: 20 },
            })
            expect(rgParentFiles.success).toBe(true)
            expect(String(rgParentFiles.stdout)).not.toContain('generated-media')

            const rgParentContent = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceRipgrep, {
                cwd: rootDir,
                args: ['--hidden', '--no-ignore', 'TOP_SECRET_MEDIA_BYTES', '.'],
            })
            expect(rgParentContent.success).toBe(true)
            expect(String(rgParentContent.stdout)).not.toContain('TOP_SECRET_MEDIA_BYTES')

            const rgParentSibling = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceRipgrep, {
                cwd: rootDir,
                args: ['--hidden', '--no-ignore', 'visible', '.'],
            })
            expect(rgParentSibling.success).toBe(true)
            expect(String(rgParentSibling.stdout)).toContain('sibling-visible.txt')
        } finally {
            clearGeneratedImages()
            await flushGeneratedImageDiskWritesForTesting()
            resetGeneratedMediaSessionForTesting()
            configuration._setCliApiToken(prevToken)
            if (prevCacheDir === undefined) delete process.env.HAPI_GENERATED_MEDIA_CACHE_DIR
            else process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = prevCacheDir
        }
    })

    it('isolates another process custom cache directory inside the shared workspace across read, list, stat, and ripgrep', async () => {
        const prevCacheDir = process.env.HAPI_GENERATED_MEDIA_CACHE_DIR
        const prevHome = process.env.HAPI_HOME
        const prevToken = configuration.cliApiToken
        const processACacheBase = join(rootDir, 'custom-cache-a')
        const processBHome = join(rootDir, 'default-home-b')
        try {
            // Process A writes a snapshot into a custom cache directory inside the shared workspace.
            process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = processACacheBase
            configuration._setCliApiToken('cross-process-cache-test')
            resetGeneratedMediaSessionForTesting()
            setGeneratedMediaSession('process-a-session')
            registerGeneratedImage({
                id: 'process-a-secret-image',
                path: 'secret-a.png',
                mimeType: 'image/png',
                bytes: Buffer.from('CROSS_PROCESS_SECRET_BYTES'),
                sessionId: 'process-a-session',
            })
            await flushGeneratedImageDiskWritesForTesting()
            await writeFile(join(processACacheBase, 'normal-sibling.txt'), 'sibling-readable')

            const mediaDir = join(processACacheBase, 'generated-media')
            const { readdir } = await import('node:fs/promises')
            const binName = (await readdir(mediaDir)).find((name) => name.endsWith('.bin'))
            expect(binName).toBeTruthy()
            await symlink(mediaDir, join(rootDir, 'linked-cache-a'), process.platform === 'win32' ? 'junction' : 'dir').catch(() => undefined)

            // Process B switches back to default HAPI_HOME layout.
            delete process.env.HAPI_GENERATED_MEDIA_CACHE_DIR
            process.env.HAPI_HOME = processBHome

            const readDirect = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceReadFile, {
                cwd: rootDir,
                path: `custom-cache-a/generated-media/${binName}`,
            })
            expect(readDirect).toMatchObject({ success: false, reason: 'outside-workspace' })

            const readLink = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceReadFile, {
                cwd: rootDir,
                path: `linked-cache-a/${binName}`,
            })
            expect(readLink).toMatchObject({ success: false, reason: 'outside-workspace' })

            const readSibling = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceReadFile, {
                cwd: rootDir,
                path: 'custom-cache-a/normal-sibling.txt',
            })
            expect(readSibling).toMatchObject({
                success: true,
                content: Buffer.from('sibling-readable').toString('base64'),
            })

            const listCacheDir = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceListDirectory, {
                cwd: rootDir,
                path: 'custom-cache-a/generated-media',
            })
            expect(listCacheDir.success).toBe(false)

            const listParent = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceListDirectory, {
                cwd: rootDir,
                path: 'custom-cache-a',
            })
            expect(listParent.success).toBe(true)
            expect((listParent.entries as Array<{ name: string }>).map((e) => e.name)).toEqual(['normal-sibling.txt'])

            const listRoot = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceListDirectory, {
                cwd: rootDir,
                path: '',
            })
            expect(listRoot.success).toBe(true)
            expect((listRoot.entries as Array<{ name: string }>).map((e) => e.name)).not.toContain('linked-cache-a')

            const statSnapshot = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceStatFiles, {
                cwd: rootDir,
                paths: [`custom-cache-a/generated-media/${binName}`],
            })
            expect(statSnapshot.success).toBe(false)

            const statMediaDir = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceStatFiles, {
                cwd: rootDir,
                paths: ['custom-cache-a/generated-media'],
            })
            expect(statMediaDir.success).toBe(false)

            const rgFiles = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceRipgrep, {
                cwd: rootDir,
                args: ['--files', '--hidden', '--no-ignore', '--glob', '*.bin'],
                fileSearch: { query: 'bin', limit: 20 },
            })
            expect(rgFiles.success).toBe(true)
            expect(String(rgFiles.stdout)).not.toContain(binName!)

            const rgContent = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceRipgrep, {
                cwd: rootDir,
                args: ['--hidden', '--no-ignore', 'CROSS_PROCESS_SECRET_BYTES', '.'],
            })
            expect(rgContent.success).toBe(true)
            expect(String(rgContent.stdout)).not.toContain('CROSS_PROCESS_SECRET_BYTES')

            const rgExplicit = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceRipgrep, {
                cwd: rootDir,
                args: ['--files', 'custom-cache-a/generated-media'],
            })
            expect(rgExplicit.success).toBe(false)

            const rgSibling = await callWorkspaceHandler(rpc, RPC_METHODS.WorkspaceRipgrep, {
                cwd: rootDir,
                args: ['--hidden', '--no-ignore', 'sibling-readable', '.'],
            })
            expect(rgSibling.success).toBe(true)
            expect(String(rgSibling.stdout)).toContain('normal-sibling.txt')
        } finally {
            clearGeneratedImages()
            await flushGeneratedImageDiskWritesForTesting()
            resetGeneratedMediaSessionForTesting()
            configuration._setCliApiToken(prevToken)
            if (prevHome === undefined) delete process.env.HAPI_HOME
            else process.env.HAPI_HOME = prevHome
            if (prevCacheDir === undefined) delete process.env.HAPI_GENERATED_MEDIA_CACHE_DIR
            else process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = prevCacheDir
        }
    })
})
