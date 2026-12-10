import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { getAgentAvailability, getAgentAvailabilityResponse, getSpawnAvailability } from './agentAvailability'
import { refreshGrokCommandCache, resolveGrokLaunchCommand, resolveNewGrokAlias } from './grokCommand'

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
        expect(await resolveNewGrokAlias(await envWith(versions))).toBe(expected)
    })

    it.each([
        ['unified', UNIFIED, false],
        ['legacy Cursor', '2026.03.20-abc', true]
    ])('lists Cursor for new sessions only when agent is not unified (%s)', async (_name, version, listed) => {
        const env = await envWith({ agent: version })
        await refreshGrokCommandCache(env)
        const agents = getAgentAvailabilityResponse(env).agents.map(entry => entry.agent)
        expect(agents.includes('cursor')).toBe(listed)
        expect(agents).toContain('grok')
        // Existing Cursor chats still pass the runner's launch preflight.
        expect(getAgentAvailability('cursor', env)).toEqual({ agent: 'cursor', available: true })
    })

    it('offers an alias-only Grok Build from the cache, without running it', async () => {
        const env = await envWith({ agent: UNIFIED })
        expect(getAgentAvailability('grok', env).available).toBe(false)
        await refreshGrokCommandCache(env)
        expect(getAgentAvailability('grok', env)).toEqual({ agent: 'grok', available: true })
    })

    it('forgets the classification when the executable changes', async () => {
        const env = await envWith({ agent: UNIFIED })
        await refreshGrokCommandCache(env)
        await writeFile(join(env.PATH!, 'agent'), "#!/bin/sh\necho '2026.03.20-abc'\n")
        expect(getAgentAvailability('grok', env).available).toBe(false)
        expect(await resolveNewGrokAlias(env)).toBeUndefined()
    })

    it('launches the absolute path and ignores relative PATH entries', async () => {
        const env = await envWith({ agent: UNIFIED })
        expect(resolveGrokLaunchCommand('agent', env)).toBe(join(env.PATH!, 'agent'))
        expect(resolveGrokLaunchCommand('agent', { PATH: relative(process.cwd(), env.PATH!) })).toBe('agent')
    })

    it.each([
        ['a new chat may use the alias', {}, undefined, true],
        ['a legacy row needs grok', { existingSessionId: 'row' }, undefined, false],
        ['a saved alias is checked itself', { existingSessionId: 'row' }, 'agent' as const, true],
        ['a native resume needs grok', { resumeSessionId: 'native' }, undefined, false]
    ])('spawn preflight: %s', async (_name, spawn, saved, available) => {
        const env = await envWith({ agent: UNIFIED })
        expect((await getSpawnAvailability('grok', spawn, async () => saved, env)).available).toBe(available)
    })
})
