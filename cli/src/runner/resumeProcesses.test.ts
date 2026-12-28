import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { configuration } from '@/configuration'
import { isProcessAlive } from '@/utils/process'
import { getResumeProcessFile, stopLeftoverAgent, type PersistedResumeProcess } from './resumeProcesses'

describe.skipIf(process.platform === 'win32')('stopLeftoverAgent', () => {
    let home: string
    const started: number[] = []

    beforeEach(() => {
        home = mkdtempSync(join(tmpdir(), 'hapi-resume-processes-'))
        vi.spyOn(configuration, 'runnerStateFile', 'get').mockReturnValue(join(home, 'runner.json'))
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
        const child = spawn('bash', ['-c', 'sleep 60 & echo $!; wait'], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
        const agent = Number(String((await once(child.stdout, 'data'))[0]))
        // Signalling 0 would end the test run itself.
        expect(agent).toBeGreaterThan(1)
        started.push(agent, child.pid!)
        if (isKilled) {
            const exited = once(child, 'exit')
            child.kill('SIGKILL')
            await exited
        }
        writeFileSync(getResumeProcessFile(), JSON.stringify([{
            requestedSessionId: 'requested', confirmedSessionId: 'confirmed', pid: child.pid,
            processStartMarker: 'generation', aliveAt: Date.now() + 2000, ...record
        }]))
        return { pid: child.pid!, agent }
    }

    function replacePs(script: string): void {
        writeFileSync(join(home, 'ps'), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
        vi.stubEnv('PATH', `${home}:${process.env.PATH}`)
    }

    it.each(['requested', 'confirmed'])('stops the agent of a killed process, whichever ID its session is known by (%s)', async (sessionId) => {
        const { agent } = await startSession()
        await stopLeftoverAgent(sessionId)
        expect(isProcessAlive(agent)).toBe(false)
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

    it('names the processes that it found', async () => {
        const { agent } = await startSession()
        replacePs(`mkdir "$(dirname "$0")/listed" 2>/dev/null || exit 1; PATH='${process.env.PATH}' exec ps "$@"`)
        await expect(stopLeftoverAgent('confirmed')).rejects.toThrow(`End PID ${agent}, then try again`)
    })

    it('stops a command that the runner had found, although its agent is gone', async () => {
        const { agent, pid } = await startSession()
        process.kill(agent, 'SIGKILL')
        const command = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' }).pid!
        started.push(command)
        const startTime = execFileSync('ps', ['-o', 'lstart=', '-p', String(command)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } })
        writeFileSync(getResumeProcessFile(), JSON.stringify([{
            requestedSessionId: 'confirmed', pid, processStartMarker: 'generation', leftovers: [[command, Date.parse(`${startTime.trim()} UTC`)]]
        }]))
        await stopLeftoverAgent('confirmed')
        expect(isProcessAlive(command)).toBe(false)
    })

    it.each([
        { of: 'another session', sessionId: 'another' },
        { of: 'a process that is known to have ended with all it had started', record: { exited: true as const } },
        { of: 'a process from before the last reboot', record: { aliveAt: 1 } },
        { of: 'a session that is still running', isKilled: false }
    ])('leaves the processes of $of alone', async ({ sessionId = 'confirmed', record, isKilled }) => {
        const { agent } = await startSession(record, isKilled)
        await stopLeftoverAgent(sessionId)
        expect(isProcessAlive(agent)).toBe(true)
    })

    it('has nothing to do without records', async () => {
        await expect(stopLeftoverAgent('confirmed')).resolves.toBeUndefined()
    })
})
