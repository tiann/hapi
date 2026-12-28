import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import os, { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runtimeDirectory, type CodexRuntimeRecord } from '@/codex/shared/registry'
import { configuration } from '@/configuration'
import { getProcessStartMarker, isProcessAlive } from '@/utils/process'
import { forgetLeftovers, getResumeProcessFile, readResumeProcesses, stopLeftoverAgent, stopLeftoversOf, type PersistedResumeProcess } from './resumeProcesses'

describe.skipIf(process.platform === 'win32')('stopLeftoverAgent', () => {
    let home: string
    const started: number[] = []
    const { now } = Date
    const { uptime } = os
    /** Long enough after a process that started just now (see startedBefore). */
    const later = (seconds = 5) => ({ time: now() + seconds * 1000, uptime: uptime() + seconds })

    beforeEach(() => {
        home = mkdtempSync(join(tmpdir(), 'hapi-resume-processes-'))
        vi.spyOn(configuration, 'happyHomeDir', 'get').mockReturnValue(home)
        vi.spyOn(configuration, 'runnerStateFile', 'get').mockReturnValue(join(home, 'runner.json'))
        vi.spyOn(Date, 'now').mockImplementation(() => later(10).time)
        vi.spyOn(os, 'uptime').mockImplementation(() => later(10).uptime)
    })

    afterEach(() => {
        vi.restoreAllMocks()
        vi.unstubAllEnvs()
        rmSync(home, { recursive: true, force: true })
        for (const pid of started.splice(0)) {
            try {
                process.kill(pid, 'SIGKILL')
            } catch {
                // Already gone.
            }
        }
    })

    async function startSession(record: Partial<PersistedResumeProcess> = {}, isKilled = true) {
        // The agent runs a command that ignores SIGTERM, in a group of its own.
        const command = `trap '' TERM; echo $BASHPID; while :; do sleep 0.1; done`
        const child = spawn('bash', ['-c', `(set -m; echo $BASHPID; (${command}) & wait) & wait`], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
        let output = ''
        while (output.split('\n').length < 3) output += (await once(child.stdout, 'data'))[0]
        const [agent, commandPid] = output.split('\n').map(Number) as [number, number]
        // Signalling 0 would end the test run itself.
        expect(Math.min(agent, commandPid)).toBeGreaterThan(1)
        started.push(agent, commandPid, child.pid!)
        if (isKilled) {
            const exited = once(child, 'exit')
            child.kill('SIGKILL')
            await exited
        }
        writeFileSync(getResumeProcessFile(), JSON.stringify([{
            requestedSessionId: 'requested', confirmedSessionId: 'confirmed', pid: child.pid,
            processStartMarker: 'generation', lastSeen: later(), ...record
        }]))
        return { pid: child.pid!, agent, command: commandPid }
    }

    /** Linux does not use it. */
    function replacePs(script: string): void {
        vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
        writeFileSync(join(home, 'ps'), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
        vi.stubEnv('PATH', `${home}:${process.env.PATH}`)
    }

    /** A listing that works only once. */
    const listOnce = () => replacePs(`mkdir "$(dirname "$0")/listed" 2>/dev/null || exit 1; PATH='${process.env.PATH}' exec ps "$@"`)

    it.each(['requested', 'confirmed'])('stops the agent of a killed process, whichever ID its session is known by (%s)', async (sessionId) => {
        const { agent, command } = await startSession()
        await stopLeftoverAgent(sessionId)
        expect([agent, command].some(isProcessAlive)).toBe(false)
    })

    it('refuses until it can tell that the agent is gone', async () => {
        const { pid, agent } = await startSession()
        replacePs('exit 1')
        await expect(stopLeftoverAgent('confirmed')).rejects.toThrow(`End process group ${pid}, then try again`)
        expect(isProcessAlive(agent)).toBe(true)

        vi.unstubAllEnvs()
        await stopLeftoverAgent('confirmed')
        expect(isProcessAlive(agent)).toBe(false)
    })

    it.each([
        { who: 'the runner', stop: () => stopLeftoversOf(readResumeProcesses()[0]!) },
        { who: 'an earlier attempt', stop: () => stopLeftoverAgent('confirmed').then(() => true, () => false) }
    ])('stops a command that $who had found, although its agent is gone by now', async ({ stop }) => {
        const { agent, command } = await startSession()
        listOnce()
        await expect(stop()).resolves.toBe(false)
        expect([agent, command].map(isProcessAlive)).toEqual([false, true])

        vi.unstubAllEnvs()
        await stopLeftoverAgent('confirmed')
        expect(isProcessAlive(command)).toBe(false)
        expect(readdirSync(home).filter((name) => name.includes('leftovers'))).toEqual([])
    }, 15_000)

    it('names the processes that it found', async () => {
        const { agent, command } = await startSession()
        listOnce()
        for (const found of [agent, command]) {
            await expect(stopLeftoverAgent('confirmed')).rejects.toThrow(new RegExp(`End PID (\\d+, )*${found}, `))
        }
    })

    it.each(['linux', 'darwin'] as const)('is not misled on %s by a clock that was ahead when the process was last seen, so that a later group looks older', async (platform) => {
        vi.spyOn(process, 'platform', 'get').mockReturnValue(platform)
        const { pid, agent } = await startSession({ lastSeen: { time: later(3600).time, uptime: later(-5).uptime } })
        await expect(stopLeftoverAgent('confirmed')).rejects.toThrow(`End process group ${pid}, then try again`)
        expect(isProcessAlive(agent)).toBe(true)
    })

    it.each([
        { platform: 'linux', isStopped: true },
        { platform: 'darwin', isStopped: false }
    ] as const)('does not mistake a clock that was set forward for a reboot on $platform', async ({ platform, isStopped }) => {
        vi.spyOn(process, 'platform', 'get').mockReturnValue(platform)
        const { agent } = await startSession({ lastSeen: { time: 1234, uptime: later().uptime } })
        const refused = await stopLeftoverAgent('confirmed').then(() => false, () => true)
        expect([refused, isProcessAlive(agent)]).toEqual([!isStopped, !isStopped])
    })

    it.each([
        { server: 'that its runtime has recorded', isStopped: true },
        { server: 'whose PID was reused', runtime: { serverMarker: 'another generation' }, isStopped: false },
        { server: 'of an earlier runtime with the same PID', runtime: { marker: 'another generation' }, isStopped: false },
        { server: 'of another runtime that started at the same time', runtime: { pid: 2 }, isStopped: false }
    ])('stops the app-server $server if a Codex process was killed before a runner had checked on it: $isStopped', async ({ runtime, isStopped }) => {
        const { pid, agent } = await startSession({ lastSeen: undefined })
        const record: CodexRuntimeRecord = {
            id: 'runtime', pid, marker: 'generation', serverPid: agent, serverMarker: getProcessStartMarker(agent)!,
            endpoint: '', command: 'codex', args: [], codexHome: home, hub: '', authHash: '', sessions: {}, ...runtime
        }
        mkdirSync(runtimeDirectory())
        writeFileSync(join(runtimeDirectory(), 'runtime.json'), JSON.stringify(record))
        const refused = await stopLeftoverAgent('confirmed').then(() => false, () => true)
        expect([refused, isProcessAlive(agent)]).toEqual([!isStopped, !isStopped])
    })

    it.each([
        { of: 'another session', sessionId: 'another' },
        { of: 'a process that is known to have ended with all it had started', record: { exited: true as const } },
        { of: 'a process from before the last reboot', record: { lastSeen: later(1000) } },
        { of: 'a session that is still running', isKilled: false }
    ])('leaves the processes of $of alone', async ({ sessionId = 'confirmed', record, isKilled }) => {
        const { agent } = await startSession(record, isKilled)
        await stopLeftoverAgent(sessionId)
        expect(isProcessAlive(agent)).toBe(true)
    })

    it('does not take the runner down if the list of what was left cannot be deleted', () => {
        mkdirSync(`${configuration.runnerStateFile}.leftovers.123-generation.json`)
        expect(() => forgetLeftovers({ requestedSessionId: 'own', pid: 123, processStartMarker: 'generation' })).not.toThrow()
    })

    it('has nothing to do without records', async () => {
        await expect(stopLeftoverAgent('confirmed')).resolves.toBeUndefined()
    })
})
