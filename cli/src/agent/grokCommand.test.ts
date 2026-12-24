import * as childProcess from 'node:child_process'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import spawn from 'cross-spawn'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getAgentAvailability, getAgentAvailabilityResponse } from './agentAvailability'
import * as launchCommand from './agentLaunchCommand'
import { resolveNewGrokCommand } from './grokCommand'

vi.mock('node:child_process', { spy: true })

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
        expect(resolveNewGrokCommand(await envWith(versions))?.alias).toBe(expected)
    })

    it.each([
        ['unified', UNIFIED, false],
        ['legacy Cursor', '2026.03.20-abc', true]
    ])('lists Cursor for new sessions only when agent is not unified (%s)', async (_name, version, listed) => {
        const env = await envWith({ agent: version })
        const probe = vi.spyOn(childProcess, 'spawnSync').mockClear()
        const listsCursor = () => getAgentAvailabilityResponse(env).agents.some(entry => entry.agent === 'cursor')
        expect(listsCursor()).toBe(listed)
        const probes = probe.mock.calls.length
        expect(getAgentAvailability('cursor', env)).toEqual({ agent: 'cursor', available: true })
        expect(listsCursor()).toBe(listed)
        // Only alias-only Grok availability probes again; the Cursor answer is kept.
        expect(probe.mock.calls.length).toBeLessThan(probes * 2)
    })

    it('finds the installed alias independently of relative PATH entries', async () => {
        const { PATH } = await envWith({ agent: UNIFIED })
        const resolve = vi.spyOn(launchCommand, 'resolveExecutable')
        expect(getAgentAvailability('grok', { PATH: `./bin:${PATH}` })).toEqual({ agent: 'grok', available: true })
        expect(resolve).toHaveBeenLastCalledWith('agent', { pathValue: PATH, pathExt: undefined })
    })
})

it.each(['exe', 'cmd'])('probes and returns the resolved Windows agent.%s', (extension) => {
    const executable = `C:\\Program Files\\Grok Build\\agent.${extension}`
    const resolve = vi.spyOn(launchCommand, 'resolveExecutable').mockImplementation((name) => name === 'agent' ? executable : null)
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    vi.spyOn(process, 'cwd').mockReturnValue('D:\\workspace')
    vi.stubEnv('comspec', 'C:\\Windows\\System32\\cmd.exe')
    const probe = extension === 'exe' ? vi.spyOn(childProcess, 'spawnSync') : vi.spyOn(spawn, 'sync')
    probe.mockClear().mockReturnValue({
        pid: 1, output: [], stdout: UNIFIED, stderr: '', status: 0, signal: null
    })

    const pathValue = 'C:\\Program Files\\Grok Build;\\\\host\\share\\bin'
    expect(resolveNewGrokCommand({ PATH: `\\Tools\\bin;${pathValue}` })).toEqual({ alias: 'agent', executable })
    expect(resolve).toHaveBeenLastCalledWith('agent', { pathValue, pathExt: expect.any(String) })
    expect(probe).toHaveBeenCalledExactlyOnceWith(executable, ['--version'], expect.not.objectContaining({ shell: true }))
})
