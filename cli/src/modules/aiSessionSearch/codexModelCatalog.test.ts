import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { listAiSearchCodexModels } from './codexModelCatalog'

describe.skipIf(process.platform === 'win32')('listAiSearchCodexModels', () => {
    let dir: string | undefined

    async function fakeCodex(body: string): Promise<void> {
        dir = await mkdtemp(join(tmpdir(), 'hapi-codex-catalog-'))
        const file = join(dir, 'codex')
        await writeFile(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 })
        vi.stubEnv('HAPI_CODEX_APP_SERVER_BIN', file)
    }

    afterEach(async () => {
        vi.unstubAllEnvs()
        if (dir) await rm(dir, { recursive: true, force: true })
    })

    it('lists the visible bundled models', async () => {
        await fakeCodex(`case "$*" in
--version) echo 'codex-cli 1.0.0';;
'debug models --bundled') echo '{"models":[{"slug":"gpt-a","display_name":"GPT A","visibility":"list"},{"slug":"gpt-b","visibility":"list"},{"slug":"internal","visibility":"hide"}]}';;
*) exit 2;;
esac`)
        expect(await listAiSearchCodexModels()).toEqual([
            { id: 'gpt-a', displayName: 'GPT A', isDefault: false },
            { id: 'gpt-b', displayName: 'gpt-b', isDefault: false }
        ])
    })

    it('fails when this Codex has no bundled listing', async () => {
        await fakeCodex('exit 2')
        await expect(listAiSearchCodexModels()).rejects.toThrow('exit code 2')
    })
})
