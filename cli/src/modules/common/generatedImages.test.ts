import { execFileSync } from 'node:child_process'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdirSync, writeFileSync } from 'node:fs'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { promisify } from 'node:util'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { configuration } from '@/configuration'
import {
    clearGeneratedImages,
    decodeGeneratedImageBase64,
    detectAudioMimeType,
    detectDisplayMediaMimeType,
    detectImageMimeType,
    detectVideoMimeType,
    flushGeneratedImageDiskWrites,
    flushGeneratedImageDiskWritesForTesting,
    GENERATED_MEDIA_CACHE_MARKER,
    getGeneratedImage,
    isPathWithinGeneratedMediaCache,
    MAX_GENERATED_IMAGE_BASE64_CHARS,
    MAX_GENERATED_IMAGE_BYTES,
    parseWindowsWhoamiSid,
    readBoundedRegularFile,
    registerGeneratedImage,
    registerGeneratedImageFromAcpBlock,
    registerGeneratedImageFromPath,
    resetGeneratedImageMemoryCacheForTesting,
    resetGeneratedMediaSessionForTesting,
    resolveGeneratedImage,
    safeAcpFileName,
    setGeneratedMediaSession,
    verifyWindowsOwnerOnlyAcl,
    ensureGeneratedImagePersisted
} from './generatedImages'

const execFileAsync = promisify(execFile)

describe('generatedImages', () => {
    let prevCacheDirOverride: string | undefined
    let suiteCacheDir: string
    let previousToken: string

    beforeAll(async () => {
        prevCacheDirOverride = process.env.HAPI_GENERATED_MEDIA_CACHE_DIR
        suiteCacheDir = await mkdtemp(join(tmpdir(), 'hapi-genimg-suite-'))
        process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = suiteCacheDir
        previousToken = configuration.cliApiToken
        configuration._setCliApiToken('generated-images-test-namespace')
        resetGeneratedMediaSessionForTesting()
        setGeneratedMediaSession('generated-images-test-session')
    })

    afterAll(async () => {
        clearGeneratedImages()
        await flushGeneratedImageDiskWritesForTesting()
        resetGeneratedMediaSessionForTesting()
        configuration._setCliApiToken(previousToken)
        if (prevCacheDirOverride === undefined) {
            delete process.env.HAPI_GENERATED_MEDIA_CACHE_DIR
        } else {
            process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = prevCacheDirOverride
        }
        await rm(suiteCacheDir, { recursive: true, force: true })
    })

    it('keeps media owned by the publishing session after another session starts', async () => {
        const path = join(suiteCacheDir, 'shared-session-test.png')
        await writeFile(path, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
        setGeneratedMediaSession('second-session')
        const media = await registerGeneratedImageFromPath({
            id: 'first-session-media',
            path,
            sessionId: 'generated-images-test-session'
        })
        expect(media).not.toBeNull()
        expect(await resolveGeneratedImage('first-session-media', 'generated-images-test-session')).not.toBeNull()
        expect(await resolveGeneratedImage('first-session-media', 'second-session')).toBeNull()
        registerGeneratedImage({ id: 'unscoped-media', path, mimeType: 'image/png', bytes: Buffer.from('unscoped') })
        expect(await resolveGeneratedImage('unscoped-media', 'generated-images-test-session')).toBeNull()
        expect(await resolveGeneratedImage('unscoped-media', 'second-session')).toBeNull()
        resetGeneratedMediaSessionForTesting()
        setGeneratedMediaSession('generated-images-test-session')
    })

    it('recovers only the owning hub, namespace and session in a fresh process', async () => {
        registerGeneratedImage({
            id: 'restart-scope-test',
            path: 'snapshot.png',
            mimeType: 'image/png',
            bytes: Buffer.from('original bytes')
        })
        await flushGeneratedImageDiskWritesForTesting()
        const script = `
            import { setGeneratedMediaSession, resolveGeneratedImage } from './src/modules/common/generatedImages.ts'
            setGeneratedMediaSession(process.env.TEST_MEDIA_SESSION)
            const media = await resolveGeneratedImage('restart-scope-test')
            console.log(media ? media.content.toString('base64') : 'missing')
        `
        const read = async (token: string, session: string, apiUrl: string) => {
            const result = await execFileAsync('bun', ['--eval', script], {
                cwd: process.cwd(),
                env: {
                    ...process.env,
                    CLI_API_TOKEN: token,
                    TEST_MEDIA_SESSION: session,
                    HAPI_API_URL: apiUrl
                }
            })
            return result.stdout.trim()
        }
        const token = 'generated-images-test-namespace'
        const session = 'generated-images-test-session'
        const hub = configuration.apiUrl
        expect(await read(token, session, hub)).toBe(Buffer.from('original bytes').toString('base64'))
        expect(await read('another-namespace', session, hub)).toBe('missing')
        expect(await read(token, 'another-session', hub)).toBe('missing')
        expect(await read(token, session, 'https://another-hub.example')).toBe('missing')
    })
    it('detects supported image MIME types from file bytes', () => {
        expect(detectImageMimeType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe('image/png')
        expect(detectImageMimeType(Buffer.from([0xff, 0xd8, 0xff, 0xdb]))).toBe('image/jpeg')
        expect(detectImageMimeType(Buffer.from('GIF89a'))).toBe('image/gif')
        expect(detectImageMimeType(Buffer.from('RIFFxxxxWEBP'))).toBe('image/webp')
        expect(detectImageMimeType(Buffer.from([0x00, 0x00, 0x00, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66]))).toBe('image/avif')
    })

    it('detects supported video MIME types from file bytes', () => {
        expect(detectVideoMimeType(Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]))).toBe('video/mp4')
        // EBML + DocType "webm" (0x4282 / VINT len 4 / "webm")
        expect(detectVideoMimeType(Buffer.from([
            0x1a, 0x45, 0xdf, 0xa3,
            0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x1f,
            0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d,
        ]))).toBe('video/webm')
        // Bare EBML magic (or Matroska DocType) must not claim video/webm
        expect(detectVideoMimeType(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))).toBeNull()
        expect(detectVideoMimeType(Buffer.from([
            0x1a, 0x45, 0xdf, 0xa3,
            0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x1f,
            0x42, 0x82, 0x88, 0x6d, 0x61, 0x74, 0x72, 0x6f, 0x73, 0x6b, 0x61,
        ]))).toBeNull()
        expect(detectVideoMimeType(Buffer.from([0x00, 0x00, 0x00, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66]))).toBeNull()
        // HEIC/HEIF uses ftyp but is not a supported inline video container
        expect(detectVideoMimeType(Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63]))).toBeNull()
        expect(detectVideoMimeType(Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x69, 0x66, 0x31]))).toBeNull()
    })

    it('detects supported audio MIME types from file bytes', () => {
        expect(detectAudioMimeType(Buffer.from('RIFFxxxxWAVE'))).toBe('audio/wav')
        expect(detectAudioMimeType(Buffer.from('fLaC'))).toBe('audio/flac')
        expect(detectAudioMimeType(Buffer.concat([Buffer.from('OggS'), Buffer.alloc(24), Buffer.from('OpusHead')]))).toBe('audio/ogg')
        expect(detectAudioMimeType(Buffer.from('ID3'))).toBe('audio/mpeg')
        expect(detectAudioMimeType(Buffer.from([0xff, 0xfb, 0x90]))).toBe('audio/mpeg')
        expect(detectAudioMimeType(Buffer.from([0xff, 0xe0, 0x00]))).toBeNull()
        expect(detectAudioMimeType(Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20]))).toBe('audio/mp4')
    })

    it('falls back to a download-safe MIME type for unknown files', () => {
        expect(detectDisplayMediaMimeType(Buffer.from('arbitrary file bytes'))).toBe('application/octet-stream')
    })

    it('uses ISO-BMFF track handlers to distinguish audio-only and video files', () => {
        const box = (type: string, payload: Buffer) => {
            const header = Buffer.alloc(8)
            header.writeUInt32BE(header.length + payload.length)
            header.write(type, 4, 4, 'ascii')
            return Buffer.concat([header, payload])
        }
        const ftypIsom = box('ftyp', Buffer.from('isom0000'))
        const track = (handler: 'soun' | 'vide') => box('moov', box('trak', box('mdia', box('hdlr', Buffer.concat([
            Buffer.alloc(8),
            Buffer.from(handler),
            Buffer.alloc(4)
        ])))))

        expect(detectDisplayMediaMimeType(Buffer.concat([ftypIsom, track('soun')]))).toBe('audio/mp4')
        expect(detectDisplayMediaMimeType(Buffer.concat([ftypIsom, track('vide')]))).toBe('video/mp4')
        expect(detectDisplayMediaMimeType(ftypIsom)).toBe('application/octet-stream')
        expect(detectDisplayMediaMimeType(Buffer.concat([
            ftypIsom,
            box('mdat', Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('hdlr'), Buffer.alloc(8), Buffer.from('soun')]))
        ]))).toBe('application/octet-stream')
        expect(detectDisplayMediaMimeType(Buffer.concat([ftypIsom, track('soun').subarray(0, -1)]))).toBe('application/octet-stream')
        expect(detectDisplayMediaMimeType(Buffer.concat([ftypIsom, track('soun'), Buffer.alloc(1)]))).toBe('application/octet-stream')
        expect(detectDisplayMediaMimeType(Buffer.concat([
            ftypIsom,
            box('moov', Buffer.concat([box('trak', box('mdia', box('hdlr', Buffer.concat([
                Buffer.alloc(8),
                Buffer.from('soun'),
                Buffer.alloc(4)
            ])))), Buffer.alloc(1)]))
        ]))).toBe('application/octet-stream')
    })

    it('rejects non-image bytes even if the path has an image extension', () => {
        expect(detectImageMimeType(Buffer.from('not really a png'))).toBeNull()
    })

    it('stores only validated MIME type supplied by the server', () => {
        const image = registerGeneratedImage({
            id: 'test-image',
            path: '/tmp/example.png',
            mimeType: 'image/png',
            bytes: Buffer.from('original image bytes')
        })

        expect(image.mimeType).toBe('image/png')
        clearGeneratedImages()
    })

    it('stores audio and generic download media', () => {
        const audio = registerGeneratedImage({
            id: 'test-audio',
            path: '/tmp/example.wav',
            mimeType: 'audio/wav',
            bytes: Buffer.from('RIFFxxxxWAVE')
        })
        const file = registerGeneratedImage({
            id: 'test-file',
            path: '/tmp/example.bin',
            mimeType: 'application/octet-stream',
            bytes: Buffer.from('file')
        })

        expect(audio.mimeType).toBe('audio/wav')
        expect(file.mimeType).toBe('application/octet-stream')
        clearGeneratedImages()
    })

    it('preserves the source extension when a custom file name omits one', () => {
        const file = registerGeneratedImage({
            id: 'test-zip-with-title',
            path: '/tmp/plan-a.zip',
            fileName: 'Cursor Plan A Markdown 导出',
            mimeType: 'application/octet-stream',
            bytes: Buffer.from('PK\\x03\\x04')
        })

        expect(file.fileName).toBe('Cursor Plan A Markdown 导出.zip')
        clearGeneratedImages()
    })

    it('snapshots image bytes at registration time', () => {
        const source = Buffer.from('original image bytes')
        const image = registerGeneratedImage({
            id: 'snapshot-image',
            path: '/tmp/example.png',
            mimeType: 'image/png',
            bytes: source
        })
        source.fill(0)

        expect(image.content.toString()).toBe('original image bytes')
        expect(getGeneratedImage('snapshot-image')?.content.toString()).toBe('original image bytes')
        clearGeneratedImages()
    })

    it('rejects oversized image snapshots', () => {
        expect(() => registerGeneratedImage({
            id: 'too-large-image',
            path: '/tmp/large.png',
            mimeType: 'image/png',
            bytes: new Uint8Array(25 * 1024 * 1024 + 1)
        })).toThrow('File is too large to display inline')
        clearGeneratedImages()
    })

    it('evicts oldest image snapshots when the count limit is exceeded', () => {
        for (let i = 0; i < 101; i += 1) {
            registerGeneratedImage({
                id: `image-${i}`,
                path: `/tmp/image-${i}.png`,
                mimeType: 'image/png',
                bytes: Buffer.from(`image-${i}`)
            })
        }

        expect(getGeneratedImage('image-0')).toBeNull()
        expect(getGeneratedImage('image-1')).not.toBeNull()
        expect(getGeneratedImage('image-100')).not.toBeNull()
        clearGeneratedImages()
    })

    it('registers images from ACP base64 image blocks synchronously after MIME sniffing', () => {
        const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00])
        const image = registerGeneratedImageFromAcpBlock({
            type: 'image',
            mimeType: 'image/png',
            data: pngHeader.toString('base64')
        })

        expect(image?.mimeType).toBe('image/png')
        expect(getGeneratedImage(image!.id)?.content.subarray(0, 8)).toEqual(pngHeader.subarray(0, 8))
        clearGeneratedImages()
    })

    it('rejects oversized base64 before allocating a decoded buffer', async () => {
        const oversized = 'A'.repeat(MAX_GENERATED_IMAGE_BASE64_CHARS + 1)
        expect(decodeGeneratedImageBase64(oversized)).toBeNull()
        expect(registerGeneratedImageFromAcpBlock({
            type: 'image',
            mimeType: 'image/png',
            data: oversized,
        })).toBeNull()
    })

    it('ignores URI-only ACP image blocks that would read local disk without a permission prompt', async () => {
        const dir = join(tmpdir(), `hapi-acp-uri-only-${Date.now()}`)
        mkdirSync(dir, { recursive: true })
        const path = join(dir, 'secret.png')
        writeFileSync(path, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]))

        expect(registerGeneratedImageFromAcpBlock({
            type: 'image',
            uri: `file://${path}`
        })).toBeNull()

        expect(registerGeneratedImageFromAcpBlock({
            type: 'image',
            url: path
        })).toBeNull()
    })

    it('registers images from local file paths in ACP uri blocks', async () => {
        const dir = join(tmpdir(), `hapi-acp-image-${Date.now()}`)
        mkdirSync(dir, { recursive: true })
        const path = join(dir, 'inline.png')
        const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])
        writeFileSync(path, bytes)

        const image = await registerGeneratedImageFromPath({ path })
        expect(image?.mimeType).toBe('image/png')
        clearGeneratedImages()
    })

    it('registers mp4 from local file paths after MIME sniffing', async () => {
        const dir = join(tmpdir(), `hapi-inline-mp4-${Date.now()}`)
        mkdirSync(dir, { recursive: true })
        const path = join(dir, 'inline.mp4')
        const bytes = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d])
        writeFileSync(path, bytes)

        const video = await registerGeneratedImageFromPath({ path })
        expect(video?.mimeType).toBe('video/mp4')
        clearGeneratedImages()
    })

    it('readBoundedRegularFile rejects oversize files without allocating the full path size', async () => {
        const dir = join(tmpdir(), `hapi-bounded-read-${Date.now()}`)
        mkdirSync(dir, { recursive: true })
        const path = join(dir, 'big.bin')
        writeFileSync(path, Buffer.alloc(1024, 0xab))

        await expect(readBoundedRegularFile(path, 512)).rejects.toMatchObject({ reason: 'too-large', size: 1024 })
        await expect(readBoundedRegularFile(path, MAX_GENERATED_IMAGE_BYTES)).resolves.toHaveLength(1024)
    })

    it.skipIf(process.platform === 'win32')('rejects a POSIX FIFO without waiting for a writer', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'hapi-bounded-fifo-'))
        const fifo = join(dir, 'image.png')
        try {
            await execFileAsync('mkfifo', [fifo])
            const moduleUrl = pathToFileURL(join(process.cwd(), 'src/modules/common/generatedImages.ts')).href
            const script = `
                const { readBoundedRegularFile } = await import(${JSON.stringify(moduleUrl)})
                try {
                    await readBoundedRegularFile(process.env.HAPI_FIFO_PATH, 1024)
                    console.log('unexpected success')
                } catch (error) {
                    console.log(error instanceof Error ? error.message : String(error))
                }
            `
            const bunExec = process.env.HAPI_BUN_EXEC
            if (!bunExec) throw new Error('HAPI_BUN_EXEC is required for the FIFO subprocess test')
            const child = spawn(bunExec, ['--eval', script], {
                cwd: process.cwd(),
                env: { ...process.env, HAPI_FIFO_PATH: fifo },
                stdio: ['ignore', 'pipe', 'pipe'],
            })
            const stdout: Buffer[] = []
            child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk))
            const result = await Promise.race([
                once(child, 'close').then(([code]) => ({ timedOut: false, code: code as number | null })),
                new Promise<{ timedOut: true }>((resolve) => setTimeout(() => resolve({ timedOut: true }), 2000)),
            ])
            if (result.timedOut) {
                child.kill('SIGKILL')
                await once(child, 'close').catch(() => undefined)
                throw new Error('bounded FIFO read timed out')
            }
            expect(result.code).toBe(0)
            expect(Buffer.concat(stdout).toString()).toContain('Path is not a regular file')
        } finally {
            await rm(dir, { recursive: true, force: true })
        }
    })

    it('safeAcpFileName rejects data URIs and strips signed URL query secrets', async () => {
        expect(safeAcpFileName('data:image/png;base64,AAAA')).toBeNull()
        expect(safeAcpFileName('https://cdn.example/img/shot.png?token=secret')).toBe('shot.png')
        expect(safeAcpFileName('file:///tmp/photos/icon.png')).toBe('icon.png')

        const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00])
        const image = registerGeneratedImageFromAcpBlock({
            type: 'image',
            mimeType: 'image/png',
            data: pngHeader.toString('base64'),
            uri: 'data:image/png;base64,' + pngHeader.toString('base64'),
        })
        expect(image?.fileName).toMatch(/^generated-/)
        expect(image?.fileName.startsWith('data:')).toBe(false)
        clearGeneratedImages()
    })

    it('recovers immutable snapshots after memory eviction and restart even if source file changes', async () => {
        clearGeneratedImages()
        const dir = await mkdtemp(join(tmpdir(), 'hapi-genimg-reload-'))
        try {
            const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00])
            const replacementBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xde, 0xad, 0xbe, 0xef])
            const firstPath = join(dir, 'first.png')
            await writeFile(firstPath, pngBytes)
            const first = await registerGeneratedImageFromPath({ id: 'first-id', path: firstPath })
            expect(first).not.toBeNull()

            // Overwrite and remove the original file before eviction; snapshot must remain immutable.
            await writeFile(firstPath, replacementBytes)
            await rm(firstPath)

            for (let i = 0; i < 105; i++) {
                registerGeneratedImage({
                    id: `extra-${i}`,
                    path: `extra-${i}.png`,
                    mimeType: 'image/png',
                    bytes: pngBytes,
                })
            }
            expect(getGeneratedImage('first-id')).toBeNull()

            const reloaded = await resolveGeneratedImage('first-id')
            expect(reloaded?.id).toBe('first-id')
            expect(reloaded?.content.equals(pngBytes)).toBe(true)

            // Simulate process restart (empty in-memory map, intact disk snapshot cache).
            resetGeneratedImageMemoryCacheForTesting()
            expect(getGeneratedImage('first-id')).toBeNull()
            const afterRestart = await resolveGeneratedImage('first-id')
            expect(afterRestart?.id).toBe('first-id')
            expect(afterRestart?.content.equals(pngBytes)).toBe(true)
        } finally {
            clearGeneratedImages()
            await rm(dir, { recursive: true, force: true })
        }
    })

    it('does not rebind a replayed image ID after its source changes', async () => {
        const path = join(suiteCacheDir, 'replay.png')
        const original = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1])
        const changed = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 2])
        await writeFile(path, original)
        const first = await registerGeneratedImageFromPath({ id: 'replay-item', path, contentAddressed: true })
        await flushGeneratedImageDiskWritesForTesting()
        resetGeneratedImageMemoryCacheForTesting()
        await writeFile(path, changed)
        const script = `
            import { registerGeneratedImageFromPath, flushGeneratedImageDiskWritesForTesting } from './src/modules/common/generatedImages.ts'
            const replay = await registerGeneratedImageFromPath({ id: 'replay-item', path: process.env.TEST_MEDIA_PATH, sessionId: 'generated-images-test-session', contentAddressed: true })
            await flushGeneratedImageDiskWritesForTesting()
            console.log(replay?.id)
        `
        const replay = await execFileAsync('bun', ['--eval', script], {
            cwd: process.cwd(),
            env: { ...process.env, CLI_API_TOKEN: 'generated-images-test-namespace', HAPI_API_URL: configuration.apiUrl, TEST_MEDIA_PATH: path }
        })
        expect(replay.stdout.trim()).not.toBe(first?.id)
        expect(replay.stdout.trim()).toMatch(/^[a-f0-9]{64}$/)
        await flushGeneratedImageDiskWritesForTesting()
        resetGeneratedImageMemoryCacheForTesting()
        expect((await resolveGeneratedImage(first!.id))?.content).toEqual(original)
    })

    it('keeps unrelated files outside the configured cache and during pruning', async () => {
        const foreign = join(suiteCacheDir, 'foreign.bin')
        const cache = join(suiteCacheDir, 'generated-media')
        mkdirSync(cache, { recursive: true })
        await writeFile(foreign, 'outside')
        await writeFile(join(cache, 'unrelated.bin'), 'inside')
        for (let index = 0; index < 201; index++) {
            await writeFile(join(cache, `${index.toString(16).padStart(64, '0')}.bin`), 'x')
        }
        registerGeneratedImage({ id: 'prune-check', path: 'image.png', mimeType: 'image/png', bytes: Buffer.from('data') })
        await flushGeneratedImageDiskWritesForTesting()
        expect(await readdir(suiteCacheDir)).toContain('foreign.bin')
        expect(await readdir(cache)).toContain('unrelated.bin')
    })

    it('removes abandoned temporary files while preserving active writers', async () => {
        const cache = join(suiteCacheDir, 'generated-media')
        mkdirSync(cache, { recursive: true })
        const child = spawn(process.execPath, ['-e', ''])
        const exitedPid = child.pid!
        await once(child, 'exit')
        const abandoned = `${'a'.repeat(64)}.bin.${exitedPid}.1.tmp`
        const active = `${'b'.repeat(64)}.bin.${process.pid}.1.tmp`
        await writeFile(join(cache, abandoned), 'old')
        await writeFile(join(cache, active), 'active')
        registerGeneratedImage({ id: 'temporary-check', path: 'image.png', mimeType: 'image/png', bytes: Buffer.from('data') })
        await flushGeneratedImageDiskWritesForTesting()
        const entries = await readdir(cache)
        expect(entries).not.toContain(abandoned)
        expect(entries).toContain(active)
        await rm(join(cache, active))
    })

    it.skipIf(process.platform === 'win32')('protects an existing cache directory and new snapshots on POSIX', async () => {
        const cache = join(suiteCacheDir, 'generated-media')
        mkdirSync(cache, { recursive: true })
        await chmod(cache, 0o755)
        const before = new Set(await readdir(cache))
        registerGeneratedImage({ id: 'permissions-check', path: 'image.png', mimeType: 'image/png', bytes: Buffer.from('data') })
        await flushGeneratedImageDiskWritesForTesting()
        expect((await stat(cache)).mode & 0o777).toBe(0o700)
        const bins = (await readdir(cache)).filter((name) => /^[a-f0-9]{64}\.bin$/.test(name) && !before.has(name))
        expect(bins.length).toBeGreaterThan(0)
        for (const name of bins) expect((await stat(join(cache, name))).mode & 0o077).toBe(0)
    })

    it('never reads untrusted ACP URI paths after memory eviction', async () => {
        clearGeneratedImages()
        const dir = await mkdtemp(join(tmpdir(), 'hapi-genimg-acp-'))
        try {
            const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00])
            const secretPath = join(dir, 'secret.png')
            await writeFile(secretPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x99, 0x99, 0x99, 0x99]))

            const acpImage = registerGeneratedImageFromAcpBlock({
                type: 'image',
                mimeType: 'image/png',
                data: pngBytes.toString('base64'),
                uri: pathToFileURL(secretPath).href,
            })
            expect(acpImage).not.toBeNull()

            resetGeneratedImageMemoryCacheForTesting()
            const resolved = await resolveGeneratedImage(acpImage!.id)
            expect(resolved?.content.equals(pngBytes)).toBe(true)
        } finally {
            clearGeneratedImages()
            await rm(dir, { recursive: true, force: true })
        }
    })

    it('clearGeneratedImages does not wipe sibling worker snapshot files in a shared cache directory', async () => {
        const prevOverride = process.env.HAPI_GENERATED_MEDIA_CACHE_DIR
        const prevHome = process.env.HAPI_HOME
        const sharedHome = await mkdtemp(join(tmpdir(), 'hapi-genimg-shared-'))
        delete process.env.HAPI_GENERATED_MEDIA_CACHE_DIR
        process.env.HAPI_HOME = sharedHome
        const sharedCacheDir = join(sharedHome, 'cache', 'generated-media')
        mkdirSync(sharedCacheDir, { recursive: true })
        const foreignBin = join(sharedCacheDir, 'foreign-worker.bin')
        writeFileSync(foreignBin, Buffer.from([1, 2, 3, 4]))
        try {
            const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00])
            const own = registerGeneratedImage({
                id: 'own-worker-img',
                path: 'own.png',
                mimeType: 'image/png',
                bytes: pngBytes,
            })
            expect(own).not.toBeNull()
            await flushGeneratedImageDiskWritesForTesting()
            await resolveGeneratedImage('own-worker-img')

            clearGeneratedImages()
            expect(await readdir(sharedCacheDir)).toContain('foreign-worker.bin')
        } finally {
            clearGeneratedImages()
            await flushGeneratedImageDiskWritesForTesting()
            if (prevHome === undefined) delete process.env.HAPI_HOME
            else process.env.HAPI_HOME = prevHome
            if (prevOverride === undefined) delete process.env.HAPI_GENERATED_MEDIA_CACHE_DIR
            else process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = prevOverride
            await rm(sharedHome, { recursive: true, force: true })
        }
    })

    it('bounds pending async disk snapshot writes during synchronous large bursts', async () => {
        const prevOverride = process.env.HAPI_GENERATED_MEDIA_CACHE_DIR
        const prevHome = process.env.HAPI_HOME
        const burstHome = await mkdtemp(join(tmpdir(), 'hapi-genimg-burst-'))
        delete process.env.HAPI_GENERATED_MEDIA_CACHE_DIR
        process.env.HAPI_HOME = burstHome
        clearGeneratedImages()
        try {
            const chunk = Buffer.alloc(16 * 1024 * 1024)
            chunk[0] = 0x89
            chunk[1] = 0x50
            chunk[2] = 0x4e
            chunk[3] = 0x47
            chunk[4] = 0x0d
            chunk[5] = 0x0a
            chunk[6] = 0x1a
            chunk[7] = 0x0a

            for (let i = 0; i < 8; i++) {
                registerGeneratedImage({
                    id: `burst-${i}`,
                    path: `burst-${i}.png`,
                    mimeType: 'image/png',
                    bytes: chunk,
                })
            }

            await flushGeneratedImageDiskWritesForTesting()
            const cacheDir = join(burstHome, 'cache', 'generated-media')
            const binFiles = (await readdir(cacheDir)).filter((name) => name.endsWith('.bin'))
            // 8 x 16 MiB = 128 MiB exceeds the 100 MiB pending snapshot budget, so later items must be skipped.
            expect(binFiles.length).toBe(6)
        } finally {
            clearGeneratedImages()
            await flushGeneratedImageDiskWritesForTesting()
            if (prevHome === undefined) delete process.env.HAPI_HOME
            else process.env.HAPI_HOME = prevHome
            if (prevOverride === undefined) delete process.env.HAPI_GENERATED_MEDIA_CACHE_DIR
            else process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = prevOverride
            await rm(burstHome, { recursive: true, force: true })
        }
    })

    it('identifies paths within the canonical cache directory including symlinks and missing targets', async () => {
        const prevOverride = process.env.HAPI_GENERATED_MEDIA_CACHE_DIR
        const prevHome = process.env.HAPI_HOME
        const tempRoot = await mkdtemp(join(tmpdir(), 'hapi-genimg-guard-'))
        const overrideBase = join(tempRoot, 'override')
        const linkToCache = join(tempRoot, 'cache-link')
        try {
            process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = overrideBase
            const cacheDir = join(overrideBase, 'generated-media')
            // Before the cache directory is created on disk.
            expect(await isPathWithinGeneratedMediaCache(cacheDir)).toBe(true)
            expect(await isPathWithinGeneratedMediaCache(join(cacheDir, 'future.bin'))).toBe(true)
            expect(await isPathWithinGeneratedMediaCache(join(overrideBase, 'foreign.bin'))).toBe(false)

            mkdirSync(cacheDir, { recursive: true })
            await symlink(cacheDir, linkToCache, process.platform === 'win32' ? 'junction' : 'dir').catch(() => undefined)
            expect(await isPathWithinGeneratedMediaCache(join(cacheDir, 'abc.bin'))).toBe(true)
            expect(await isPathWithinGeneratedMediaCache(join(linkToCache, 'abc.bin'))).toBe(true)

            // Default HAPI_HOME layout (~/.hapi/cache/generated-media).
            delete process.env.HAPI_GENERATED_MEDIA_CACHE_DIR
            process.env.HAPI_HOME = join(tempRoot, 'home-hapi')
            expect(await isPathWithinGeneratedMediaCache(join(tempRoot, 'home-hapi', 'cache', 'generated-media', 'x.bin'))).toBe(true)
            expect(await isPathWithinGeneratedMediaCache(join(tempRoot, 'home-hapi', 'cache', 'other.txt'))).toBe(false)
        } finally {
            if (prevHome === undefined) delete process.env.HAPI_HOME
            else process.env.HAPI_HOME = prevHome
            if (prevOverride === undefined) delete process.env.HAPI_GENERATED_MEDIA_CACHE_DIR
            else process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = prevOverride
            await rm(tempRoot, { recursive: true, force: true })
        }
    })

    it('flushes queued disk writes with a bounded timeout', async () => {
        const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7, 7])
        registerGeneratedImage({
            id: 'flush-bounded-check',
            path: 'flush.png',
            mimeType: 'image/png',
            bytes,
        })
        expect(await flushGeneratedImageDiskWrites(0)).toBe(false)
        expect(await flushGeneratedImageDiskWrites(2_000)).toBe(true)
        resetGeneratedImageMemoryCacheForTesting()
        expect((await resolveGeneratedImage('flush-bounded-check'))?.content).toEqual(bytes)
    })

    it('writes a private cache marker preserved across pruning/clear and protects marked dirs across configs', async () => {
        const prevOverride = process.env.HAPI_GENERATED_MEDIA_CACHE_DIR
        const prevHome = process.env.HAPI_HOME
        const sharedRoot = await mkdtemp(join(tmpdir(), 'hapi-genimg-marker-'))
        const processACacheBase = join(sharedRoot, 'process-a-cache')
        const processBHome = join(sharedRoot, 'process-b-home')
        const linkToCache = join(sharedRoot, 'link-to-a-cache')
        try {
            // Process A writes into a custom cache dir inside the shared workspace.
            process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = processACacheBase
            registerGeneratedImage({
                id: 'marker-check-img',
                path: 'secret.png',
                mimeType: 'image/png',
                bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]),
            })
            await flushGeneratedImageDiskWritesForTesting()
            const cacheDir = join(processACacheBase, 'generated-media')
            const markerPath = join(cacheDir, GENERATED_MEDIA_CACHE_MARKER)
            expect((await stat(markerPath)).isFile()).toBe(true)
            if (process.platform !== 'win32') {
                expect((await stat(markerPath)).mode & 0o777).toBe(0o600)
            }

            // Pruning and clearGeneratedImages must preserve the marker file.
            for (let index = 0; index < 201; index++) {
                await writeFile(join(cacheDir, `${index.toString(16).padStart(64, '0')}.bin`), 'x')
            }
            registerGeneratedImage({
                id: 'marker-prune-trigger',
                path: 'trigger.png',
                mimeType: 'image/png',
                bytes: Buffer.from('trigger'),
            })
            await flushGeneratedImageDiskWritesForTesting()
            expect(await readdir(cacheDir)).toContain(GENERATED_MEDIA_CACHE_MARKER)
            clearGeneratedImages()
            expect(await readdir(cacheDir)).toContain(GENERATED_MEDIA_CACHE_MARKER)

            // Process B switches back to default HAPI_HOME layout.
            delete process.env.HAPI_GENERATED_MEDIA_CACHE_DIR
            process.env.HAPI_HOME = processBHome
            await symlink(cacheDir, linkToCache, process.platform === 'win32' ? 'junction' : 'dir').catch(() => undefined)
            expect(await isPathWithinGeneratedMediaCache(cacheDir)).toBe(true)
            expect(await isPathWithinGeneratedMediaCache(join(cacheDir, 'future.bin'))).toBe(true)
            expect(await isPathWithinGeneratedMediaCache(join(linkToCache, 'nested', 'missing.bin'))).toBe(true)
            expect(await isPathWithinGeneratedMediaCache(join(processACacheBase, 'sibling.txt'))).toBe(false)

            // Process B's default HAPI_HOME root stays protected even when overridden again.
            process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = join(sharedRoot, 'other-override')
            expect(await isPathWithinGeneratedMediaCache(join(processBHome, 'cache', 'generated-media', 'x.bin'))).toBe(true)
        } finally {
            clearGeneratedImages()
            await flushGeneratedImageDiskWritesForTesting()
            if (prevHome === undefined) delete process.env.HAPI_HOME
            else process.env.HAPI_HOME = prevHome
            if (prevOverride === undefined) delete process.env.HAPI_GENERATED_MEDIA_CACHE_DIR
            else process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = prevOverride
            await rm(sharedRoot, { recursive: true, force: true })
        }
    })

    it('confirms persistence only when the snapshot is actually readable on disk', async () => {
        const prevOverride = process.env.HAPI_GENERATED_MEDIA_CACHE_DIR
        const tempRoot = await mkdtemp(join(tmpdir(), 'hapi-genimg-persist-'))
        const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 5, 6, 7])
        try {
            process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = tempRoot
            registerGeneratedImage({
                id: 'persisted-ok',
                path: 'ok.png',
                mimeType: 'image/png',
                bytes,
            })
            expect(await ensureGeneratedImagePersisted('persisted-ok')).toBe(true)

            // A write that never reached disk is retried from memory.
            await rm(join(tempRoot, 'generated-media'), { recursive: true })
            expect(await ensureGeneratedImagePersisted('persisted-ok')).toBe(true)
            resetGeneratedImageMemoryCacheForTesting()
            expect((await resolveGeneratedImage('persisted-ok'))?.content).toEqual(bytes)

            // Queue-full skip must report persisted === false.
            const large = Buffer.alloc(16 * 1024 * 1024)
            large.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
            for (let i = 0; i < 6; i++) {
                registerGeneratedImage({ id: `fill-${i}`, path: `fill-${i}.png`, mimeType: 'image/png', bytes: large })
            }
            registerGeneratedImage({ id: 'skipped-by-queue', path: 'skipped.png', mimeType: 'image/png', bytes: large })
            expect(await ensureGeneratedImagePersisted('skipped-by-queue')).toBe(false)
            await flushGeneratedImageDiskWritesForTesting()

            // Disk write failure (cache path blocked by a regular file) must report persisted === false.
            const blockedBase = join(tempRoot, 'blocked')
            await rm(blockedBase, { recursive: true, force: true })
            await writeFile(blockedBase, 'not-a-directory')
            process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = blockedBase
            registerGeneratedImage({
                id: 'write-fail',
                path: 'fail.png',
                mimeType: 'image/png',
                bytes,
            })
            expect(await ensureGeneratedImagePersisted('write-fail')).toBe(false)
        } finally {
            clearGeneratedImages()
            await flushGeneratedImageDiskWritesForTesting()
            if (prevOverride === undefined) delete process.env.HAPI_GENERATED_MEDIA_CACHE_DIR
            else process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = prevOverride
            await rm(tempRoot, { recursive: true, force: true })
        }
    })

    it.skipIf(process.platform === 'win32')('writes no snapshot when the ignore file is a symlink', async () => {
        const prevOverride = process.env.HAPI_GENERATED_MEDIA_CACHE_DIR
        const root = await mkdtemp(join(tmpdir(), 'hapi-genimg-ignore-link-'))
        const cache = join(root, 'generated-media')
        try {
            process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = root
            await mkdir(cache)
            await writeFile(join(root, 'shared-ignore'), '*.log\n')
            await symlink(join(root, 'shared-ignore'), join(cache, '.gitignore'))
            registerGeneratedImage({ id: 'linked', path: 'shot.png', mimeType: 'image/png', bytes: Buffer.from('bytes') })
            expect(await ensureGeneratedImagePersisted('linked')).toBe(false)
            expect((await readdir(cache)).filter((name) => name.endsWith('.bin'))).toEqual([])
            expect(await readFile(join(root, 'shared-ignore'), 'utf8')).toBe('*.log\n')
        } finally {
            clearGeneratedImages()
            await flushGeneratedImageDiskWritesForTesting()
            if (prevOverride === undefined) delete process.env.HAPI_GENERATED_MEDIA_CACHE_DIR
            else process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = prevOverride
            await rm(root, { recursive: true, force: true })
        }
    })

    it('keeps a cache inside a Git worktree out of git status', async () => {
        const prevOverride = process.env.HAPI_GENERATED_MEDIA_CACHE_DIR
        const repo = await mkdtemp(join(tmpdir(), 'hapi-genimg-git-'))
        try {
            process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = join(repo, 'cache')
            execFileSync('git', ['init', '-q'], { cwd: repo })
            // An existing ignore file must not leave snapshots visible.
            await mkdir(join(repo, 'cache', 'generated-media'), { recursive: true })
            await writeFile(join(repo, 'cache', 'generated-media', '.gitignore'), '*.log\n!*.bin')
            registerGeneratedImage({ id: 'in-repo', path: 'shot.png', mimeType: 'image/png', bytes: Buffer.from('bytes') })
            await flushGeneratedImageDiskWritesForTesting()
            await writeFile(join(repo, 'cache', 'sibling.txt'), 'visible')
            expect(await readdir(join(repo, 'cache', 'generated-media'))).toHaveLength(4)
            expect(execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: repo, encoding: 'utf8' }))
                .toBe('?? cache/sibling.txt\n')
        } finally {
            clearGeneratedImages()
            await flushGeneratedImageDiskWritesForTesting()
            if (prevOverride === undefined) delete process.env.HAPI_GENERATED_MEDIA_CACHE_DIR
            else process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = prevOverride
            await rm(repo, { recursive: true, force: true })
        }
    })

    it.skipIf(process.platform === 'win32')('refuses to initialize a symlinked cache directory and leaves its target untouched', async () => {
        const prevOverride = process.env.HAPI_GENERATED_MEDIA_CACHE_DIR
        const root = await mkdtemp(join(tmpdir(), 'hapi-genimg-dir-link-'))
        const targetDir = join(root, 'target-checkout')
        const cacheBase = join(root, 'cache-base')
        try {
            await mkdir(targetDir, { recursive: true })
            await chmod(targetDir, 0o755)
            await writeFile(join(targetDir, '.gitignore'), '*.log\n')
            await mkdir(cacheBase, { recursive: true })
            await symlink(targetDir, join(cacheBase, 'generated-media'), 'dir')

            process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = cacheBase
            registerGeneratedImage({
                id: 'dir-symlink-refused',
                path: 'shot.png',
                mimeType: 'image/png',
                bytes: Buffer.from('secret-bytes'),
            })
            expect(await ensureGeneratedImagePersisted('dir-symlink-refused')).toBe(false)
            expect((await stat(targetDir)).mode & 0o777).toBe(0o755)
            expect(await readFile(join(targetDir, '.gitignore'), 'utf8')).toBe('*.log\n')
            expect(await readdir(targetDir)).toEqual(['.gitignore'])
        } finally {
            clearGeneratedImages()
            await flushGeneratedImageDiskWritesForTesting()
            if (prevOverride === undefined) delete process.env.HAPI_GENERATED_MEDIA_CACHE_DIR
            else process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = prevOverride
            await rm(root, { recursive: true, force: true })
        }
    })

    it('keeps all 199 retained snapshots when two replay workers compete for the final slot', async () => {
        const root = await mkdtemp(join(tmpdir(), 'hapi-genimg-race-'))
        const cacheDir = join(root, 'generated-media')
        try {
            await mkdir(cacheDir, { recursive: true, mode: 0o700 })
            const existingNames = Array.from({ length: 199 }, (_, index) => `${index.toString(16).padStart(64, '0')}.bin`)
            await Promise.all(existingNames.map((name) => writeFile(join(cacheDir, name), 'kept')))

            const script = `
                import { registerGeneratedImage, flushGeneratedImageDiskWritesForTesting } from './src/modules/common/generatedImages.ts'
                registerGeneratedImage({
                    id: process.env.TEST_IMAGE_ID,
                    path: 'shot.png',
                    mimeType: 'image/png',
                    bytes: Buffer.from(process.env.TEST_IMAGE_ID),
                    sessionId: 'race-session',
                    keepExisting: true,
                })
                await flushGeneratedImageDiskWritesForTesting()
            `
            const runWorker = (id: string) => execFileAsync('bun', ['--eval', script], {
                cwd: process.cwd(),
                env: {
                    ...process.env,
                    HAPI_GENERATED_MEDIA_CACHE_DIR: root,
                    CLI_API_TOKEN: 'race-namespace',
                    HAPI_API_URL: configuration.apiUrl,
                    TEST_IMAGE_ID: id,
                },
            })
            await Promise.all([runWorker('worker-a-final-slot'), runWorker('worker-b-final-slot')])
            const finalBins = (await readdir(cacheDir)).filter((name) => name.endsWith('.bin'))
            expect(finalBins).toHaveLength(200)
            for (const name of existingNames) {
                expect(finalBins).toContain(name)
            }
        } finally {
            await rm(root, { recursive: true, force: true })
        }
    })

    it('parses Windows user SIDs and rejects inherited or shared-folder ACLs', () => {
        const sid = 'S-1-5-21-1000-2000-3000-1001'
        expect(parseWindowsWhoamiSid(`"MYHOST\\Alice Smith","${sid}"\r\n`)).toBe(sid)
        expect(parseWindowsWhoamiSid('unparseable output')).toBeNull()

        const cacheDir = 'C:\\Program Files\\Hapi Cache\\generated-media'
        expect(verifyWindowsOwnerOnlyAcl(
            `${cacheDir} MYHOST\\Alice Smith:(OI)(CI)(F)\r\nSuccessfully processed 1 files; Failed processing 0 files\r\n`,
            cacheDir,
            sid,
            'MYHOST\\Alice Smith',
        )).toBe(true)
        expect(verifyWindowsOwnerOnlyAcl(
            `${cacheDir} *${sid}:(OI)(CI)(F)\r\n`,
            cacheDir,
            sid,
        )).toBe(true)
        expect(verifyWindowsOwnerOnlyAcl(
            `${cacheDir} MYHOST\\Alice Smith:(OI)(CI)(F)\r\n        BUILTIN\\Users:(RX)\r\n`,
            cacheDir,
            sid,
            'MYHOST\\Alice Smith',
        )).toBe(false)
        expect(verifyWindowsOwnerOnlyAcl(
            `${cacheDir} MYHOST\\Alice Smith:(I)(OI)(CI)(F)\r\n`,
            cacheDir,
            sid,
            'MYHOST\\Alice Smith',
        )).toBe(false)
        expect(verifyWindowsOwnerOnlyAcl(
            `${cacheDir} NT AUTHORITY\\Authenticated Users:(I)(M)\r\n`,
            cacheDir,
            sid,
            'MYHOST\\Alice Smith',
        )).toBe(false)
    })
})
