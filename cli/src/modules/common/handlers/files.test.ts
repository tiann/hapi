import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { chmod, mkdir, rm, stat, symlink, truncate, utimes, writeFile } from 'fs/promises'
import { dirname, join } from 'path'
import { tmpdir } from 'os'
import { RpcHandlerManager } from '../../../api/rpc/RpcHandlerManager'
import { registerStreamedMedia } from '../generatedImages'
import { registerFileHandlers } from './files'
import { cleanupUploadDir, registerUploadHandlers } from './uploads'

async function createTempDir(prefix: string): Promise<string> {
    const path = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`)
    await mkdir(path, { recursive: true })
    return path
}

describe('file RPC handlers', () => {
    let rootDir: string
    let rpc: RpcHandlerManager

    beforeEach(async () => {
        rootDir = await createTempDir('hapi-file-handler')
        rpc = new RpcHandlerManager({ scopePrefix: 'session-test' })
        registerFileHandlers(rpc, rootDir)
    })

    afterEach(async () => {
        await rm(rootDir, { recursive: true, force: true })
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

    it('reads ranges from the workspace and from this session\'s uploads only', async () => {
        registerUploadHandlers(rpc)
        const call = async (method: string, params: object) => JSON.parse(await rpc.handleRequest({
            method: `session-test:${method}`,
            params: JSON.stringify(params)
        })) as { success: boolean; path?: string; content?: string; size?: number; reason?: string }
        await writeFile(join(rootDir, 'clip.mp4'), '0123456789')
        const upload = await call('uploadFile', {
            sessionId: 'range-a',
            filename: 'clip.mp4',
            content: Buffer.from('abcdefghij').toString('base64'),
            mimeType: 'video/mp4'
        })
        try {
            const inWorkspace = await call('readFileRange', { sessionId: 'range-a', path: 'clip.mp4', offset: 8, length: 5 })
            expect(inWorkspace).toMatchObject({ content: Buffer.from('89').toString('base64'), size: 10 })

            const uploaded = await call('readFileRange', { sessionId: 'range-a', path: upload.path, offset: 2, length: 3 })
            expect(uploaded).toMatchObject({ content: Buffer.from('cde').toString('base64'), size: 10 })

            const link = join(dirname(upload.path!), 'link')
            await symlink(rootDir, link)
            const throughLink = await call('readFileRange', { sessionId: 'range-a', path: join(link, 'clip.mp4'), offset: 0, length: 3 })
            expect(throughLink.success).toBe(false)

            const otherSession = await call('readFileRange', { sessionId: 'range-b', path: upload.path, offset: 0, length: 3 })
            expect(otherSession).toMatchObject({ success: false, reason: 'outside-workspace' })
        } finally {
            await cleanupUploadDir('range-a')
        }
    })

    it('reads large media outside the workspace only for the session that was shown it', async () => {
        const outsideDir = await createTempDir('hapi-shown-media')
        try {
            const writeVideo = async (path: string) => {
                await writeFile(path, '\0\0\0\x18ftypisom')
                await truncate(path, 25 * 1024 * 1024 + 1)
                return (await registerStreamedMedia({ sessionId: 'shown-a', path }))!.stream.path
            }
            const file = await writeVideo(join(outsideDir, 'long.mp4'))
            const read = async (sessionId: string, path = file) => JSON.parse(await rpc.handleRequest({
                method: 'session-test:readFileRange',
                params: JSON.stringify({ sessionId, path, offset: 4, length: 4 })
            })) as { success: boolean; content?: string; version?: string; reason?: string }

            expect(await read('shown-a')).toMatchObject({ content: Buffer.from('ftyp').toString('base64') })
            expect(await read('shown-b')).toMatchObject({ success: false, reason: 'outside-workspace' })

            registerUploadHandlers(rpc)
            const upload = JSON.parse(await rpc.handleRequest({
                method: 'session-test:uploadFile',
                params: JSON.stringify({ sessionId: 'shown-a', filename: 'a.mp4', content: 'YQ==', mimeType: 'video/mp4' })
            })) as { path: string }
            const besideUpload = await writeVideo(join(dirname(upload.path), 'edited.mp4'))
            expect((await read('shown-a', besideUpload)).success).toBe(true)

            // Another render of the same size, in place and with the same modification time.
            const time = new Date(1_700_000_000_000)
            await utimes(file, time, time)
            await registerStreamedMedia({ sessionId: 'shown-a', path: file })
            const { version } = await read('shown-a')
            await writeFile(file, 'new', { flag: 'r+' })
            await utimes(file, time, time)
            expect((await read('shown-a')).success).toBe(false)
            await registerStreamedMedia({ sessionId: 'shown-a', path: file })
            expect((await read('shown-a')).version).not.toBe(version)
        } finally {
            await cleanupUploadDir('shown-a')
            await rm(outsideDir, { recursive: true, force: true })
        }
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
