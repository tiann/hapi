import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { waitForServerReady } from './autoStartServer'

afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
})

it('keeps waiting while the database is rewritten, by our hub or another one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hapi-autostart-'))
    mkdirSync(join(dir, 'data'))
    writeFileSync(join(dir, 'data', 'hapi.db'), '')
    symlinkSync(join(dir, 'data', 'hapi.db'), join(dir, 'hapi.db'))
    const markerPath = join(dir, 'data', 'hapi.db.vacuum')
    vi.stubEnv('DB_PATH', join(dir, 'hapi.db'))
    let healthy = false
    vi.stubGlobal('fetch', async () => ({ ok: healthy }))
    const running = { exitCode: null, signalCode: null }
    const exited = { exitCode: 1, signalCode: null }

    for (const hub of [running, exited]) {
        healthy = false
        writeFileSync(markerPath, '')
        setTimeout(() => { rmSync(markerPath); healthy = true }, 200)
        expect(await waitForServerReady('http://hub', hub, 50, 5)).toBe(true)
    }

    // Left behind by a kill, and nobody is working on it.
    healthy = false
    writeFileSync(markerPath, '')
    utimesSync(markerPath, 0, 0)
    for (const hub of [running, exited]) {
        expect(await waitForServerReady('http://hub', hub, 50, 5)).toBe(false)
    }
    rmSync(dir, { recursive: true })
})
