import * as childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import crossSpawn from 'cross-spawn'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getAgentAvailability, isNewSessionChoice } from './agentAvailability'
import * as launchCommand from './agentLaunchCommand'
import { identifyGrokAliases, resolveNewGrokCommand } from './grokCommand'

vi.mock('node:child_process', { spy: true })
vi.mock('cross-spawn', { spy: true })

const UNIFIED = 'grok 2.0.15 (f5c6f2a85b5a, public 1.0.106) [unified]'
const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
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
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    Object.defineProperty(process, 'platform', originalPlatform)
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
        expect((await resolveNewGrokCommand(await envWith(versions)))?.alias).toBe(expected)
    })

    it.each([
        ['unified', UNIFIED, false],
        ['legacy Cursor', '2026.03.20-abc', true]
    ])('lists Cursor for new sessions only when agent is not unified (%s)', async (_name, version, listed) => {
        // An installed `grok` must not stop `agent` from being identified.
        const env = await envWith({ grok: UNIFIED, agent: version })
        await identifyGrokAliases(env)
        expect(isNewSessionChoice('cursor', env)).toBe(listed)
        // Existing Cursor chats still pass the runner's launch check.
        expect(getAgentAvailability('cursor', env)).toEqual({ agent: 'cursor', available: true })
    })

    it('finds the installed alias independently of relative PATH entries', async () => {
        const { PATH } = await envWith({ agent: UNIFIED })
        await identifyGrokAliases({ PATH })
        const resolve = vi.spyOn(launchCommand, 'resolveExecutable')
        expect(getAgentAvailability('grok', { PATH: `./bin:${PATH}` })).toEqual({ agent: 'grok', available: true })
        expect(resolve).toHaveBeenLastCalledWith('agent', { pathValue: PATH, pathExt: undefined })
    })

    it('answers availability without running an alias, and follows an in-place replacement', async () => {
        const env = await envWith({ 'cursor-agent': UNIFIED })
        const spawn = vi.mocked(childProcess.spawn)
        spawn.mockClear()

        expect(getAgentAvailability('grok', env).available).toBe(false)
        expect(spawn).not.toHaveBeenCalled()

        await Promise.all([identifyGrokAliases(env), identifyGrokAliases(env)])
        await identifyGrokAliases(env)
        expect(getAgentAvailability('grok', env).available).toBe(true)
        expect(spawn).toHaveBeenCalledOnce()

        await writeFile(join(directory!, 'cursor-agent'), "#!/bin/sh\necho '2026.03.20-legacy-cursor'\n")
        expect(getAgentAvailability('grok', env).available).toBe(false)
        await identifyGrokAliases(env)
        expect(getAgentAvailability('grok', env).available).toBe(false)
    })
})

it.each(['exe', 'cmd'])('probes and returns the resolved Windows agent.%s', async (extension) => {
    const executable = `C:\\Program Files\\Grok Build\\agent.${extension}`
    const resolve = vi.spyOn(launchCommand, 'resolveExecutable').mockImplementation((name) => name === 'agent' ? executable : null)
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    vi.spyOn(process, 'cwd').mockReturnValue('D:\\workspace')
    vi.stubEnv('comspec', 'C:\\Windows\\System32\\cmd.exe')
    const probe = extension === 'exe' ? vi.mocked(childProcess.spawn) : vi.mocked(crossSpawn)
    probe.mockClear().mockImplementationOnce(() => {
        const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), kill: vi.fn() })
        queueMicrotask(() => {
            child.stdout.emit('data', UNIFIED)
            child.emit('close', 0)
        })
        return child as unknown as childProcess.ChildProcess
    })

    const pathValue = 'C:\\Program Files\\Grok Build;\\\\host\\share\\bin'
    expect(await resolveNewGrokCommand({ PATH: `\\Tools\\bin;${pathValue}` })).toEqual({ alias: 'agent', executable })
    expect(resolve).toHaveBeenLastCalledWith('agent', { pathValue, pathExt: expect.any(String) })
    expect(probe).toHaveBeenCalledExactlyOnceWith(executable, ['--version'], expect.not.objectContaining({ shell: true }))
})
