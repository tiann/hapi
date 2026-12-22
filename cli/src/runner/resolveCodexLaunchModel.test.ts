import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveCodexLaunchModel } from './resolveCodexLaunchModel'

/** A stand-in `codex` whose app-server lists exactly one model. */
function writeFakeCodex(path: string, model: string): void {
    writeFileSync(path, `#!${process.execPath}
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
    const { id, method } = JSON.parse(line)
    if (id === undefined) return
    const result = method === 'model/list' ? { data: [{ id: '${model}', displayName: '${model}' }] } : {}
    console.log(JSON.stringify({ id, result }))
})
`)
    chmodSync(path, 0o755)
}

describe.skipIf(process.platform === 'win32')('resolveCodexLaunchModel', () => {
    let root: string

    afterEach(() => {
        vi.unstubAllEnvs()
        rmSync(root, { recursive: true, force: true })
    })

    it('reads the catalog of the codex on PATH, which is the one sessions launch', async () => {
        root = mkdtempSync(join(tmpdir(), 'hapi-codex-launch-model-'))
        const bin = join(root, 'bin')
        mkdirSync(bin)
        writeFakeCodex(join(bin, 'codex'), 'gpt-6.2-astra')
        writeFakeCodex(join(root, 'other-codex'), 'gpt-6.3-astra')
        vi.stubEnv('PATH', bin)
        vi.stubEnv('CODEX_HOME', root)
        vi.stubEnv('HAPI_CODEX_APP_SERVER_BIN', join(root, 'other-codex'))

        await expect(resolveCodexLaunchModel('latest:astra')).resolves.toBe('gpt-6.2-astra')
    })
})
