import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chmod, mkdir, open, readFile, realpath, rm, stat, symlink, truncate, writeFile } from 'fs/promises'
import { delimiter, join } from 'path'
import { tmpdir } from 'os'
import { execFileSync } from 'child_process'
import { RpcHandlerManager } from '../../../api/rpc/RpcHandlerManager'
import { registerFileHandlers } from './files'
import type { FileReadResponse } from '@hapi/protocol/apiTypes'

vi.mock('fs/promises', async importOriginal => {
    const fs = await importOriginal<typeof import('fs/promises')>()
    return { ...fs, open: vi.fn(fs.open), readFile: vi.fn(fs.readFile), realpath: vi.fn(fs.realpath), stat: vi.fn(fs.stat) }
})

// Simulate permission failures independently of the filesystem's mode bits
// and the user account running the tests.
async function denyRealpath(...paths: string[]): Promise<void> {
    const fs = await vi.importActual<typeof import('fs/promises')>('fs/promises')
    vi.mocked(realpath).mockImplementation((path, options) => {
        if (paths.includes(String(path))) {
            return Promise.reject(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }))
        }
        return fs.realpath(path, options)
    })
}

async function createTempDir(prefix: string): Promise<string> {
    const path = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`)
    await mkdir(path, { recursive: true })
    return realpath(path)
}

describe('file RPC handlers', () => {
    let rootDir: string
    let fixtureDir: string
    let readRoot: string
    let rpc: RpcHandlerManager

    beforeEach(async () => {
        vi.stubEnv('HAPI_READ_ROOTS', '')
        fixtureDir = await createTempDir('hapi-file-handler')
        rootDir = join(fixtureDir, 'workspace')
        readRoot = join(fixtureDir, 'read-root')
        await mkdir(rootDir)
        await mkdir(readRoot)
        rpc = new RpcHandlerManager({ scopePrefix: 'session-test' })
        registerFileHandlers(rpc, rootDir)
    })

    afterEach(async () => {
        vi.useRealTimers()
        vi.mocked(open).mockReset()
        vi.mocked(readFile).mockReset()
        vi.mocked(realpath).mockReset()
        vi.mocked(stat).mockReset()
        vi.unstubAllGlobals()
        vi.unstubAllEnvs()
        await rm(fixtureDir, { recursive: true, force: true })
    })

    async function read(path: string, maxBytes?: number): Promise<FileReadResponse> {
        return JSON.parse(await rpc.handleRequest({
            method: 'session-test:readFile',
            params: JSON.stringify({ path, maxBytes })
        })) as FileReadResponse
    }

    it('reads absolute and relative files from an explicit read root', async () => {
        vi.stubEnv('HAPI_READ_ROOTS', `${delimiter}${readRoot}${delimiter}`)
        await writeFile(join(readRoot, 'notes.md'), 'allowed')
        for (const path of [join(readRoot, 'notes.md'), 'notes.md']) {
            expect(await read(path)).toMatchObject({ success: true, content: Buffer.from('allowed').toString('base64') })
        }
    })

    it('prefers cwd over ordered environment roots', async () => {
        vi.stubEnv('HAPI_READ_ROOTS', [readRoot, fixtureDir].join(delimiter))
        await writeFile(join(fixtureDir, 'notes.md'), 'env')
        await writeFile(join(readRoot, 'notes.md'), 'first root')
        await writeFile(join(rootDir, 'notes.md'), 'cwd')
        expect(await read('notes.md')).toMatchObject({ success: true, content: Buffer.from('cwd').toString('base64') })
        await rm(join(rootDir, 'notes.md'))
        expect(await read('notes.md')).toMatchObject({ success: true, content: Buffer.from('first root').toString('base64') })
    })

    it.each([undefined, 1024])('keeps nested workspace priority past an unrelated stalled root with maxBytes=%s', async maxBytes => {
        const other = join(fixtureDir, 'other')
        const alias = join(fixtureDir, 'alias')
        await mkdir(other)
        await symlink(other, alias, process.platform === 'win32' ? 'junction' : 'dir')
        const slowRoot = join(alias, 'docs')
        const requested = join('docs', 'notes.md')
        const local = join(rootDir, requested)
        await mkdir(join(rootDir, 'docs'))
        await mkdir(join(readRoot, 'docs'))
        await writeFile(local, 'workspace')
        await writeFile(join(readRoot, requested), 'copy')
        vi.stubEnv('HAPI_READ_ROOTS', [slowRoot, readRoot].join(delimiter))
        const fs = await vi.importActual<typeof import('fs/promises')>('fs/promises')
        vi.mocked(realpath).mockImplementation((path, options) =>
            String(path) === slowRoot ? new Promise(() => {}) : fs.realpath(path, options))
        let release!: () => void
        const blocked = new Promise<void>(resolve => { release = resolve })
        vi.mocked(stat).mockImplementation(async (path, options) => {
            if (String(path) === local) await blocked
            return fs.stat(path, options)
        })
        vi.useFakeTimers()
        const response = read(requested, maxBytes)
        try {
            await expect.poll(() => vi.mocked(stat).mock.calls.some(([path]) => path === local), { timeout: 500 }).toBe(true)
            expect(realpath).not.toHaveBeenCalledWith(slowRoot)
            await vi.advanceTimersByTimeAsync(5000)
            await expect.poll(() => vi.mocked(realpath).mock.calls.some(([path]) => path === slowRoot)).toBe(true)
            await vi.advanceTimersByTimeAsync(5000)
        } finally {
            release()
        }
        expect(await response).toMatchObject({ success: true, content: Buffer.from('workspace').toString('base64') })
    })

    it.each([undefined, 1024])('classifies a dangling optional link only after later roots miss with maxBytes=%s', async maxBytes => {
        const later = join(fixtureDir, 'later')
        await mkdir(later)
        vi.stubEnv('HAPI_READ_ROOTS', [readRoot, later].join(delimiter))
        await symlink(join(fixtureDir, 'outside.png'), join(readRoot, 'image.png'), 'file')
        expect(await read('image.png', maxBytes)).toMatchObject({ success: false, reason: 'outside-workspace' })
        await writeFile(join(later, 'image.png'), 'copy')
        expect(await read('image.png', maxBytes)).toMatchObject({ success: true, content: Buffer.from('copy').toString('base64') })
    })

    it.each(['workspace', 'read-root'])('does not resolve unused optional roots after a %s match', async location => {
        const slowRoot = join(fixtureDir, 'slow-root')
        vi.stubEnv('HAPI_READ_ROOTS', (location === 'workspace' ? [slowRoot] : [readRoot, slowRoot]).join(delimiter))
        const filePath = join(location === 'workspace' ? rootDir : readRoot, 'notes.md')
        await writeFile(filePath, 'allowed')
        const fs = await vi.importActual<typeof import('fs/promises')>('fs/promises')
        vi.mocked(realpath).mockImplementation((path, options) => {
            return String(path) === slowRoot ? new Promise(() => {}) : fs.realpath(path, options)
        })

        for (const path of ['notes.md', filePath]) {
            expect(await read(path)).toMatchObject({ success: true, content: Buffer.from('allowed').toString('base64') })
        }
        expect(realpath).not.toHaveBeenCalledWith(slowRoot)
    })

    it.each([undefined, 1024])('reads absolute paths past an unrelated stalled root with maxBytes=%s', async maxBytes => {
        const slowRoot = join(fixtureDir, 'slow-root')
        vi.stubEnv('HAPI_READ_ROOTS', [slowRoot, readRoot].join(delimiter))
        const filePath = join(readRoot, 'notes.md')
        await writeFile(filePath, 'allowed')
        const fs = await vi.importActual<typeof import('fs/promises')>('fs/promises')
        vi.mocked(realpath).mockImplementation((path, options) => {
            return String(path) === slowRoot ? new Promise(() => {}) : fs.realpath(path, options)
        })

        expect(await read(filePath, maxBytes)).toMatchObject({ success: true, content: Buffer.from('allowed').toString('base64') })
        expect(realpath).not.toHaveBeenCalledWith(slowRoot)
    })

    it.each([
        { probe: 'realpath', maxBytes: undefined },
        { probe: 'stat', maxBytes: undefined },
        { probe: 'realpath', maxBytes: 1024 },
        { probe: 'stat', maxBytes: 1024 },
    ])('bounds optional $probe after a cwd miss with maxBytes=$maxBytes', async ({ probe, maxBytes }) => {
        const slowRoot = join(fixtureDir, 'slow-root')
        await mkdir(slowRoot)
        const slowCanonical = await realpath(slowRoot)
        await writeFile(join(readRoot, 'notes.md'), 'allowed')
        vi.stubEnv('HAPI_READ_ROOTS', [slowRoot, readRoot].join(delimiter))
        const fs = await vi.importActual<typeof import('fs/promises')>('fs/promises')
        let markStarted!: () => void
        const started = new Promise<void>(resolve => { markStarted = resolve })
        vi.mocked(realpath).mockImplementation((path, options) => {
            if (probe === 'realpath' && String(path) === slowRoot) {
                markStarted()
                return new Promise(() => {})
            }
            return fs.realpath(path, options)
        })
        vi.mocked(stat).mockImplementation((path, options) => {
            if (probe === 'stat' && String(path) === slowCanonical) {
                markStarted()
                return new Promise(() => {})
            }
            return fs.stat(path, options)
        })
        vi.useFakeTimers()

        const response = read('notes.md', maxBytes)
        await started
        await vi.advanceTimersByTimeAsync(4999)
        expect(realpath).not.toHaveBeenCalledWith(readRoot)
        await vi.advanceTimersByTimeAsync(1)
        expect(await response).toMatchObject({ success: true, content: Buffer.from('allowed').toString('base64') })
        expect(vi.getTimerCount()).toBe(0)
    })

    it.each([
        { probe: 'realpath', maxBytes: undefined },
        { probe: 'stat', maxBytes: undefined },
        { probe: 'realpath', maxBytes: 1024 },
        { probe: 'stat', maxBytes: 1024 },
    ])('bounds a stalled optional candidate $probe before a later match with maxBytes=$maxBytes', async ({ probe, maxBytes }) => {
        const slowRoot = join(fixtureDir, 'slow-root')
        const slowTarget = join(fixtureDir, 'slow-target')
        await mkdir(slowTarget)
        await symlink(slowTarget, slowRoot, process.platform === 'win32' ? 'junction' : 'dir')
        await writeFile(join(readRoot, 'notes.md'), 'allowed')
        vi.stubEnv('HAPI_READ_ROOTS', [slowRoot, readRoot].join(delimiter))
        const fs = await vi.importActual<typeof import('fs/promises')>('fs/promises')
        let markStarted!: () => void
        let finishSlow!: (path: string) => void
        const started = new Promise<void>(resolve => { markStarted = resolve })
        const slowCandidate = join(slowRoot, 'notes.md')
        await writeFile(slowCandidate, 'slow')
        const slowCanonical = await realpath(slowCandidate)
        vi.mocked(realpath).mockImplementation((path, options) => {
            if (probe === 'realpath' && String(path) === slowCandidate) {
                markStarted()
                return new Promise(resolve => { finishSlow = resolve })
            }
            return fs.realpath(path, options)
        })
        vi.mocked(stat).mockImplementation((path, options) => {
            if (probe === 'stat' && String(path) === slowCanonical) {
                markStarted()
                return new Promise(() => {})
            }
            return fs.stat(path, options)
        })
        vi.useFakeTimers()
        const response = read('notes.md', maxBytes)
        await started
        await vi.advanceTimersByTimeAsync(5000)
        expect(await response).toMatchObject({ success: true, content: Buffer.from('allowed').toString('base64') })
        if (probe === 'realpath') finishSlow(slowCanonical)
        await vi.advanceTimersByTimeAsync(0)
        expect(readFile).not.toHaveBeenCalledWith(slowCanonical, expect.anything())
        expect(open).not.toHaveBeenCalledWith(slowCanonical, expect.anything())
        expect(vi.getTimerCount()).toBe(0)
    })

    it.each([
        { probe: 'readFile', maxBytes: undefined },
        { probe: 'open', maxBytes: 1024 },
        { probe: 'read', maxBytes: 1024 },
        { probe: 'final stat', maxBytes: 1024 },
    ])('bounds a stalled optional candidate $probe after successful metadata with maxBytes=$maxBytes', async ({ probe, maxBytes }) => {
        const slowRoot = join(fixtureDir, 'slow-root')
        await mkdir(slowRoot)
        const slowCandidate = join(slowRoot, 'notes.md')
        await writeFile(slowCandidate, 'slow')
        const slowCanonical = await realpath(slowCandidate)
        const slowStats = await stat(slowCanonical)
        await writeFile(join(readRoot, 'notes.md'), 'allowed')
        vi.stubEnv('HAPI_READ_ROOTS', [slowRoot, readRoot].join(delimiter))
        const fs = await vi.importActual<typeof import('fs/promises')>('fs/promises')
        let markStarted!: () => void
        let finishSlow!: () => void
        const started = new Promise<void>(resolve => { markStarted = resolve })
        const slowHandle = probe === 'open' || probe === 'read' ? await fs.open(slowCanonical, 'r') : undefined
        const originalClose = slowHandle?.close.bind(slowHandle)
        let markClosed!: () => void
        const closed = new Promise<void>(resolve => { markClosed = resolve })
        const closeSlow = slowHandle && vi.spyOn(slowHandle, 'close').mockImplementation(async () => {
            await originalClose!()
            markClosed()
        })
        if (probe === 'read' && slowHandle) {
            const originalRead = slowHandle.read
            vi.spyOn(slowHandle, 'read').mockImplementation(async (...args) => {
                markStarted()
                await new Promise<void>(resolve => { finishSlow = resolve })
                return Reflect.apply(originalRead, slowHandle, args)
            })
        }
        vi.mocked(readFile).mockImplementation((path, options) => {
            if (probe === 'readFile' && String(path) === slowCanonical) {
                markStarted()
                return new Promise(resolve => { finishSlow = () => resolve(Buffer.from('slow')) })
            }
            return fs.readFile(path, options)
        })
        vi.mocked(open).mockImplementation((path, flags, mode) => {
            if (probe === 'open' && String(path) === slowCanonical) {
                markStarted()
                return new Promise(resolve => { finishSlow = () => resolve(slowHandle!) })
            }
            if (probe === 'read' && String(path) === slowCanonical) return Promise.resolve(slowHandle!)
            return fs.open(path, flags, mode)
        })
        let fileStats = 0
        vi.mocked(stat).mockImplementation((path, options) => {
            if (String(path) === slowCanonical) {
                fileStats++
                if (probe === 'final stat' && fileStats === 2) {
                    markStarted()
                    return new Promise(resolve => { finishSlow = () => resolve(slowStats) })
                }
            }
            return fs.stat(path, options)
        })
        vi.useFakeTimers()

        const response = read('notes.md', maxBytes)
        await started
        await vi.advanceTimersByTimeAsync(4999)
        expect(realpath).not.toHaveBeenCalledWith(readRoot)
        await vi.advanceTimersByTimeAsync(1)
        expect(await response).toMatchObject({ success: true, content: Buffer.from('allowed').toString('base64') })
        if (slowHandle) expect(closeSlow).not.toHaveBeenCalled()
        finishSlow()
        if (slowHandle) {
            await closed
            expect(closeSlow).toHaveBeenCalledOnce()
            expect(fileStats).toBe(1)
        }
        await vi.advanceTimersByTimeAsync(0)
        expect(vi.getTimerCount()).toBe(0)
    })

    it.each([
        { location: 'optional', maxBytes: undefined },
        { location: 'optional', maxBytes: 1024 },
        { location: 'absolute', maxBytes: undefined },
        { location: 'absolute', maxBytes: 1024 },
        { location: 'workspace symlink', maxBytes: undefined },
        { location: 'workspace symlink', maxBytes: 1024 },
    ])('bounds $location content reads and skips pending retries with maxBytes=$maxBytes', async ({ location, maxBytes }) => {
        const slowRoot = join(fixtureDir, 'slow-root')
        await mkdir(slowRoot)
        await writeFile(join(slowRoot, 'notes.md'), 'slow')
        const slowCanonical = await realpath(join(slowRoot, 'notes.md'))
        await symlink(slowRoot, join(rootDir, 'linked-root'), process.platform === 'win32' ? 'junction' : 'dir')
        await mkdir(join(readRoot, 'linked-root'))
        await writeFile(join(readRoot, 'linked-root', 'notes.md'), 'allowed')
        await writeFile(join(readRoot, 'notes.md'), 'allowed')
        vi.stubEnv('HAPI_READ_ROOTS', [slowRoot, readRoot].join(delimiter))
        const fs = await vi.importActual<typeof import('fs/promises')>('fs/promises')
        let markStarted!: () => void
        let finishSlow!: () => void
        const started = new Promise<void>(resolve => { markStarted = resolve })
        const slowHandle = maxBytes === undefined ? undefined : await fs.open(slowCanonical, 'r')
        const closeSlow = slowHandle && vi.spyOn(slowHandle, 'close')
        const handleStat = slowHandle && vi.spyOn(slowHandle, 'stat')
        const slowRead = vi.fn(async () => {
            markStarted()
            await new Promise<void>(resolve => { finishSlow = resolve })
            return Buffer.from('slow')
        })
        vi.mocked(readFile).mockImplementation((path, options) => {
            return String(path) === slowCanonical ? slowRead() : fs.readFile(path, options)
        })
        if (slowHandle) {
            const originalRead = slowHandle.read
            vi.spyOn(slowHandle, 'read').mockImplementation(async (...args) => {
                await slowRead()
                return Reflect.apply(originalRead, slowHandle, args)
            })
            vi.mocked(open).mockImplementation((path, flags, mode) => {
                return String(path) === slowCanonical ? Promise.resolve(slowHandle) : fs.open(path, flags, mode)
            })
        }
        vi.useFakeTimers()
        const requestPath = location === 'absolute' ? join(slowRoot, 'notes.md')
            : location === 'optional' ? 'notes.md' : join('linked-root', 'notes.md')
        let result: FileReadResponse | undefined
        const response = read(requestPath, maxBytes).then(value => { result = value; return value })
        await started
        try {
            await vi.advanceTimersByTimeAsync(5000)
            await vi.waitFor(() => expect(result).toBeDefined())
            const expected = location === 'absolute'
                ? { success: false, error: expect.stringContaining('ETIMEDOUT') }
                : { success: true, content: Buffer.from('allowed').toString('base64') }
            expect(result).toMatchObject(expected)
            expect(await read(requestPath, maxBytes)).toMatchObject(location === 'absolute'
                ? { success: false }
                : expected)
            expect(slowRead).toHaveBeenCalledOnce()
            if (slowHandle) expect(closeSlow).not.toHaveBeenCalled()
        } finally {
            finishSlow()
            await response
            if (slowHandle) {
                await vi.waitFor(() => expect(closeSlow).toHaveBeenCalledOnce())
                expect(handleStat).toHaveBeenCalledOnce()
            }
        }
    })

    it('shares a stalled content read across validated aliases until it settles', async () => {
        const alias = join(fixtureDir, 'alias')
        const fallback = join(fixtureDir, 'fallback')
        await symlink(readRoot, alias, process.platform === 'win32' ? 'junction' : 'dir')
        await mkdir(fallback)
        const file = join(readRoot, 'notes.md')
        await writeFile(file, 'original')
        await writeFile(join(fallback, 'notes.md'), 'copy')
        vi.stubEnv('HAPI_READ_ROOTS', [readRoot, alias, fallback].join(delimiter))
        const fs = await vi.importActual<typeof import('fs/promises')>('fs/promises')
        let release!: () => void
        const blocked = new Promise<void>(resolve => { release = resolve })
        const slowRead = vi.fn(async () => {
            await blocked
            return Buffer.from('original')
        })
        vi.mocked(readFile).mockImplementation((path, options) =>
            String(path) === file ? slowRead() : fs.readFile(path, options))
        vi.useFakeTimers()
        const response = read('notes.md')
        const expected = { success: true, content: Buffer.from('copy').toString('base64') }
        try {
            await vi.waitFor(() => expect(slowRead).toHaveBeenCalledOnce())
            await vi.advanceTimersByTimeAsync(3400)
            await vi.waitFor(() => expect(vi.mocked(readFile).mock.calls.length).toBe(2))
            expect(slowRead).toHaveBeenCalledOnce()
            expect(await response).toMatchObject(expected)
            expect(await read('notes.md')).toMatchObject(expected)
            expect(slowRead).toHaveBeenCalledOnce()
        } finally {
            release()
            await response
            await vi.advanceTimersByTimeAsync(0)
        }
        expect(await read('notes.md')).toMatchObject({
            success: true, content: Buffer.from('original').toString('base64')
        })
    })

    it.each(['workspace symlink', 'nested optional root'])('bounds candidate resolution through a %s and retains pending probes', async location => {
        const nested = join(rootDir, 'nested')
        await mkdir(nested)
        const requested = location === 'workspace symlink' ? join('linked', 'notes.md') : 'notes.md'
        const candidate = location === 'workspace symlink' ? join(rootDir, requested) : join(nested, requested)
        await mkdir(join(readRoot, 'linked'))
        await writeFile(join(readRoot, requested), 'fallback')
        vi.stubEnv('HAPI_READ_ROOTS', [nested, readRoot].join(delimiter))
        const fs = await vi.importActual<typeof import('fs/promises')>('fs/promises')
        let release!: () => void
        let start!: () => void
        const started = new Promise<void>(resolve => { start = resolve })
        const stalled = vi.fn(async () => {
            start()
            return await new Promise<string>(resolve => { release = () => resolve(candidate) })
        })
        vi.mocked(realpath).mockImplementation((path, options) => String(path) === candidate ? stalled() : fs.realpath(path, options))
        vi.useFakeTimers()
        const result = read(requested)
        await started
        try {
            await vi.advanceTimersByTimeAsync(5000)
            expect(await result).toMatchObject({ success: true, content: Buffer.from('fallback').toString('base64') })
            expect(await read(requested)).toMatchObject({ success: true })
            expect(stalled).toHaveBeenCalledOnce()
        } finally {
            release()
            await result
        }
    })

    it('keeps workspace priority while a sibling read occupies an ancestor root', async () => {
        const sibling = join(fixtureDir, 'shared', 'notes.md')
        await mkdir(join(fixtureDir, 'shared'))
        await writeFile(sibling, 'stalled')
        await writeFile(join(rootDir, 'local.md'), 'workspace')
        await writeFile(join(readRoot, 'local.md'), 'later copy')
        vi.stubEnv('HAPI_READ_ROOTS', [fixtureDir, readRoot].join(delimiter))
        const fs = await vi.importActual<typeof import('fs/promises')>('fs/promises')
        let start!: () => void
        let release!: () => void
        const started = new Promise<void>(resolve => { start = resolve })
        vi.mocked(readFile).mockImplementation(async (path, options) => {
            if (String(path) === join(rootDir, 'local.md')) {
                await new Promise(resolve => setTimeout(resolve, 11_000))
            }
            if (String(path) !== sibling) return fs.readFile(path, options)
            start()
            await new Promise<void>(resolve => { release = resolve })
            return Buffer.from('stalled')
        })
        vi.useFakeTimers()
        const first = read(sibling)
        await started
        try {
            await vi.advanceTimersByTimeAsync(5_000)
            expect(await first).toMatchObject({ success: false, error: expect.stringContaining('ETIMEDOUT') })
            const local = Promise.all([read('local.md'), read(join(rootDir, 'local.md'))])
            await vi.waitFor(() => expect(vi.mocked(readFile).mock.calls).toHaveLength(3))
            await vi.advanceTimersByTimeAsync(11_000)
            for (const result of await local) {
                expect(result).toMatchObject({ success: true, content: Buffer.from('workspace').toString('base64') })
            }
        } finally { release() }
    })

    it.each(['direct', 'alias', 'alias stat', 'first alias read'])('skips a busy nested root (%s) when retrying through a workspace symlink', async mode => {
        const nested = join(rootDir, 'mount')
        const file = join(nested, 'notes.md')
        const requested = join('linked', 'notes.md')
        await mkdir(nested)
        const configured = mode === 'direct' ? nested : join(fixtureDir, 'alias')
        if (configured !== nested) await symlink(nested, configured, process.platform === 'win32' ? 'junction' : 'dir')
        await writeFile(file, 'stalled')
        await symlink(nested, join(rootDir, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
        await mkdir(join(readRoot, 'linked'))
        await writeFile(join(readRoot, requested), 'fallback')
        vi.stubEnv('HAPI_READ_ROOTS', [configured, readRoot].join(delimiter))
        let start!: () => void
        let release!: () => void
        const started = new Promise<void>(resolve => { start = resolve })
        const blocked = new Promise<void>(resolve => { release = resolve })
        if (mode === 'alias stat') {
            const fs = await vi.importActual<typeof import('fs/promises')>('fs/promises')
            vi.mocked(stat).mockImplementation(async (path, options) => {
                if (String(path) === nested) {
                    start()
                    await blocked
                }
                return fs.stat(path, options)
            })
        } else {
            vi.mocked(readFile).mockImplementationOnce(async () => {
                start()
                await blocked
                return Buffer.from('stalled')
            })
        }
        vi.useFakeTimers()
        const first = read(mode === 'first alias read' ? requested : join(configured, 'notes.md'))
        await started
        try {
            await vi.advanceTimersByTimeAsync(5_000)
            if (mode === 'first alias read') {
                await expect.poll(() => vi.mocked(readFile).mock.calls.length, { timeout: 300 }).toBe(2)
                expect(await first).toMatchObject({ success: true, content: Buffer.from('fallback').toString('base64') })
            } else {
                expect(await first).toMatchObject(mode === 'alias stat' ? { success: false }
                    : { success: false, error: expect.stringContaining('ETIMEDOUT') })
            }
            vi.mocked(readFile).mockClear()
            expect(await read(requested)).toMatchObject({ success: true, content: Buffer.from('fallback').toString('base64') })
            expect(vi.mocked(readFile).mock.calls.map(([path]) => path)).toEqual([join(readRoot, requested)])
        } finally { release() }
        await vi.waitFor(async () => expect(await read(requested)).toMatchObject({
            success: true, content: Buffer.from('stalled').toString('base64')
        }))
    })

    it('retains workspace symlink resolution EIO while trying later roots', async () => {
        const mount = join(fixtureDir, 'mount')
        await mkdir(mount)
        await symlink(mount, join(rootDir, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
        const requested = join('linked', 'notes.md')
        await mkdir(join(readRoot, 'linked'))
        await writeFile(join(readRoot, requested), 'fallback')
        vi.stubEnv('HAPI_READ_ROOTS', [mount, readRoot].join(delimiter))
        const fs = await vi.importActual<typeof import('fs/promises')>('fs/promises')
        const error = Object.assign(new Error('EIO: input/output error'), { code: 'EIO' })
        vi.mocked(realpath).mockImplementation((path, options) =>
            String(path) === join(rootDir, requested) ? Promise.reject(error) : fs.realpath(path, options))
        expect(await read(requested)).toMatchObject({ success: true, content: Buffer.from('fallback').toString('base64') })
        await rm(join(readRoot, requested))
        expect(await read(requested)).toMatchObject({ success: false, error: expect.stringContaining('EIO') })
    })

    it.each(['relative', 'absolute'])('keeps unrelated %s workspace files readable after a stalled lookup', async location => {
        await mkdir(join(rootDir, 'linked'))
        await mkdir(join(readRoot, 'linked'))
        await writeFile(join(readRoot, 'linked', 'notes.md'), 'fallback')
        await writeFile(join(rootDir, 'local.md'), 'workspace')
        await writeFile(join(readRoot, 'local.md'), 'optional copy')
        vi.stubEnv('HAPI_READ_ROOTS', readRoot)
        const candidate = join(rootDir, 'linked', 'notes.md')
        const fs = await vi.importActual<typeof import('fs/promises')>('fs/promises')
        let start!: () => void
        let release!: () => void
        const started = new Promise<void>(resolve => { start = resolve })
        const stalled = vi.fn(() => new Promise<string>(resolve => { start(); release = () => resolve(candidate) }))
        vi.mocked(realpath).mockImplementation((path, options) => String(path) === candidate ? stalled() : fs.realpath(path, options))
        vi.useFakeTimers()
        const first = read(join('linked', 'notes.md'))
        await started
        try {
            await vi.advanceTimersByTimeAsync(10_000)
            expect(await first).toMatchObject({ success: true })
            expect(await read(location === 'absolute' ? join(rootDir, 'local.md') : 'local.md')).toMatchObject({
                success: true, content: Buffer.from('workspace').toString('base64')
            })
            expect(await read(join('linked', 'notes.md'))).toMatchObject({ success: true })
            expect(stalled).toHaveBeenCalledOnce()
        } finally { release(); await first }
    })

    it.each([
        { location: 'symlinked parent', maxBytes: undefined },
        { location: 'unresolved alias', maxBytes: undefined },
        { location: 'direct via configured alias', maxBytes: undefined },
        { location: 'direct via configured alias', maxBytes: 1024 },
        { location: 'relative', maxBytes: undefined },
        { location: 'relative', maxBytes: 1024 },
        { location: 'absolute', maxBytes: undefined },
        { location: 'absolute', maxBytes: 1024 },
        { location: 'producing root', maxBytes: undefined },
        { location: 'producing root', maxBytes: 1024 },
    ])('bounds nested optional content reached by $location with maxBytes=$maxBytes', async ({ location, maxBytes }) => {
        const nested = join(rootDir, 'shared')
        await mkdir(nested)
        await writeFile(join(nested, 'notes.md'), 'slow')
        const canonicalFile = await realpath(join(nested, 'notes.md'))
        const alias = join(fixtureDir, 'alias')
        const parentAlias = location === 'symlinked parent'
        const configured = parentAlias ? join(alias, 'shared') : location.endsWith('alias') ? alias : nested
        if (configured !== nested) await symlink(parentAlias ? rootDir : nested, alias, process.platform === 'win32' ? 'junction' : 'dir')
        const requested = location === 'absolute' ? join(nested, 'notes.md')
            : location === 'producing root' ? 'notes.md' : join('shared', 'notes.md')
        await mkdir(join(readRoot, 'shared'))
        await writeFile(join(readRoot, location === 'absolute' ? 'notes.md' : requested), 'fallback')
        vi.stubEnv('HAPI_READ_ROOTS', [configured, readRoot].join(delimiter))
        const fs = await vi.importActual<typeof import('fs/promises')>('fs/promises')
        let ready!: () => void
        const fallbackReady = new Promise<void>(resolve => { ready = resolve })
        if (parentAlias || location === 'unresolved alias') {
            vi.mocked(realpath).mockImplementation((path, options) =>
                String(path) === configured ? new Promise(() => {}) : fs.realpath(path, options))
            vi.mocked(stat).mockImplementation(async (path, options) => {
                const stats = await fs.stat(path, options)
                if (String(path) === readRoot) ready()
                return stats
            })
        }
        let start!: () => void
        let release!: () => void
        const started = new Promise<void>(resolve => { start = resolve })
        vi.mocked(readFile).mockImplementation((path, options) => String(path) === canonicalFile && maxBytes === undefined
            ? new Promise(resolve => { start(); release = () => resolve(Buffer.from('slow')) }) : fs.readFile(path, options))
        vi.mocked(open).mockImplementation((path, flags, mode) => String(path) === canonicalFile && maxBytes !== undefined
            ? new Promise(resolve => { start(); release = () => { void fs.open(path, flags, mode).then(resolve) } }) : fs.open(path, flags, mode))
        vi.useFakeTimers()
        let settled = false
        const response = read(requested, maxBytes).then(result => { settled = true; return result })
        await started
        try {
            await vi.advanceTimersByTimeAsync(5000)
            if (parentAlias || location === 'unresolved alias') {
                // Both probes start at the candidate deadline. Let the healthy
                // directory finish before expiring the stalled alias.
                await fallbackReady
                await expect.poll(() => vi.mocked(realpath).mock.calls.some(([path]) => path === configured)).toBe(true)
                await vi.advanceTimersByTimeAsync(5000)
            }
            await vi.waitFor(() => expect(settled).toBe(true), { timeout: 100 })
            expect(await response).toMatchObject(location === 'absolute'
                ? { success: false, error: expect.stringContaining('ETIMEDOUT') }
                : { success: true, content: Buffer.from('fallback').toString('base64') })
            if (location === 'direct via configured alias') {
                vi.mocked(readFile).mockReset()
                vi.mocked(open).mockReset()
                const retry = await read(join(configured, 'notes.md'), maxBytes)
                expect(retry).toMatchObject({ success: false, error: expect.stringContaining('ETIMEDOUT') })
                expect(readFile).not.toHaveBeenCalled()
                expect(open).not.toHaveBeenCalled()
            }
        } finally { release(); await response; await vi.advanceTimersByTimeAsync(0) }
        if (location === 'direct via configured alias') {
            await vi.waitFor(async () => {
                expect(await read(join(configured, 'notes.md'), maxBytes)).toMatchObject({
                    success: true, content: Buffer.from('slow').toString('base64')
                })
            })
        }
    })

    it.each([
        { code: 'EIO', maxBytes: undefined },
        { code: 'ESTALE', maxBytes: 1024 },
    ])('falls back on immediate $code only for an aliased nested root', async ({ code, maxBytes }) => {
        const nested = join(rootDir, 'shared')
        const alias = join(fixtureDir, 'alias')
        const requested = join('shared', 'notes.md')
        await mkdir(nested)
        await symlink(nested, alias, process.platform === 'win32' ? 'junction' : 'dir')
        await mkdir(join(readRoot, 'shared'))
        await writeFile(join(rootDir, requested), 'unreadable')
        await writeFile(join(readRoot, requested), 'fallback')
        const file = await realpath(join(rootDir, requested))
        const fs = await vi.importActual<typeof import('fs/promises')>('fs/promises')
        const error = Object.assign(new Error(code), { code })
        vi.mocked(readFile).mockImplementation((path, options) => String(path) === file ? Promise.reject(error) : fs.readFile(path, options))
        vi.mocked(open).mockImplementation((path, flags, mode) => String(path) === file ? Promise.reject(error) : fs.open(path, flags, mode))
        vi.stubEnv('HAPI_READ_ROOTS', readRoot)
        expect(await read(requested, maxBytes)).toMatchObject({ success: false, error: expect.stringContaining(code) })
        vi.stubEnv('HAPI_READ_ROOTS', [alias, readRoot].join(delimiter))
        expect(await read(requested, maxBytes)).toMatchObject({ success: true, content: Buffer.from('fallback').toString('base64') })
        await rm(join(readRoot, requested))
        expect(await read(requested, maxBytes)).toMatchObject({ success: false, error: expect.stringContaining(code) })
    })

    it.each([undefined, 1024])('falls back after EIO from a nested producing root with maxBytes=%s', async maxBytes => {
        const nested = join(rootDir, 'shared')
        await mkdir(nested)
        await writeFile(join(nested, 'notes.md'), 'unreadable')
        await writeFile(join(readRoot, 'notes.md'), 'fallback')
        const canonicalFile = await realpath(join(nested, 'notes.md'))
        const fs = await vi.importActual<typeof import('fs/promises')>('fs/promises')
        const error = Object.assign(new Error('EIO: input/output error'), { code: 'EIO' })
        vi.mocked(readFile).mockImplementation((path, options) => String(path) === canonicalFile ? Promise.reject(error) : fs.readFile(path, options))
        vi.mocked(open).mockImplementation((path, flags, mode) => String(path) === canonicalFile ? Promise.reject(error) : fs.open(path, flags, mode))
        vi.stubEnv('HAPI_READ_ROOTS', [nested, readRoot].join(delimiter))
        expect(await read('notes.md', maxBytes)).toMatchObject({ success: true, content: Buffer.from('fallback').toString('base64') })
        await rm(join(readRoot, 'notes.md'))
        expect(await read('notes.md', maxBytes)).toMatchObject({ success: false, error: expect.stringContaining('EIO') })
    })

    it.each([undefined, 1024])('tries relative roots after a lexical workspace denial with maxBytes=%s', async maxBytes => {
        const docs = join(fixtureDir, 'team', 'docs')
        await mkdir(docs, { recursive: true })
        await writeFile(join(docs, 'notes.md'), 'allowed')
        vi.stubEnv('HAPI_READ_ROOTS', docs)
        const requested = join('..', 'docs', 'notes.md')
        expect(await read(requested, maxBytes)).toMatchObject({ success: true, content: Buffer.from('allowed').toString('base64') })
        await rm(join(docs, 'notes.md'))
        expect(await read(requested, maxBytes)).toMatchObject({ success: false, error: expect.stringContaining('Access denied') })
    })

    it('aborts abandoned full-file reads while preserving the pending cleanup slot', async () => {
        await writeFile(join(readRoot, 'notes.md'), 'slow')
        const canonicalFile = await realpath(join(readRoot, 'notes.md'))
        const later = join(fixtureDir, 'later')
        await mkdir(later)
        await writeFile(join(later, 'notes.md'), 'fallback')
        vi.stubEnv('HAPI_READ_ROOTS', [readRoot, later].join(delimiter))
        const fs = await vi.importActual<typeof import('fs/promises')>('fs/promises')
        let signal: AbortSignal | undefined
        let start!: () => void
        let release!: () => void
        const started = new Promise<void>(resolve => { start = resolve })
        const slow = vi.fn(async () => { start(); await new Promise<void>(resolve => { release = resolve }); return Buffer.from('slow') })
        vi.mocked(readFile).mockImplementation((path, options) => {
            if (String(path) !== canonicalFile) return fs.readFile(path, options)
            signal = typeof options === 'object' && options ? options.signal ?? undefined : undefined
            return slow()
        })
        vi.useFakeTimers()
        const result = read('notes.md')
        await started
        try {
            await vi.advanceTimersByTimeAsync(5000)
            expect(await result).toMatchObject({ success: true, content: Buffer.from('fallback').toString('base64') })
            expect(signal?.aborted).toBe(true)
            expect(await read('notes.md')).toMatchObject({ success: true })
            expect(slow).toHaveBeenCalledOnce()
        } finally { release(); await result }
    })

    it('waits for healthy concurrent optional reads instead of skipping the root', async () => {
        await writeFile(join(readRoot, 'notes.md'), 'allowed')
        const canonicalFile = await realpath(join(readRoot, 'notes.md'))
        const fs = await vi.importActual<typeof import('fs/promises')>('fs/promises')
        let finishFirst!: () => void
        let markStarted!: () => void
        const started = new Promise<void>(resolve => { markStarted = resolve })
        let reads = 0
        vi.mocked(readFile).mockImplementation(async (path, options) => {
            if (String(path) === canonicalFile && reads++ === 0) {
                markStarted()
                await new Promise<void>(resolve => { finishFirst = resolve })
            }
            return fs.readFile(path, options)
        })
        vi.stubEnv('HAPI_READ_ROOTS', readRoot)
        const first = read('notes.md')
        await started
        const second = read('notes.md')
        try {
            await vi.waitFor(() => {
                expect(vi.mocked(realpath).mock.calls.filter(([path]) => String(path) === rootDir)).toHaveLength(2)
            })
        } finally {
            finishFirst()
        }
        for (const result of await Promise.all([first, second])) {
            expect(result).toMatchObject({ success: true, content: Buffer.from('allowed').toString('base64') })
        }
        expect(reads).toBe(2)
    })

    it.each([
        { code: 'EIO', maxBytes: undefined },
        { code: 'EIO', maxBytes: 1024 },
        { code: 'ESTALE', maxBytes: undefined },
        { code: 'ESTALE', maxBytes: 1024 },
    ])('continues past optional $code and preserves it without a match with maxBytes=$maxBytes', async ({ code, maxBytes }) => {
        await writeFile(join(readRoot, 'notes.md'), 'unreadable')
        const laterRoot = join(fixtureDir, 'later-root')
        await mkdir(laterRoot)
        await writeFile(join(laterRoot, 'notes.md'), 'allowed')
        const failedCanonical = await realpath(join(readRoot, 'notes.md'))
        const fs = await vi.importActual<typeof import('fs/promises')>('fs/promises')
        const error = Object.assign(new Error(code), { code })
        vi.mocked(readFile).mockImplementation((path, options) => {
            return String(path) === failedCanonical ? Promise.reject(error) : fs.readFile(path, options)
        })
        vi.mocked(open).mockImplementation((path, flags, mode) => {
            return String(path) === failedCanonical ? Promise.reject(error) : fs.open(path, flags, mode)
        })
        vi.stubEnv('HAPI_READ_ROOTS', [readRoot, laterRoot].join(delimiter))
        expect(await read('notes.md', maxBytes)).toMatchObject({ success: true, content: Buffer.from('allowed').toString('base64') })
        await rm(join(laterRoot, 'notes.md'))
        expect(await read('notes.md', maxBytes)).toMatchObject({ success: false, error: expect.stringContaining(code) })
    })

    it.each([undefined, 1024])('skips an escaped symlink but preserves denial without a later match with maxBytes=%s', async maxBytes => {
        const outsideRoot = join(fixtureDir, 'outside')
        await mkdir(outsideRoot)
        await writeFile(join(outsideRoot, 'notes.md'), 'private')
        await mkdir(join(readRoot, 'linked-root'))
        await writeFile(join(readRoot, 'linked-root', 'notes.md'), 'allowed')
        await symlink(outsideRoot, join(rootDir, 'linked-root'), process.platform === 'win32' ? 'junction' : 'dir')
        vi.stubEnv('HAPI_READ_ROOTS', readRoot)
        const relativePath = join('linked-root', 'notes.md')
        expect(await read(relativePath, maxBytes)).toMatchObject({ success: true, content: Buffer.from('allowed').toString('base64') })
        const absolutePath = join(rootDir, relativePath)
        expect(await read(absolutePath, maxBytes)).toMatchObject({ success: false, error: expect.stringContaining('resolved path is outside') })
        await rm(join(readRoot, relativePath))
        expect(await read(relativePath, maxBytes)).toMatchObject({ success: false, error: expect.stringContaining('resolved path is outside') })
    })

    it.each([
        { location: 'workspace', maxBytes: undefined },
        { location: 'workspace', maxBytes: 1024 },
        { location: 'optional', maxBytes: undefined },
        { location: 'optional', maxBytes: 1024 },
    ])('bounds a stalled root before a healthy root alias from $location with maxBytes=$maxBytes', async ({ location, maxBytes }) => {
        const slowRoot = join(fixtureDir, 'slow-root')
        const alias = join(fixtureDir, 'root-alias')
        const candidateRoot = location === 'workspace' ? rootDir : join(fixtureDir, 'candidate-root')
        if (location === 'optional') await mkdir(candidateRoot)
        await symlink(readRoot, alias, process.platform === 'win32' ? 'junction' : 'dir')
        await symlink(readRoot, join(candidateRoot, 'linked-root'), process.platform === 'win32' ? 'junction' : 'dir')
        await writeFile(join(readRoot, 'notes.md'), 'allowed')
        const extraRoots = location === 'workspace' ? [slowRoot, alias] : [candidateRoot, slowRoot, alias]
        vi.stubEnv('HAPI_READ_ROOTS', extraRoots.join(delimiter))
        const fs = await vi.importActual<typeof import('fs/promises')>('fs/promises')
        let markStarted!: () => void
        const started = new Promise<void>(resolve => { markStarted = resolve })
        vi.mocked(realpath).mockImplementation((path, options) => {
            if (String(path) === slowRoot) {
                markStarted()
                return new Promise(() => {})
            }
            return fs.realpath(path, options)
        })
        vi.useFakeTimers()

        const response = read(join('linked-root', 'notes.md'), maxBytes)
        await started
        await vi.advanceTimersByTimeAsync(Math.floor(10_000 / extraRoots.length) - 1)
        expect(realpath).not.toHaveBeenCalledWith(alias)
        await vi.advanceTimersByTimeAsync(2)
        expect(await response).toMatchObject({ success: true, content: Buffer.from('allowed').toString('base64') })
        expect(vi.getTimerCount()).toBe(0)
    })

    it.each(['relative', 'outside'])('reports a producing directory timeout only for a relevant %s lookup', async mode => {
        vi.stubEnv('HAPI_READ_ROOTS', readRoot)
        await writeFile(join(readRoot, 'image.png'), 'original')
        const fs = await vi.importActual<typeof import('fs/promises')>('fs/promises')
        const directory = await realpath(readRoot)
        let start!: () => void
        const started = new Promise<void>(resolve => { start = resolve })
        vi.mocked(stat).mockImplementation((path, options) => {
            if (String(path) !== directory) return fs.stat(path, options)
            start()
            return new Promise(() => {})
        })
        if (mode === 'outside') {
            await writeFile(join(fixtureDir, 'outside.png'), 'private')
            await symlink(join(fixtureDir, 'outside.png'), join(rootDir, 'image.png'), 'file')
        }
        vi.useFakeTimers()
        const response = read('image.png', 1024)
        await started
        await vi.advanceTimersByTimeAsync(10_000)
        expect(await response).toMatchObject({
            success: false, reason: mode === 'relative' ? 'read-failed' : 'outside-workspace'
        })
        expect(open).not.toHaveBeenCalled()
    })

    it.each(['retry', 'alias timeout', 'fallback', 'invalid'])('checks directory metadata before reading a linked image (%s)', async mode => {
        const alias = join(fixtureDir, 'alias')
        const fallback = join(fixtureDir, 'fallback')
        await symlink(readRoot, alias, process.platform === 'win32' ? 'junction' : 'dir')
        await symlink(readRoot, join(rootDir, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
        const requested = join('linked', 'image.png')
        const image = join(readRoot, 'image.png')
        await writeFile(image, 'original')
        await mkdir(join(fallback, 'linked'), { recursive: true })
        if (mode === 'fallback') await writeFile(join(fallback, requested), 'copy')
        vi.stubEnv('HAPI_READ_ROOTS', [alias, fallback].join(delimiter))
        const fs = await vi.importActual<typeof import('fs/promises')>('fs/promises')
        const directory = await realpath(readRoot)
        let start!: () => void
        let release!: () => void
        const started = new Promise<void>(resolve => { start = resolve })
        if (mode === 'alias timeout') {
            vi.mocked(realpath).mockImplementation((path, options) => {
                if (String(path) !== alias) return fs.realpath(path, options)
                start()
                return new Promise(resolve => { release = () => resolve(directory) })
            })
        } else {
            vi.mocked(stat).mockImplementation((path, options) => {
                if (String(path) !== directory) return fs.stat(path, options)
                if (mode === 'invalid') return fs.stat(image, options)
                return new Promise(resolve => {
                    start()
                    release = () => { void fs.stat(path, options).then(resolve) }
                })
            })
        }
        vi.useFakeTimers()
        const response = read(requested, 1024)
        if (mode !== 'invalid') {
            await started
            await vi.advanceTimersByTimeAsync(5000)
        }
        try {
            expect(await response).toMatchObject(mode === 'fallback'
                ? { success: true, content: Buffer.from('copy').toString('base64') }
                : { success: false, reason: mode === 'invalid' ? 'outside-workspace' : 'read-failed' })
            expect(open).not.toHaveBeenCalledWith(image, expect.anything())
        } finally {
            release?.()
            vi.mocked(stat).mockReset()
        }
        if (mode === 'retry' || mode === 'alias timeout') {
            vi.mocked(realpath).mockReset()
            await vi.waitFor(async () => expect(await read(requested, 1024)).toMatchObject({
                success: true, content: Buffer.from('original').toString('base64')
            }))
        }
    })

    it('classifies a missing absolute target through a workspace link inside a configured root', async () => {
        vi.stubEnv('HAPI_READ_ROOTS', readRoot)
        const link = join(rootDir, 'linked')
        await symlink(readRoot, link, process.platform === 'win32' ? 'junction' : 'dir')
        expect(await read(join(link, 'missing.png'), 1024)).toMatchObject({ success: false, reason: 'not-found' })
    })

    it('does not restore a timed-out root grant when its probe finishes late', async () => {
        const slowRoot = join(fixtureDir, 'slow-root')
        await mkdir(slowRoot)
        const slowCanonical = await realpath(slowRoot)
        const slowStats = await stat(slowCanonical)
        const readCanonical = await realpath(readRoot)
        await writeFile(join(slowRoot, 'notes.md'), 'private')
        await symlink(slowRoot, join(readRoot, 'linked-root'), process.platform === 'win32' ? 'junction' : 'dir')
        vi.stubEnv('HAPI_READ_ROOTS', [slowRoot, readRoot].join(delimiter))
        const fs = await vi.importActual<typeof import('fs/promises')>('fs/promises')
        let finishSlow!: (path: string) => void
        let finishHealthy!: (path: string) => void
        let markSlowStarted!: () => void
        let markHealthyStarted!: () => void
        const slowStarted = new Promise<void>(resolve => { markSlowStarted = resolve })
        const healthyStarted = new Promise<void>(resolve => { markHealthyStarted = resolve })
        vi.mocked(realpath).mockImplementation((path, options) => {
            if (String(path) === slowRoot) {
                markSlowStarted()
                return new Promise(resolve => { finishSlow = resolve })
            }
            if (String(path) === readRoot) {
                markHealthyStarted()
                return new Promise(resolve => { finishHealthy = resolve })
            }
            return fs.realpath(path, options)
        })
        vi.mocked(stat).mockImplementation((path, options) => {
            return String(path) === slowCanonical ? Promise.resolve(slowStats) : fs.stat(path, options)
        })
        vi.useFakeTimers()

        const response = read(join('linked-root', 'notes.md'))
        await slowStarted
        await vi.advanceTimersByTimeAsync(5000)
        await healthyStarted
        finishSlow(slowCanonical)
        await vi.advanceTimersByTimeAsync(0)
        finishHealthy(readCanonical)
        expect(await response).toMatchObject({ success: false, reason: 'read-failed', error: expect.stringContaining('ETIMEDOUT') })
        expect(readFile).not.toHaveBeenCalled()
        expect(open).not.toHaveBeenCalled()
        expect(vi.getTimerCount()).toBe(0)
    })

    it.each([
        { parent: 'canonical', maxBytes: undefined },
        { parent: 'canonical', maxBytes: 1024 },
        { parent: 'aliased', maxBytes: undefined },
        { parent: 'aliased', maxBytes: 1024 }
    ])('prioritizes workspace symlink targets under a $parent parent with maxBytes=$maxBytes', async ({ parent, maxBytes }) => {
        const slowRoot = join(fixtureDir, 'slow-root')
        const alias = join(fixtureDir, 'alias')
        const targetParent = join(fixtureDir, 'target')
        const target = join(targetParent, 'files')
        await mkdir(target, { recursive: true })
        if (parent === 'aliased') await symlink(targetParent, alias, process.platform === 'win32' ? 'junction' : 'dir')
        const configured = join(parent === 'aliased' ? alias : targetParent, 'files')
        vi.stubEnv('HAPI_READ_ROOTS', [slowRoot, configured].join(delimiter))
        await writeFile(join(target, 'notes.md'), 'allowed')
        await symlink(target, join(rootDir, 'linked-root'), process.platform === 'win32' ? 'junction' : 'dir')
        const fs = await vi.importActual<typeof import('fs/promises')>('fs/promises')
        vi.mocked(realpath).mockImplementation((path, options) => {
            return String(path) === slowRoot
                ? Promise.reject(new Error('Unexpected lookup of stalled root'))
                : fs.realpath(path, options)
        })

        for (const path of [join('linked-root', 'notes.md'), join(rootDir, 'linked-root', 'notes.md')]) {
            expect(await read(path, maxBytes)).toMatchObject({ success: true, content: Buffer.from('allowed').toString('base64') })
        }
        expect(realpath).not.toHaveBeenCalledWith(slowRoot)
    })

    it.each([undefined, 1024])('checks canonical containment after prioritizing a configured root with maxBytes=%s', async maxBytes => {
        vi.stubEnv('HAPI_READ_ROOTS', readRoot)
        await writeFile(join(readRoot, 'notes.md'), 'private')
        await symlink(readRoot, join(rootDir, 'linked-root'), process.platform === 'win32' ? 'junction' : 'dir')
        const otherRoot = join(fixtureDir, 'other-root')
        await mkdir(otherRoot)
        const otherCanonical = await realpath(otherRoot)
        const fs = await vi.importActual<typeof import('fs/promises')>('fs/promises')
        vi.mocked(realpath).mockImplementation((path, options) => {
            return String(path) === readRoot ? Promise.resolve(otherCanonical) : fs.realpath(path, options)
        })

        expect(await read(join('linked-root', 'notes.md'), maxBytes)).toMatchObject({
            success: false,
            error: expect.stringContaining('resolved path is outside')
        })
        expect(readFile).not.toHaveBeenCalled()
        expect(open).not.toHaveBeenCalled()
    })

    it.skipIf(process.platform === 'win32').each([undefined, 1024])('skips named pipes and preserves their file-type error with maxBytes=%s', async maxBytes => {
        const laterRoot = join(fixtureDir, 'later-root')
        await mkdir(laterRoot)
        const pipePath = join(readRoot, 'notes.md')
        execFileSync('mkfifo', [pipePath])
        const pipeCanonical = await realpath(pipePath)
        const filePath = join(laterRoot, 'notes.md')
        await writeFile(filePath, 'allowed')
        vi.stubEnv('HAPI_READ_ROOTS', [readRoot, laterRoot].join(delimiter))
        const fs = await vi.importActual<typeof import('fs/promises')>('fs/promises')
        const error = new Error('Unexpected read of a named pipe')
        vi.mocked(readFile).mockImplementation((path, options) => {
            return String(path) === pipeCanonical ? Promise.reject(error) : fs.readFile(path, options)
        })
        vi.mocked(open).mockImplementation((path, flags, mode) => {
            return String(path) === pipeCanonical ? Promise.reject(error) : fs.open(path, flags, mode)
        })

        expect(await read('notes.md', maxBytes)).toMatchObject({ success: true, content: Buffer.from('allowed').toString('base64') })
        await rm(filePath)
        const response = await read('notes.md', maxBytes)
        expect(response.success).toBe(false)
        expect(response.error).toContain('not a regular file')
        expect(response.error).toContain(`Tried: ${JSON.stringify(join(rootDir, 'notes.md'))}, ${JSON.stringify(pipePath)}, ${JSON.stringify(filePath)}`)
        expect(readFile).not.toHaveBeenCalledWith(pipeCanonical, expect.anything())
        expect(open).not.toHaveBeenCalledWith(pipeCanonical, expect.anything())
    })

    it.each([undefined, 1024])('continues past directory candidates and preserves their error with maxBytes=%s', async maxBytes => {
        const directoryPath = join(rootDir, 'diagram.png')
        const filePath = join(readRoot, 'diagram.png')
        await mkdir(directoryPath)
        await writeFile(filePath, 'allowed')
        vi.stubEnv('HAPI_READ_ROOTS', readRoot)

        expect(await read('diagram.png', maxBytes)).toMatchObject({ success: true, content: Buffer.from('allowed').toString('base64') })

        await rm(filePath)
        const response = await read('diagram.png', maxBytes)
        expect(response.success).toBe(false)
        expect(response.error).toContain('EISDIR')
        expect(response.error).toContain(`Tried: ${JSON.stringify(directoryPath)}, ${JSON.stringify(filePath)}`)
    })

    it('tries environment roots in order and tolerates a missing root', async () => {
        vi.stubEnv('HAPI_READ_ROOTS', [join(fixtureDir, 'missing'), readRoot, fixtureDir].join(delimiter))
        await writeFile(join(readRoot, 'notes.md'), 'first')
        await writeFile(join(fixtureDir, 'notes.md'), 'second')
        expect(await read('notes.md')).toMatchObject({ success: true, content: Buffer.from('first').toString('base64') })
    })

    it('fails closed when cwd is unavailable even with a healthy extra root', async () => {
        vi.stubEnv('HAPI_READ_ROOTS', readRoot)
        const filePath = join(readRoot, 'notes.md')
        await writeFile(filePath, 'allowed')
        await rm(rootDir, { recursive: true })
        for (const path of ['notes.md', filePath]) {
            expect(await read(path)).toMatchObject({ success: false, error: expect.stringContaining('ENOENT') })
        }
    })

    it('requires cwd to remain a directory before reading extra roots', async () => {
        vi.stubEnv('HAPI_READ_ROOTS', readRoot)
        const filePath = join(readRoot, 'notes.md')
        await writeFile(filePath, 'allowed')
        await rm(rootDir, { recursive: true })
        await writeFile(rootDir, 'replacement')

        for (const path of ['notes.md', filePath]) {
            expect(await read(path)).toMatchObject({ success: false, error: expect.stringContaining('ENOTDIR') })
        }
        expect(realpath).not.toHaveBeenCalledWith(readRoot)
    })

    it('skips non-directory extra roots without granting access to them', async () => {
        const fileRoot = join(fixtureDir, 'file-root.md')
        await writeFile(fileRoot, 'private')
        await writeFile(join(readRoot, 'notes.md'), 'allowed')
        vi.stubEnv('HAPI_READ_ROOTS', [fileRoot, readRoot].join(delimiter))

        expect(await read(fileRoot)).toMatchObject({ success: false, error: expect.stringContaining('Access denied') })
        expect(readFile).not.toHaveBeenCalled()
        expect(await read('notes.md')).toMatchObject({ success: true, content: Buffer.from('allowed').toString('base64') })
        expect(realpath).not.toHaveBeenCalledWith(join(fileRoot, 'notes.md'))
    })

    it('skips an unavailable extra root and keeps later roots readable', async () => {
        const unavailableRoot = join(fixtureDir, 'unavailable')
        await mkdir(unavailableRoot)
        vi.stubEnv('HAPI_READ_ROOTS', [unavailableRoot, readRoot].join(delimiter))
        await writeFile(join(readRoot, 'notes.md'), 'allowed')
        const unavailableCandidate = join(unavailableRoot, 'notes.md')
        await denyRealpath(unavailableRoot, unavailableCandidate)

        expect(await read('notes.md')).toMatchObject({ success: true, content: Buffer.from('allowed').toString('base64') })
        expect(realpath).not.toHaveBeenCalledWith(unavailableCandidate)
    })

    it('does not authorize reads through an unresolved extra root', async () => {
        vi.stubEnv('HAPI_READ_ROOTS', readRoot)
        const filePath = join(readRoot, 'notes.md')
        await writeFile(filePath, 'fixture')
        await denyRealpath(readRoot)

        expect(await read(filePath)).toMatchObject({ success: false, error: expect.stringContaining('Access denied') })
        expect(realpath).not.toHaveBeenCalledWith(filePath)

        await symlink(readRoot, join(rootDir, 'linked-root'), process.platform === 'win32' ? 'junction' : 'dir')
        expect(await read(join('linked-root', 'notes.md'))).toMatchObject({ success: false, error: expect.stringContaining('resolved path is outside') })
    })

    it('continues past candidate permission errors and reports them if no candidate succeeds', async () => {
        const laterRoot = join(fixtureDir, 'later-root')
        await mkdir(laterRoot)
        await writeFile(join(laterRoot, 'notes.md'), 'allowed')
        const deniedCandidate = join(readRoot, 'notes.md')
        await denyRealpath(deniedCandidate)

        vi.stubEnv('HAPI_READ_ROOTS', [readRoot, laterRoot].join(delimiter))
        expect(await read('notes.md')).toMatchObject({ success: true, content: Buffer.from('allowed').toString('base64') })

        vi.stubEnv('HAPI_READ_ROOTS', readRoot)
        const response = await read('notes.md')
        expect(response.success).toBe(false)
        expect(response.error).toContain('EACCES')
        expect(response.error).toContain(`Tried: ${JSON.stringify(join(rootDir, 'notes.md'))}, ${JSON.stringify(deniedCandidate)}`)
    })

    it.each([undefined, 1024])('skips ELOOP candidates and retains the error with maxBytes=%s', async maxBytes => {
        const laterRoot = join(fixtureDir, 'later-root')
        await mkdir(laterRoot)
        const laterCandidate = join(laterRoot, 'notes.md')
        await writeFile(laterCandidate, 'allowed')
        const loopCandidate = join(readRoot, 'notes.md')
        const fs = await vi.importActual<typeof import('fs/promises')>('fs/promises')
        // Simulate ELOOP without requiring file-symlink privileges on Windows.
        vi.mocked(realpath).mockImplementation((path, options) => {
            return String(path) === loopCandidate
                ? Promise.reject(Object.assign(new Error('ELOOP: too many symbolic links'), { code: 'ELOOP' }))
                : fs.realpath(path, options)
        })
        vi.stubEnv('HAPI_READ_ROOTS', [readRoot, laterRoot].join(delimiter))

        expect(await read('notes.md', maxBytes)).toMatchObject({ success: true, content: Buffer.from('allowed').toString('base64') })
        await rm(laterCandidate)
        const response = await read('notes.md', maxBytes)
        expect(response.success).toBe(false)
        expect(response.error).toContain('ELOOP')
        expect(response.error).toContain(`Tried: ${JSON.stringify(join(rootDir, 'notes.md'))}, ${JSON.stringify(loopCandidate)}, ${JSON.stringify(laterCandidate)}`)
    })

    it.each([
        { code: 'EACCES', maxBytes: undefined },
        { code: 'EPERM', maxBytes: undefined },
        { code: 'EACCES', maxBytes: 1024 },
        { code: 'EPERM', maxBytes: 1024 },
    ])('tries later roots after $code while reading with maxBytes=$maxBytes', async ({ code, maxBytes }) => {
        const deniedCandidate = join(rootDir, 'notes.md')
        await writeFile(deniedCandidate, 'unreadable')
        await writeFile(join(readRoot, 'notes.md'), 'allowed')
        const deniedCanonical = await realpath(deniedCandidate)
        const fs = await vi.importActual<typeof import('fs/promises')>('fs/promises')
        const error = Object.assign(new Error(`${code}: permission denied`), { code })
        vi.mocked(readFile).mockImplementation((path, options) => {
            return String(path) === deniedCanonical ? Promise.reject(error) : fs.readFile(path, options)
        })
        vi.mocked(open).mockImplementation((path, flags, mode) => {
            return String(path) === deniedCanonical ? Promise.reject(error) : fs.open(path, flags, mode)
        })
        vi.stubEnv('HAPI_READ_ROOTS', readRoot)

        expect(await read('notes.md', maxBytes)).toMatchObject({ success: true, content: Buffer.from('allowed').toString('base64') })
        if (maxBytes === undefined) {
            expect(readFile).toHaveBeenCalledWith(deniedCanonical, { signal: expect.any(AbortSignal) })
        } else {
            expect(open).toHaveBeenCalledWith(deniedCanonical, expect.anything())
        }

        await rm(join(readRoot, 'notes.md'))
        const response = await read('notes.md', maxBytes)
        expect(response.success).toBe(false)
        expect(response.error).toContain(code)
        expect(response.error).toContain(`Tried: ${JSON.stringify(deniedCandidate)}, ${JSON.stringify(join(readRoot, 'notes.md'))}`)
    })

    it.each(['workspace', 'read-root'])('preserves case when authorizing a canonical %s path on Windows', async location => {
        const grantedRoot = location === 'workspace' ? rootDir : readRoot
        const candidate = join(grantedRoot, 'notes.md')
        await writeFile(candidate, 'private')
        const canonicalRoot = await realpath(grantedRoot)
        const caseDistinctSibling = join(canonicalRoot, '..', location.toUpperCase(), 'notes.md')
        const fs = await vi.importActual<typeof import('fs/promises')>('fs/promises')
        vi.mocked(realpath).mockImplementation((path, options) => {
            return String(path) === candidate ? Promise.resolve(caseDistinctSibling) : fs.realpath(path, options)
        })
        vi.stubEnv('HAPI_READ_ROOTS', readRoot)
        vi.stubGlobal('process', { ...process, platform: 'win32' })

        for (const maxBytes of [undefined, 1024]) {
            expect(await read('notes.md', maxBytes)).toMatchObject({ success: false, error: expect.stringContaining('resolved path is outside') })
        }
        expect(readFile).not.toHaveBeenCalled()
        expect(open).not.toHaveBeenCalled()
    })

    it('resolves relative extra roots against the working directory', async () => {
        vi.stubEnv('HAPI_READ_ROOTS', join('..', 'read-root'))
        await writeFile(join(readRoot, 'notes.md'), 'allowed')
        expect(await read('notes.md')).toMatchObject({ success: true, content: Buffer.from('allowed').toString('base64') })
    })

    it('does not expand WriteFile scope when a read root is configured', async () => {
        await writeFile(join(readRoot, 'notes.md'), 'allowed')
        expect((await read(join(readRoot, 'notes.md'))).success).toBe(false)
        vi.stubEnv('HAPI_READ_ROOTS', readRoot)
        expect((await read(join(readRoot, 'notes.md'))).success).toBe(true)
        const response = JSON.parse(await rpc.handleRequest({
            method: 'session-test:writeFile',
            params: JSON.stringify({ path: join(readRoot, 'new.md'), content: Buffer.from('write').toString('base64') })
        })) as { success: boolean; error?: string }
        expect(response.success).toBe(false)
        expect(response.error).toContain('outside the working directory')
    })

    it('rejects traversal and sibling directories with a matching root prefix', async () => {
        vi.stubEnv('HAPI_READ_ROOTS', readRoot)
        const sibling = `${readRoot}-private`
        await mkdir(sibling)
        await writeFile(join(sibling, 'notes.md'), 'private')
        for (const path of ['../read-root-private/notes.md', join(sibling, 'notes.md')]) {
            const response = await read(path)
            expect(response.success).toBe(false)
            expect(response.error).toContain('Access denied')
        }
    })

    it('lists only paths actually tried and does not recursively guess filenames', async () => {
        vi.stubEnv('HAPI_READ_ROOTS', readRoot)
        await mkdir(join(readRoot, 'nested'))
        await writeFile(join(readRoot, 'nested', 'notes.md'), 'nested')
        const response = await read('notes.md')
        expect(response.success).toBe(false)
        expect(response.error).toContain(`Tried: ${JSON.stringify(join(rootDir, 'notes.md'))}, ${JSON.stringify(join(readRoot, 'notes.md'))}`)
        expect(response.error).not.toContain(join(readRoot, 'nested'))
    })

    it('rejects symlink escape from a read root for ordinary and bounded reads', async () => {
        vi.stubEnv('HAPI_READ_ROOTS', readRoot)
        const outsideRoot = join(fixtureDir, 'outside')
        await mkdir(outsideRoot)
        await writeFile(join(outsideRoot, 'private.md'), 'private')
        await symlink(outsideRoot, join(readRoot, 'linked-root'), process.platform === 'win32' ? 'junction' : 'dir')
        for (const maxBytes of [undefined, 1024]) {
            const response = JSON.parse(await rpc.handleRequest({
                method: 'session-test:readFile',
                params: JSON.stringify({ path: join('linked-root', 'private.md'), maxBytes })
            })) as FileReadResponse
            expect(response.success).toBe(false)
            expect(response.error).toContain('resolved path is outside')
            expect(response.error).toContain(JSON.stringify(join(readRoot, 'linked-root', 'private.md')))
        }
    })

    it('realpaths symlinked roots and permits symlinks to files inside allowed roots', async () => {
        const alias = join(fixtureDir, 'alias')
        await symlink(readRoot, alias, process.platform === 'win32' ? 'junction' : 'dir')
        vi.stubEnv('HAPI_READ_ROOTS', alias)
        await writeFile(join(readRoot, 'notes.md'), 'allowed')
        await symlink(readRoot, join(rootDir, 'linked-root'), process.platform === 'win32' ? 'junction' : 'dir')
        for (const path of ['notes.md', join('linked-root', 'notes.md'), join(alias, 'notes.md')]) {
            expect((await read(path)).success).toBe(true)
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

    it('reports the cwd-relative path that does not exist', async () => {
        const response = await rpc.handleRequest({
            method: 'session-test:readFile',
            params: JSON.stringify({ path: 'nested/missing.txt' })
        })
        const parsed = JSON.parse(response) as { success: boolean; error?: string }
        expect(parsed.success).toBe(false)
        expect(parsed.error).toContain('ENOENT')
        expect(parsed.error).toContain(JSON.stringify(join(rootDir, 'nested', 'missing.txt')))
    })

    it('denies absolute files outside the cwd without explicit read roots', async () => {
        const response = await rpc.handleRequest({
            method: 'session-test:readFile',
            params: JSON.stringify({ path: join(rootDir, '..', 'outside.txt') })
        })
        const parsed = JSON.parse(response) as { success: boolean; error?: string }
        expect(parsed.success).toBe(false)
        expect(parsed.error).toContain('Access denied')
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
        await writeFile(join(readRoot, 'large.png'), Buffer.alloc(1))
        vi.stubEnv('HAPI_READ_ROOTS', readRoot)

        const response = await rpc.handleRequest({
            method: 'session-test:readFile',
            params: JSON.stringify({ path: 'large.png', maxBytes: 16 })
        })
        const parsed = JSON.parse(response) as { success: boolean; error?: string; reason?: string; size?: number }

        expect(parsed.success).toBe(false)
        expect(parsed.error).toContain('too large')
        expect(realpath).not.toHaveBeenCalledWith(readRoot)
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
