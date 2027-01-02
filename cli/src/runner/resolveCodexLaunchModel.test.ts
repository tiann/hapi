import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { _resetCodexModelsCacheForTests } from '@/modules/common/codexModels'
import { resolveCodexLaunchModel } from './resolveCodexLaunchModel'

/** A stand-in `codex` whose app-server lists one model per page. */
function writeFakeCodex(path: string, version: string, ...models: string[]): void {
    writeFileSync(path, `#!${process.execPath}
if (process.argv.includes('--version')) {
    console.log('codex-cli ${version}')
    process.exit(0)
}
const models = ${JSON.stringify(models)}
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
    const { id, method, params } = JSON.parse(line)
    if (id === undefined) return
    const page = Number(params?.cursor ?? 0)
    const result = method === 'model/list' ? {
        data: [{ id: models[page], displayName: models[page] }],
        nextCursor: page + 1 < models.length ? String(page + 1) : null
    } : {}
    console.log(JSON.stringify({ id, result }))
})
`)
    chmodSync(path, 0o755)
}

describe.skipIf(process.platform === 'win32')('resolveCodexLaunchModel', () => {
    let root: string
    let bin: string

    beforeEach(() => {
        _resetCodexModelsCacheForTests()
        root = mkdtempSync(join(tmpdir(), 'hapi-codex-launch-model-'))
        bin = join(root, 'bin')
        mkdirSync(bin)
        vi.stubEnv('PATH', bin)
        vi.stubEnv('CODEX_HOME', root)
    })

    afterEach(() => {
        vi.unstubAllEnvs()
        rmSync(root, { recursive: true, force: true })
    })

    it('reads the catalog of the codex on PATH, which is the one sessions launch', async () => {
        writeFakeCodex(join(bin, 'codex'), '1.0.0', 'gpt-6.2-astra')
        writeFakeCodex(join(root, 'other-codex'), '1.1.0', 'gpt-6.3-astra')
        vi.stubEnv('HAPI_CODEX_APP_SERVER_BIN', join(root, 'other-codex'))

        await expect(resolveCodexLaunchModel('latest:astra')).resolves.toBe('gpt-6.2-astra')
    })
    it('looks again after codex is upgraded in place', async () => {
        writeFakeCodex(join(bin, 'codex'), '1.0.0', 'gpt-6.2-astra')
        await expect(resolveCodexLaunchModel('latest:astra')).resolves.toBe('gpt-6.2-astra')

        writeFakeCodex(join(bin, 'codex'), '1.1.0', 'gpt-6.3-astra')
        await expect(resolveCodexLaunchModel('latest:astra')).resolves.toBe('gpt-6.3-astra')
    })

    it('considers every page of the catalog', async () => {
        writeFakeCodex(join(bin, 'codex'), '1.0.0', 'gpt-6.2-astra', 'gpt-7-sol', 'gpt-6.3-astra')
        await expect(resolveCodexLaunchModel('latest:astra')).resolves.toBe('gpt-6.3-astra')
    })
})
