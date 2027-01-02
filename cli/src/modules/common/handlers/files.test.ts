import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { chmod, mkdir, readdir, rm, stat, symlink, truncate, writeFile } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import { RpcHandlerManager } from '../../../api/rpc/RpcHandlerManager'
import { registerFileHandlers } from './files'
import {
    clearGeneratedImages,
    flushGeneratedImageDiskWritesForTesting,
    registerGeneratedImage,
    resetGeneratedImageMemoryCacheForTesting,
    resetGeneratedMediaSessionForTesting,
    setGeneratedMediaSession
} from '../generatedImages'
import { configuration } from '@/configuration'

async function createTempDir(prefix: string): Promise<string> {
    const path = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`)
    await mkdir(path, { recursive: true })
    return path
}

describe('file RPC handlers', () => {
    let rootDir: string
    let cacheBaseDir: string
    let rpc: RpcHandlerManager
    let originalToken: string
    let originalApiUrl: string
    let originalCacheDir: string | undefined

    beforeEach(async () => {
        rootDir = await createTempDir('hapi-file-handler')
        cacheBaseDir = await createTempDir('hapi-file-handler-cache')
        originalToken = configuration.cliApiToken
        originalApiUrl = configuration.apiUrl
        originalCacheDir = process.env.HAPI_GENERATED_MEDIA_CACHE_DIR
        process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = cacheBaseDir
        configuration._setCliApiToken('namespace-a')
        resetGeneratedMediaSessionForTesting()
        setGeneratedMediaSession('session-test')
        rpc = new RpcHandlerManager({ scopePrefix: 'session-test' })
        registerFileHandlers(rpc, rootDir, 'session-test')
    })

    afterEach(async () => {
        clearGeneratedImages()
        await flushGeneratedImageDiskWritesForTesting()
        resetGeneratedMediaSessionForTesting()
        configuration._setCliApiToken(originalToken)
        configuration._setApiUrl(originalApiUrl)
        if (originalCacheDir === undefined) delete process.env.HAPI_GENERATED_MEDIA_CACHE_DIR
        else process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = originalCacheDir
        await rm(rootDir, { recursive: true, force: true })
        await rm(cacheBaseDir, { recursive: true, force: true })
    })

    it('does not serve another session’s generated media', async () => {
        registerGeneratedImage({ id: 'private-media', path: 'private.png', mimeType: 'image/png', bytes: Buffer.from('private') })
        const other = new RpcHandlerManager({ scopePrefix: 'other-session' })
        registerFileHandlers(other, rootDir, 'other-session')
        const request = async (target: RpcHandlerManager, scope: string) => JSON.parse(await target.handleRequest({
            method: `${scope}:readGeneratedImage`,
            params: JSON.stringify({ id: 'private-media' })
        }))
        expect((await request(rpc, 'session-test')).success).toBe(true)
        const response = await other.handleRequest({
            method: 'other-session:readGeneratedImage',
            params: JSON.stringify({ id: 'private-media' })
        })
        expect(JSON.parse(response).success).toBe(false)
        await flushGeneratedImageDiskWritesForTesting()
        resetGeneratedImageMemoryCacheForTesting()
        expect((await request(rpc, 'session-test')).success).toBe(true)
        expect((await request(other, 'other-session')).success).toBe(false)
        configuration._setCliApiToken('namespace-b')
        expect((await request(rpc, 'session-test')).success).toBe(false)
        configuration._setCliApiToken('namespace-a')
        expect((await request(rpc, 'session-test')).success).toBe(true)
        configuration._setApiUrl('https://other-hub.example')
        expect((await request(rpc, 'session-test')).success).toBe(false)
        configuration._setApiUrl(originalApiUrl)
        expect((await request(rpc, 'session-test')).success).toBe(true)
    })

    it('blocks generic readFile and writeFile access to the generated media cache from another session workspace', async () => {
        const homeCacheDir = join(rootDir, '.hapi', 'cache')
        process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = homeCacheDir
        registerGeneratedImage({
            id: 'cross-session-secret',
            path: 'secret.png',
            mimeType: 'image/png',
            bytes: Buffer.from('secret-media-bytes'),
            sessionId: 'session-test'
        })
        await flushGeneratedImageDiskWritesForTesting()

        const mediaDir = join(homeCacheDir, 'generated-media')
        const binName = (await readdir(mediaDir)).find((name) => name.endsWith('.bin'))
        expect(binName).toBeTruthy()
        const relativeSnapshotPath = `.hapi/cache/generated-media/${binName}`
        const symlinkPath = join(rootDir, 'linked-snapshot.bin')
        await symlink(join(mediaDir, binName!), symlinkPath, 'file').catch(() => undefined)

        const otherRpc = new RpcHandlerManager({ scopePrefix: 'other-session' })
        registerFileHandlers(otherRpc, rootDir, 'other-session')

        const readDirect = JSON.parse(await otherRpc.handleRequest({
            method: 'other-session:readFile',
            params: JSON.stringify({ path: relativeSnapshotPath })
        })) as { success: boolean; reason?: string }
        expect(readDirect.success).toBe(false)
        expect(readDirect.reason).toBe('outside-workspace')

        const readViaLink = JSON.parse(await otherRpc.handleRequest({
            method: 'other-session:readFile',
            params: JSON.stringify({ path: 'linked-snapshot.bin' })
        })) as { success: boolean; reason?: string }
        expect(readViaLink.success).toBe(false)
        expect(readViaLink.reason).toBe('outside-workspace')

        const writeNew = JSON.parse(await otherRpc.handleRequest({
            method: 'other-session:writeFile',
            params: JSON.stringify({ path: '.hapi/cache/generated-media/injected.bin', content: Buffer.from('x').toString('base64') })
        })) as { success: boolean; reason?: string }
        expect(writeNew.success).toBe(false)
        expect(writeNew.reason).toBe('outside-workspace')

        const writeViaLink = JSON.parse(await otherRpc.handleRequest({
            method: 'other-session:writeFile',
            params: JSON.stringify({ path: 'linked-snapshot.bin', content: Buffer.from('x').toString('base64') })
        })) as { success: boolean; reason?: string }
        expect(writeViaLink.success).toBe(false)
        expect(writeViaLink.reason).toBe('outside-workspace')
    })

    it('blocks reading a custom cache dir created by another process config while keeping sibling files visible', async () => {
        const prevHome = process.env.HAPI_HOME
        const processACacheBase = join(rootDir, 'shared-custom-cache')
        const processBHome = join(rootDir, 'process-b-hapi-home')
        try {
            // Process A writes a snapshot under a custom cache dir inside the shared workspace.
            process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = processACacheBase
            registerGeneratedImage({
                id: 'process-a-secret',
                path: 'secret.png',
                mimeType: 'image/png',
                bytes: Buffer.from('process-a-secret-bytes'),
                sessionId: 'session-test'
            })
            await flushGeneratedImageDiskWritesForTesting()
            await writeFile(join(processACacheBase, 'sibling.txt'), 'visible-sibling')

            const mediaDir = join(processACacheBase, 'generated-media')
            const binName = (await readdir(mediaDir)).find((name) => name.endsWith('.bin'))
            expect(binName).toBeTruthy()
            await symlink(join(mediaDir, binName!), join(rootDir, 'alias-a.bin'), 'file').catch(() => undefined)

            // Process B uses the default HAPI_HOME cache directory instead of Process A's override.
            delete process.env.HAPI_GENERATED_MEDIA_CACHE_DIR
            process.env.HAPI_HOME = processBHome

            const readDirect = JSON.parse(await rpc.handleRequest({
                method: 'session-test:readFile',
                params: JSON.stringify({ path: `shared-custom-cache/generated-media/${binName}` })
            })) as { success: boolean; reason?: string }
            expect(readDirect.success).toBe(false)
            expect(readDirect.reason).toBe('outside-workspace')

            const readAlias = JSON.parse(await rpc.handleRequest({
                method: 'session-test:readFile',
                params: JSON.stringify({ path: 'alias-a.bin' })
            })) as { success: boolean; reason?: string }
            expect(readAlias.success).toBe(false)
            expect(readAlias.reason).toBe('outside-workspace')

            const readSibling = JSON.parse(await rpc.handleRequest({
                method: 'session-test:readFile',
                params: JSON.stringify({ path: 'shared-custom-cache/sibling.txt' })
            })) as { success: boolean; content?: string }
            expect(readSibling.success).toBe(true)
            expect(readSibling.content).toBe(Buffer.from('visible-sibling').toString('base64'))
        } finally {
            if (prevHome === undefined) delete process.env.HAPI_HOME
            else process.env.HAPI_HOME = prevHome
        }
    })

    it('returns file metadata alongside content', async () => {
        const filePath = join(rootDir, 'README.md')
        await writeFile(filePath, '# test')
        const expectedStats = await stat(filePath)

        const response = await rpc.handleRequest({
            method: 'session-test:readFile',
            params: JSON.stringify({ path: 'README.md' })
        })
        const parsed = JSON.parse(response) as {
            success: boolean
            content?: string
            size?: number
            modified?: number
        }

        expect(parsed.success).toBe(true)
        expect(parsed.content).toBe(Buffer.from('# test').toString('base64'))
        expect(parsed.size).toBe(expectedStats.size)
        expect(parsed.modified).toBe(expectedStats.mtime.getTime())
    })

    it('marks rejected traversal as outside-workspace', async () => {
        const response = await rpc.handleRequest({
            method: 'session-test:readFile',
            params: JSON.stringify({ path: '../outside.png', maxBytes: 1024 })
        })
        const parsed = JSON.parse(response) as { success: boolean; reason?: string }

        expect(parsed.success).toBe(false)
        expect(parsed.reason).toBe('outside-workspace')
    })
    it('returns a structured not-found reason for missing files', async () => {
        const response = await rpc.handleRequest({
            method: 'session-test:readFile',
            params: JSON.stringify({ path: 'missing.png', maxBytes: 1024 })
        })
        const parsed = JSON.parse(response) as { success: boolean; error?: string; reason?: string }

        expect(parsed.success).toBe(false)
        expect(parsed.reason).toBe('not-found')
    })
    it('rejects bounded reads before loading an oversized file', async () => {
        const filePath = join(rootDir, 'large.png')
        await writeFile(filePath, Buffer.alloc(32))

        const response = await rpc.handleRequest({
            method: 'session-test:readFile',
            params: JSON.stringify({ path: 'large.png', maxBytes: 16 })
        })
        const parsed = JSON.parse(response) as { success: boolean; error?: string; reason?: string; size?: number }

        expect(parsed.success).toBe(false)
        expect(parsed.error).toContain('too large')
        expect(parsed.reason).toBe('too-large')
        expect(parsed.size).toBe(32)
    })

    it('rejects bounded reads of non-regular files', async () => {
        const directoryPath = join(rootDir, 'directory.png')
        await mkdir(directoryPath)

        const response = await rpc.handleRequest({
            method: 'session-test:readFile',
            params: JSON.stringify({ path: 'directory.png', maxBytes: 1024 })
        })
        const parsed = JSON.parse(response) as { success: boolean; error?: string; reason?: string; size?: number }

        expect(parsed.success).toBe(false)
        expect(parsed.error).toContain('regular file')
        expect(parsed.reason).toBe('not-regular-file')
    })

    it('keeps bounded reads within the limit when the file is sparse and oversized', async () => {
        const filePath = join(rootDir, 'growth.png')
        await writeFile(filePath, Buffer.from('small'))
        await truncate(filePath, 32)

        const response = await rpc.handleRequest({
            method: 'session-test:readFile',
            params: JSON.stringify({ path: 'growth.png', maxBytes: 16 })
        })
        const parsed = JSON.parse(response) as { success: boolean; error?: string; reason?: string; size?: number }

        expect(parsed.success).toBe(false)
        expect(parsed.error).toContain('too large')
        expect(parsed.reason).toBe('too-large')
        expect(parsed.size).toBe(32)
    })

    it('does not follow a symlink to a non-regular target for bounded reads', async () => {
        const target = join(rootDir, 'target-directory')
        const link = join(rootDir, 'linked.png')
        await mkdir(target)
        try {
            await symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir')
        } catch {
            return
        }

        const response = await rpc.handleRequest({
            method: 'session-test:readFile',
            params: JSON.stringify({ path: 'linked.png', maxBytes: 1024 })
        })
        const parsed = JSON.parse(response) as { success: boolean; error?: string; reason?: string; size?: number }

        expect(parsed.success).toBe(false)
        expect(parsed.error).toContain('regular file')
        expect(parsed.reason).toBe('not-regular-file')
    })

    it('rejects bounded reads through a symlink to an outside regular file', async () => {
        const outsideDir = await createTempDir('hapi-file-handler-outside')
        const outsidePath = join(outsideDir, 'secret.png')
        const link = join(rootDir, 'linked-secret.png')
        await writeFile(outsidePath, Buffer.from('secret'))

        try {
            if (process.platform === 'win32') {
                await symlink(outsidePath, link, 'file')
            } else {
                await symlink(outsidePath, link)
            }
        } catch {
            await rm(outsideDir, { recursive: true, force: true })
            return
        }

        try {
            const response = await rpc.handleRequest({
                method: 'session-test:readFile',
                params: JSON.stringify({ path: 'linked-secret.png', maxBytes: 1024 })
            })
            const parsed = JSON.parse(response) as { success: boolean; error?: string; reason?: string; size?: number }

            expect(parsed.success).toBe(false)
            expect(parsed.error).toContain('outside')
            expect(parsed.reason).toBe('outside-workspace')
        } finally {
            await rm(outsideDir, { recursive: true, force: true })
        }
    })

    it('blocks a missing file behind a symlink that leaves the workspace', async () => {
        const outsideDir = await createTempDir('hapi-file-handler-outside-missing')
        const link = join(rootDir, 'linked-dir')

        try {
            await symlink(outsideDir, link, process.platform === 'win32' ? 'junction' : 'dir')
        } catch {
            await rm(outsideDir, { recursive: true, force: true })
            return
        }

        try {
            const response = await rpc.handleRequest({
                method: 'session-test:readFile',
                params: JSON.stringify({ path: 'linked-dir/missing.png', maxBytes: 1024 })
            })
            const parsed = JSON.parse(response) as { success: boolean; reason?: string }

            expect(parsed.success).toBe(false)
            // The nearest existing ancestor resolves outside the workspace, so a file created there
            // stays blocked; offering Retry for it would be misleading.
            expect(parsed.reason).toBe('outside-workspace')
        } finally {
            await rm(outsideDir, { recursive: true, force: true })
        }
    })

    it('blocks a dangling symlink to a missing file outside the workspace', async () => {
        const outsideDir = await createTempDir('hapi-file-handler-dangling')
        const link = join(rootDir, 'dangling.png')
        const missingOutside = join(outsideDir, 'never-created.png')

        try {
            if (process.platform === 'win32') {
                await symlink(missingOutside, link, 'file')
            } else {
                await symlink(missingOutside, link)
            }
        } catch {
            await rm(outsideDir, { recursive: true, force: true })
            return
        }

        try {
            const response = await rpc.handleRequest({
                method: 'session-test:readFile',
                params: JSON.stringify({ path: 'dangling.png', maxBytes: 1024 })
            })
            const parsed = JSON.parse(response) as { success: boolean; reason?: string }

            expect(parsed.success).toBe(false)
            // The link's destination is outside the workspace, so creating it would stay blocked.
            expect(parsed.reason).toBe('outside-workspace')
        } finally {
            await rm(outsideDir, { recursive: true, force: true })
        }
    })

    // A prefix the account can see but not traverse fails the whole resolution with EACCES; the
    // nearest resolvable ancestor still says the file would live outside the workspace.
    const cannotProduceEacces = process.platform === 'win32'
        || (typeof process.getuid === 'function' && process.getuid() === 0)
    it.skipIf(cannotProduceEacces)('blocks a file behind a link target it cannot traverse', async () => {
        const outsideDir = await createTempDir('hapi-file-handler-eacces')
        const secretDir = join(outsideDir, 'secret')
        const link = join(rootDir, 'denied')

        try {
            await mkdir(secretDir)
            await writeFile(join(secretDir, 'chart.png'), 'secret')
            await symlink(secretDir, link, 'dir')
            await chmod(secretDir, 0o000)

            const response = await rpc.handleRequest({
                method: 'session-test:readFile',
                params: JSON.stringify({ path: 'denied/chart.png', maxBytes: 1024 })
            })
            const parsed = JSON.parse(response) as { success: boolean; reason?: string }

            expect(parsed.success).toBe(false)
            // Granting filesystem access would still leave the image outside the workspace.
            expect(parsed.reason).toBe('outside-workspace')
        } finally {
            await chmod(secretDir, 0o755).catch(() => undefined)
            await rm(outsideDir, { recursive: true, force: true })
        }
    })

    it.skipIf(cannotProduceEacces)('blocks an image link whose own destination cannot be traversed', async () => {
        const outsideDir = await createTempDir('hapi-file-handler-eacces-link')
        const secretDir = join(outsideDir, 'secret')
        const link = join(rootDir, 'linked.png')

        try {
            await mkdir(secretDir)
            await writeFile(join(secretDir, 'chart.png'), 'secret')
            await symlink(join(secretDir, 'chart.png'), link)
            await chmod(secretDir, 0o000)

            const response = await rpc.handleRequest({
                method: 'session-test:readFile',
                params: JSON.stringify({ path: 'linked.png', maxBytes: 1024 })
            })
            const parsed = JSON.parse(response) as { success: boolean; reason?: string }

            expect(parsed.success).toBe(false)
            // The link itself resolves inside the workspace, but its destination does not.
            expect(parsed.reason).toBe('outside-workspace')
        } finally {
            await chmod(secretDir, 0o755).catch(() => undefined)
            await rm(outsideDir, { recursive: true, force: true })
        }
    })

    it('blocks a missing file behind a dangling directory symlink that leaves the workspace', async () => {
        const outsideDir = await createTempDir('hapi-file-handler-dangling-dir')
        const missingOutsideDir = join(outsideDir, 'never-created')
        const link = join(rootDir, 'linkDir')

        try {
            // Create the link while its target exists, then remove the target: the directory link
            // stays dangling and its destination remains outside the workspace.
            await mkdir(missingOutsideDir)
            await symlink(missingOutsideDir, link, process.platform === 'win32' ? 'junction' : 'dir')
            await rm(missingOutsideDir, { recursive: true, force: true })
        } catch {
            await rm(outsideDir, { recursive: true, force: true })
            return
        }

        try {
            const response = await rpc.handleRequest({
                method: 'session-test:readFile',
                params: JSON.stringify({ path: 'linkDir/missing.png', maxBytes: 1024 })
            })
            const parsed = JSON.parse(response) as { success: boolean; reason?: string }

            expect(parsed.success).toBe(false)
            // The dangling directory link points outside, so the child would be created there;
            // skipping the link and reporting not-found would offer a retry that cannot succeed.
            expect(parsed.reason).toBe('outside-workspace')
        } finally {
            await rm(outsideDir, { recursive: true, force: true })
        }
    })

    it('blocks a child beneath a symlink to a file outside the workspace', async () => {
        const outsideDir = await createTempDir('hapi-file-handler-enotdir')
        const outsideFile = join(outsideDir, 'secret.txt')
        const link = join(rootDir, 'filelink.png')

        try {
            await writeFile(outsideFile, 'secret')
            if (process.platform === 'win32') {
                await symlink(outsideFile, link, 'file')
            } else {
                await symlink(outsideFile, link)
            }
        } catch {
            await rm(outsideDir, { recursive: true, force: true })
            return
        }

        try {
            const response = await rpc.handleRequest({
                method: 'session-test:readFile',
                params: JSON.stringify({ path: 'filelink.png/child.png', maxBytes: 1024 })
            })
            const parsed = JSON.parse(response) as { success: boolean; reason?: string }

            expect(parsed.success).toBe(false)
            // The link prefix already leaves the workspace, so the untraversable child is a blocked
            // path rather than a file the reader could create by retrying.
            expect(parsed.reason).toBe('outside-workspace')
        } finally {
            await rm(outsideDir, { recursive: true, force: true })
        }
    })
})
