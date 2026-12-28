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

        await expect(stopLeftoverProcesses(pid, seenAlive())).resolves.toBe('none')
        expect(left.some(isProcessAlive)).toBe(false)
        expect(hasLeftoverProcesses(pid)).toBe(false)
    })

    it.runIf(process.platform === 'linux')('recognizes the group by its session if the child was never seen alive', async () => {
        const { pid, left } = await killedChild('sleep 60 & echo $!', 1)
        await expect(stopLeftoverProcesses(pid, { aliveAt: 0, sessionIds: ['reserved', 'own'] })).resolves.toBe('none')
        expect(left.some(isProcessAlive)).toBe(false)
    })

    it('leaves a group alone that may belong to a later process with the same PID', async () => {
        const { pid, left } = await killedChild('sleep 60 & echo $!', 1)
        await expect(stopLeftoverProcesses(pid, { aliveAt: Date.now() - 60_000, sessionIds: ['another'] })).resolves.toBe('unknown')
        expect(left.every(isProcessAlive)).toBe(true)
    })

    it('leaves a child alone that is alive after all', async () => {
        const child = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' })
        started.push(child.pid!)
        await expect(stopLeftoverProcesses(child.pid!, seenAlive())).resolves.toBe('unknown')
        expect(isProcessAlive(child.pid!)).toBe(true)
    })

    it('has nothing to do when nothing is left', async () => {
        const { pid, left } = await killedChild('sleep 60 & echo $!', 1)
        process.kill(left[0]!, 'SIGKILL')
        await vi.waitFor(() => expect(hasLeftoverProcesses(pid)).toBe(false))
        await expect(stopLeftoverProcesses(pid, seenAlive())).resolves.toBe('none')
    })

    it('stops nothing if it cannot tell what is left', async () => {
        const { pid, left } = await killedChild('sleep 60 & echo $!', 1)
        replacePs('exit 1')
        await expect(stopLeftoverProcesses(pid, seenAlive())).resolves.toBe('unknown')
        expect(left.every(isProcessAlive)).toBe(true)
    })

    it.each([
        { state: 'S', result: 'running' },
        { state: 'Z', result: 'none' }
    ])('answers $result if a process stays in state $state', async ({ state, result }) => {
        const { pid, left } = await killedChild('sleep 60 & echo $!', 1)
        replacePs(`echo ' ${left[0]} 1 ${pid} ${state} Mon Dec 28 12:00:00 2020'`)
        await expect(stopLeftoverProcesses(pid, seenAlive())).resolves.toBe(result)
    })
})
