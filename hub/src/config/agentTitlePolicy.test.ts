import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isNameOnceTitlePolicyEnabled, setNameOnceTitlePolicyEnabled } from '../store/sessionTitleLock'
import { readAgentTitlePolicy } from './agentTitlePolicy'

const directories: string[] = []

afterEach(async () => {
    setNameOnceTitlePolicyEnabled(false)
    await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

describe('readAgentTitlePolicy', () => {
    it('applies a persisted name_once policy to the store flag (hub restart path)', async () => {
        const dataDir = await mkdtemp(join(tmpdir(), 'hapi-agent-title-policy-'))
        directories.push(dataDir)
        await writeFile(
            join(dataDir, 'settings.json'),
            JSON.stringify({ agentTitlePolicy: 'name_once' }),
            'utf8'
        )
        expect(isNameOnceTitlePolicyEnabled()).toBe(false)
        await expect(readAgentTitlePolicy(dataDir)).resolves.toBe('name_once')
        expect(isNameOnceTitlePolicyEnabled()).toBe(true)
    })
})
