import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { waitForServerReady } from './autoStartServer'

afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
})

it('keeps waiting for the hub while it rewrites its database', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hapi-autostart-'))
    const copyPath = join(dir, 'hapi.db.vacuum')
    writeFileSync(copyPath, '')
    vi.stubEnv('DB_PATH', join(dir, 'hapi.db'))
    let healthy = false
    vi.stubGlobal('fetch', async () => ({ ok: healthy }))

    const running = waitForServerReady('http://hub', { exitCode: null, signalCode: null }, 50, 5)
    setTimeout(() => { rmSync(copyPath); healthy = true }, 200)
    expect(await running).toBe(true)

    healthy = false
    writeFileSync(copyPath, '')
    expect(await waitForServerReady('http://hub', { exitCode: 1, signalCode: null }, 50, 5)).toBe(false)
    rmSync(dir, { recursive: true })
})
