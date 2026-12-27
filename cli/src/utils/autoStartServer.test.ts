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
vi.mock('@/utils/spawnHappyCLI', () => ({ spawnHappyCLI: vi.fn(() => ({ kill: () => {} })) }))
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

const marker = databaseRewriteMarker(configuration.happyHomeDir)

afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    rmSync(configuration.happyHomeDir, { recursive: true, force: true })
})

it('waits for a hub that rewrites its database, and starts its own only if that one ends', async () => {
    vi.stubEnv('HAPI_API_URL', '')
    let healthy = false
    vi.stubGlobal('fetch', async () => ({ ok: healthy }))
    vi.useFakeTimers()

    writeFileSync(marker, String(process.pid))
    let started = maybeAutoStartServer({ quiet: true })
    await vi.advanceTimersByTimeAsync(60_000)
    healthy = true
    await vi.advanceTimersByTimeAsync(1_000)
    await started
    expect(spawnHappyCLI).not.toHaveBeenCalled()

    healthy = false
    started = maybeAutoStartServer({ quiet: true, waitForReady: false })
    await vi.advanceTimersByTimeAsync(60_000)
    // Killed: no process has this id.
    writeFileSync(marker, String(2 ** 30))
    await vi.advanceTimersByTimeAsync(30_000)
    await started
    expect(spawnHappyCLI).toHaveBeenCalledOnce()
})
