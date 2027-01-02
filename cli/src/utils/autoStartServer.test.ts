import { rmSync, writeFileSync } from 'node:fs'
import { databaseRewriteMarker } from '@hapi/protocol/databaseRewrite'
import { afterEach, expect, it, vi } from 'vitest'
import { configuration } from '@/configuration'
import { spawnHappyCLI } from '@/utils/spawnHappyCLI'
import { maybeAutoStartServer } from './autoStartServer'

vi.mock('@/configuration', async () => {
    const { mkdtempSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    return { configuration: { apiUrl: 'http://hub', happyHomeDir: mkdtempSync(`${tmpdir()}/hapi-autostart-`) } }
})
vi.mock('@/persistence', () => ({ readSettings: async () => ({ cliApiToken: 'token' }) }))
vi.mock('@/ui/logger', () => ({ logger: { debug: () => {} } }))
const kill = vi.hoisted(() => vi.fn())
const unref = vi.hoisted(() => vi.fn())
vi.mock('@/utils/spawnHappyCLI', () => ({ spawnHappyCLI: vi.fn(() => ({ kill, unref, pid: process.pid })) }))
// Nothing listens on the default port.
vi.mock('node:net', async () => {
    const { EventEmitter } = await import('node:events')
    return {
        createConnection: () => {
            const socket = Object.assign(new EventEmitter(), { setTimeout: () => {}, destroy: () => {} })
            setImmediate(() => socket.emit('error', new Error('refused')))
            return socket
        }
    }
})

const marker = databaseRewriteMarker(configuration.happyHomeDir, 3006, process.pid)

afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    rmSync(configuration.happyHomeDir, { recursive: true, force: true })
})

it('waits for a hub that rewrites its database, starts its own only if that one ends, and does not kill it', async () => {
    vi.stubEnv('HAPI_API_URL', '')
    let healthy = false
    vi.stubGlobal('fetch', async () => ({ ok: healthy }))
    vi.useFakeTimers()
    const processOn = vi.spyOn(process, 'on')

    writeFileSync(marker, '')
    let started = maybeAutoStartServer({ quiet: true })
    await vi.advanceTimersByTimeAsync(60_000)
    healthy = true
    await vi.advanceTimersByTimeAsync(1_000)
    await started
    expect(spawnHappyCLI).not.toHaveBeenCalled()

    healthy = false
    started = maybeAutoStartServer({ quiet: true })
    await vi.advanceTimersByTimeAsync(60_000)
    // Killed: no process has this id.
    rmSync(marker)
    writeFileSync(databaseRewriteMarker(configuration.happyHomeDir, 3006, 2 ** 30), '')
    writeFileSync(databaseRewriteMarker(configuration.happyHomeDir, 3007, process.pid), '')
    await vi.advanceTimersByTimeAsync(30_000)
    await started
    expect(spawnHappyCLI).toHaveBeenCalledOnce()
    expect(unref).toHaveBeenCalledOnce()

    // This CLI exits: its hub stays until the rewrite is done.
    const onExit = processOn.mock.calls.find(([event]) => String(event) === 'exit')![1] as () => void
    process.off('exit', onExit)
    writeFileSync(marker, '')
    onExit()
    expect(kill).not.toHaveBeenCalled()
    // Another hub's rewrite is no reason to keep ours.
    writeFileSync(databaseRewriteMarker(configuration.happyHomeDir, 3006, process.ppid), '')
    rmSync(marker)
    onExit()
    expect(kill).toHaveBeenCalledOnce()
})
