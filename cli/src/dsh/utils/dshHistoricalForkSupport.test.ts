import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveDshHistoricalToolchain } from './dshHistoricalForkSupport'

describe.skipIf(process.platform === 'win32')('DSH historical fork toolchain', () => {
    let root: string
    let officialBin: string
    let desktop: string
    const node = '/usr/bin/node'
    let which: ReturnType<typeof vi.fn<(command: string) => string | null>>

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'hapi-dsh-fork-cli-'))
        const lib = join(root, 'lib')
        mkdirSync(lib)
        officialBin = join(lib, 'bin.js')
        desktop = join(root, 'desktop-launcher')
        writeFileSync(officialBin, '')
        writeFileSync(join(lib, 'profile-boot.js'), '')
        writeFileSync(desktop, '')
        writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2-rc.5' }))
        which = vi.fn((command: string) => command === 'node' ? node : command === 'dsh' ? officialBin : null)
        vi.stubGlobal('Bun', { which })
        vi.stubEnv('HAPI_DSH_ACP_COMMAND', undefined)
        vi.stubEnv('HAPI_DSH_ACP_ARGS_JSON', undefined)
        vi.stubEnv('HAPI_DSH_ACP_CONFIG', undefined)
        vi.stubEnv('HAPI_DSH_FORK_CLI', undefined)
    })

    afterEach(() => {
        vi.unstubAllEnvs()
        vi.unstubAllGlobals()
        rmSync(root, { recursive: true, force: true })
    })

    it('auto-detects the stock package, and resolves an opted-in sidecar instead of the Desktop launcher', () => {
        const auto = resolveDshHistoricalToolchain()
        expect(auto).toMatchObject({ node, bin: expect.stringMatching(/\/lib\/bin\.js$/) })
        vi.stubEnv('HAPI_DSH_ACP_COMMAND', desktop)
        vi.stubEnv('HAPI_DSH_ACP_ARGS_JSON', '["--profile","acp"]')
        which.mockImplementation((command) => command === 'node' ? node : desktop)
        expect(resolveDshHistoricalToolchain()).toBeNull()
        vi.stubEnv('HAPI_DSH_FORK_CLI', officialBin)
        which.mockClear()
        expect(resolveDshHistoricalToolchain()).toEqual(auto)
        expect(which.mock.calls).toEqual([['node']])
    })

    it('rejects a relative or invalid explicit sidecar instead of falling back to the stock CLI', () => {
        vi.stubEnv('HAPI_DSH_FORK_CLI', 'lib/bin.js')
        expect(resolveDshHistoricalToolchain()).toBeNull()
        vi.stubEnv('HAPI_DSH_FORK_CLI', desktop)
        expect(resolveDshHistoricalToolchain()).toBeNull()
        vi.stubEnv('HAPI_DSH_FORK_CLI', officialBin)
        rmSync(join(root, 'lib', 'profile-boot.js'))
        expect(resolveDshHistoricalToolchain()).toBeNull()
    })

    it('requires the exact tested package and a stock ACP profile even with an explicit sidecar', () => {
        vi.stubEnv('HAPI_DSH_FORK_CLI', officialBin)
        vi.stubEnv('HAPI_DSH_ACP_ARGS_JSON', '["--profile","acp","--patch","other.yml"]')
        expect(resolveDshHistoricalToolchain()).toBeNull()
        vi.stubEnv('HAPI_DSH_ACP_ARGS_JSON', '["--profile","acp"]')
        writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2-rc.4' }))
        expect(resolveDshHistoricalToolchain()).toBeNull()
    })
})
