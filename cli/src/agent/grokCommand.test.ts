import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { getAgentAvailability } from './agentAvailability'
import { resolveNewGrokAlias } from './grokCommand'

const UNIFIED = 'grok 2.0.15 (f5c6f2a85b5a, public 1.0.106) [unified]'
let directory: string | undefined

async function envWith(versions: Record<string, string>): Promise<NodeJS.ProcessEnv> {
    directory = await mkdtemp(join(tmpdir(), 'hapi-grok-command-'))
    for (const [name, version] of Object.entries(versions)) {
        const path = join(directory, name)
        await writeFile(path, `#!/bin/sh\necho '${version}'\n`)
        await chmod(path, 0o755)
    }
    return { PATH: directory }
}

afterEach(async () => {
    if (directory) await rm(directory, { recursive: true, force: true })
    directory = undefined
})

describe.skipIf(process.platform === 'win32')('new Grok chat command', () => {
    it.each([
        ['unified grok', { grok: UNIFIED, agent: UNIFIED }, undefined],
        ['legacy grok beside a unified agent', { grok: 'grok 0.2.93', agent: UNIFIED }, 'agent'],
        ['only a unified cursor-agent', { 'cursor-agent': UNIFIED }, 'cursor-agent'],
        ['legacy grok and legacy Cursor', { grok: 'grok 0.2.93', agent: '2026.03.20-abc' }, undefined]
    ])('%s', async (_name, versions, expected) => {
        expect(resolveNewGrokAlias(await envWith(versions))).toBe(expected)
    })

    it('offers Grok Build when only a unified alias is installed', async () => {
        expect(getAgentAvailability('grok', await envWith({ agent: UNIFIED })))
            .toEqual({ agent: 'grok', available: true })
    })
})
