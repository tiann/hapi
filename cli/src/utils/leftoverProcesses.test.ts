import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { hasLeftoverProcesses, isProcessAlive, stopLeftoverProcesses } from './process'

describe.skipIf(process.platform === 'win32')('stopLeftoverProcesses', () => {
    const started: number[] = []
    const directories: string[] = []
    /** `ps` rounds start times to seconds. */
    const seenAlive = () => ({ aliveAt: Date.now() + 2000, sessionIds: [] })

    /** A detached child that was killed alone, and the PIDs that its script printed. */
    async function killedChild(script: string, printed: number): Promise<{ pid: number; left: number[] }> {
        const child = spawn('bash', ['-c', `${script}; wait`], {
            detached: true,
            stdio: ['ignore', 'pipe', 'ignore'],
            env: { ...process.env, HAPI_SESSION_ID: 'own' }
        })
        let output = ''
        for await (const chunk of child.stdout) {
            output += chunk
            if (output.split('\n').length > printed) break
        }
        const left = output.trim().split('\n').map(Number)
        // Signalling 0 would end the test run itself.
        expect(left.every((pid) => pid > 1)).toBe(true)
        started.push(...left)
        const exited = new Promise((resolve) => child.once('exit', resolve))
        process.kill(child.pid!, 'SIGKILL')
        await exited
        return { pid: child.pid!, left }
    }

    function replacePs(script: string): void {
        const directory = mkdtempSync(join(tmpdir(), 'hapi-fake-ps-'))
        directories.push(directory)
        writeFileSync(join(directory, 'ps'), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
        vi.stubEnv('PATH', `${directory}:${process.env.PATH}`)
    }

    afterEach(() => {
        vi.unstubAllEnvs()
        for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
        for (const pid of started.splice(0)) {
            try {
                process.kill(pid, 'SIGKILL')
            } catch {
                // Already gone.
            }
        }
    })

    it('stops the whole group, also what ignores SIGTERM, and commands that run in a group of their own', async () => {
        const agent = `set -m; sleep 60 & echo $!; trap '' TERM; echo $BASHPID; while :; do sleep 0.1; done`
        const { pid, left } = await killedChild(`(${agent}) & sleep 60 & echo $!`, 3)
        expect(left.every(isProcessAlive)).toBe(true)

        await expect(stopLeftoverProcesses(pid, seenAlive())).resolves.toBe(true)
        expect(left.some(isProcessAlive)).toBe(false)
        expect(hasLeftoverProcesses(pid)).toBe(false)
    })

    it.runIf(process.platform === 'linux')('recognizes the group by its session if the child was never seen alive', async () => {
        const { pid, left } = await killedChild('sleep 60 & echo $!', 1)
        await expect(stopLeftoverProcesses(pid, { aliveAt: 0, sessionIds: ['reserved', 'own'] })).resolves.toBe(true)
        expect(left.some(isProcessAlive)).toBe(false)
    })

    it('leaves a group alone that may belong to a later process with the same PID', async () => {
        const { pid, left } = await killedChild('sleep 60 & echo $!', 1)
        await expect(stopLeftoverProcesses(pid, { aliveAt: Date.now() - 60_000, sessionIds: ['another'] })).resolves.toBe(false)
        expect(left.every(isProcessAlive)).toBe(true)
    })

    it('leaves a process alone that has the PID of the child by now, which also proves that nothing is left', async () => {
        const child = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' })
        started.push(child.pid!)
        await expect(stopLeftoverProcesses(child.pid!, seenAlive())).resolves.toBe(true)
        expect(isProcessAlive(child.pid!)).toBe(true)
    })

    it.each([
        { others: 'a group without a leader', group: 'child', leader: false, result: false },
        { others: 'a group with a new leader', group: 'child', leader: true, result: true },
        { others: 'a process in another group', group: 'other', leader: false, result: true }
    ])('does not signal $others that has the same IDs after the first round', async ({ group, leader, result }) => {
        const { pid, left: [agent, other] } = await killedChild(`sleep 60 & echo $!; (trap '' TERM; echo $BASHPID; while :; do sleep 0.1; done) & true`, 2)
        const later = 'Thu Jan 1 12:00:00 2099'
        const groupId = group === 'child' ? pid : other
        replacePs(`
            if mkdir "$(dirname "$0")/listed" 2>/dev/null; then
                echo ' ${agent} 1 ${pid} S Mon Dec 28 12:00:00 2020'
                echo ' ${other} ${agent} ${other} S Mon Dec 28 12:00:00 2020'
            else
                echo ' ${other} 1 ${groupId} S ${later}'
                ${leader ? `echo ' ${pid} 1 ${pid} S ${later}'` : ''}
            fi`)
        await expect(stopLeftoverProcesses(pid, seenAlive())).resolves.toBe(result)
        expect(isProcessAlive(agent!)).toBe(false)
        expect(isProcessAlive(other!)).toBe(true)
    })

    it('has nothing to do when nothing is left', async () => {
        const { pid, left } = await killedChild('sleep 60 & echo $!', 1)
        process.kill(left[0]!, 'SIGKILL')
        await vi.waitFor(() => expect(hasLeftoverProcesses(pid)).toBe(false))
        await expect(stopLeftoverProcesses(pid, seenAlive())).resolves.toBe(true)
    })

    it('stops nothing if it cannot tell what is left', async () => {
        const { pid, left } = await killedChild('sleep 60 & echo $!', 1)
        replacePs('exit 1')
        await expect(stopLeftoverProcesses(pid, seenAlive())).resolves.toBe(false)
        expect(left.every(isProcessAlive)).toBe(true)
    })

    it.each([
        { state: 'S', result: false },
        { state: 'Z', result: true }
    ])('answers $result if a process stays in state $state', async ({ state, result }) => {
        const { pid, left } = await killedChild('sleep 60 & echo $!', 1)
        replacePs(`echo ' ${left[0]} 1 ${pid} ${state} Mon Dec 28 12:00:00 2020'`)
        await expect(stopLeftoverProcesses(pid, seenAlive())).resolves.toBe(result)
    })
})
