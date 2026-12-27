import { rmSync, writeFileSync } from 'node:fs'
import { databaseRewriteMarker } from '@hapi/protocol/databaseRewrite'
import { afterEach, expect, it, vi } from 'vitest'
import { configuration } from '@/configuration'
import { spawnHappyCLI } from '@/utils/spawnHappyCLI'
import { maybeAutoStartServer, waitForServerReady } from './autoStartServer'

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
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    rmSync(configuration.happyHomeDir, { recursive: true, force: true })
})

it('waits for a hub that rewrites its database instead of giving up or starting another', async () => {
    vi.stubEnv('HAPI_API_URL', '')
    let healthy = false
    vi.stubGlobal('fetch', async () => ({ ok: healthy }))

    writeFileSync(marker, String(process.pid))
    await maybeAutoStartServer({ waitForReady: false, quiet: true })
    expect(spawnHappyCLI).not.toHaveBeenCalled()
    setTimeout(() => { rmSync(marker); healthy = true }, 200)
    expect(await waitForServerReady('http://hub', 50, 5)).toBe(true)

    // Left by a killed hub: no process has this id.
    healthy = false
    writeFileSync(marker, String(2 ** 30))
    expect(await waitForServerReady('http://hub', 50, 5)).toBe(false)
    await maybeAutoStartServer({ waitForReady: false, quiet: true })
    expect(spawnHappyCLI).toHaveBeenCalledOnce()
})
