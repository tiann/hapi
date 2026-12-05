import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resolveGrokRuntime } from './grokCliRuntime'
import { getAgentAvailabilityResponse, getLaunchableAgentAvailability } from './agentAvailability'

const unifiedVersion = 'grok 2.0.9 [unified]'
const legacyVersion = 'grok 1.0.100'

describe('resolveGrokRuntime', () => {
    let bin: string
    let env: NodeJS.ProcessEnv

    beforeEach(async () => {
        bin = await mkdtemp(join(tmpdir(), 'hapi-grok-cli-'))
        env = { ...process.env, PATH: bin, PATHEXT: '.CMD' }
    })

    afterEach(async () => {
        await rm(bin, { recursive: true, force: true })
    })

    async function install(command: string, version: string): Promise<void> {
        const windows = process.platform === 'win32'
        const script = windows ? `@echo ${version}\r\n` : `#!/bin/sh\nprintf '%s\\n' '${version}'\n`
        await writeFile(join(bin, windows ? `${command}.CMD` : command), script, { mode: 0o755 })
    }

    it('prefers a dedicated unified Grok executable over the aliases', async () => {
        await install('grok', unifiedVersion)
        await install('agent', unifiedVersion)

        await expect(resolveGrokRuntime({ env })).resolves.toEqual({ command: 'grok', kind: 'unified' })
    })

    it('prefers unified for new sessions and legacy for unmarked resumes in a mixed installation', async () => {
        await install('grok', legacyVersion)
        await install('agent', unifiedVersion)

        await expect(resolveGrokRuntime({ env })).resolves.toEqual({ command: 'agent', kind: 'unified' })
        await expect(resolveGrokRuntime({ env, resume: true })).resolves.toEqual({ command: 'grok', kind: 'legacy' })
        await expect(resolveGrokRuntime({ env, resume: true, requireUnified: true }))
            .resolves.toEqual({ command: 'agent', kind: 'unified' })
    })

    it('accepts the cursor-agent alias when that is the only unified installation', async () => {
        await install('agent', '2026.11.22-e9042b2')
        await install('cursor-agent', unifiedVersion)

        await expect(resolveGrokRuntime({ env, resume: true }))
            .resolves.toEqual({ command: 'cursor-agent', kind: 'unified' })
    })

    it('does not route unified sessions through legacy Grok after a rollback', async () => {
        await install('grok', legacyVersion)

        await expect(resolveGrokRuntime({ env, resume: true, requireUnified: true })).resolves.toBeNull()
    })

    it('advertises the existing Grok Build entry when its unified agent alias can launch', async () => {
        await install('agent', unifiedVersion)

        await expect(getLaunchableAgentAvailability('grok', env, 'terminal'))
            .resolves.toEqual({ agent: 'grok', available: true })
        await expect(getAgentAvailabilityResponse(env)).resolves.toMatchObject({
            agents: expect.arrayContaining([{ agent: 'grok', available: true }]),
        })
    })

    it('does not advertise Grok Build from the old Cursor CLI', async () => {
        await install('agent', '2026.11.22-e9042b2')

        await expect(getLaunchableAgentAvailability('grok', env))
            .resolves.toEqual({ agent: 'grok', available: false, reason: 'not_found' })
    })
})
