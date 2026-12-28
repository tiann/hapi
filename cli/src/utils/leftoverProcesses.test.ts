import { spawn } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { hasLeftoverProcesses, isProcessAlive, stopLeftoverProcesses } from './process'

describe.skipIf(process.platform === 'win32')('stopLeftoverProcesses', () => {
    const started: number[] = []

    /** A detached child that was killed alone, and the PIDs that its script printed. */
    async function killedChild(script: string, printed: number): Promise<{ pid: number; left: number[] }> {
        const child = spawn('bash', ['-c', `${script}; wait`], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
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

    afterEach(() => {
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

        await expect(stopLeftoverProcesses(pid, Date.now())).resolves.toBe(true)
        expect(left.some(isProcessAlive)).toBe(false)
        expect(hasLeftoverProcesses(pid)).toBe(false)
    })

    it('leaves a group alone that may belong to a later process with the same PID', async () => {
        const { pid, left } = await killedChild('sleep 60 & echo $!', 1)
        await expect(stopLeftoverProcesses(pid, Date.now() - 60_000)).resolves.toBe(false)
        expect(left.every(isProcessAlive)).toBe(true)
    })

    it('leaves a child alone that is alive after all', async () => {
        const child = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' })
        started.push(child.pid!)
        await expect(stopLeftoverProcesses(child.pid!, Date.now() + 1000)).resolves.toBe(false)
        expect(isProcessAlive(child.pid!)).toBe(true)
    })

    it('has nothing to do when nothing is left', async () => {
        const { pid, left } = await killedChild('sleep 60 & echo $!', 1)
        process.kill(left[0]!, 'SIGKILL')
        await vi.waitFor(() => expect(hasLeftoverProcesses(pid)).toBe(false))
        await expect(stopLeftoverProcesses(pid, Date.now())).resolves.toBe(true)
    })
})
