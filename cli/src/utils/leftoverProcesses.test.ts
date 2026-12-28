import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { isProcessAlive, probeLeftoverProcesses, stopLeftoverProcesses, type LeftoverProcess } from './process'

describe.skipIf(process.platform === 'win32')('stopLeftoverProcesses', () => {
    const started: number[] = []
    const directories: string[] = []
    /** Late enough for a process that started just now (see START_TIME_PRECISION_MS). */
    const seenAlive = () => ({ aliveAt: Date.now() + 2000, sessionIds: [] })
    const notes = (found: LeftoverProcess[] = []) => ({
        read: () => found,
        write: (next: LeftoverProcess[]) => { found = next }
    })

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

    const listThisProcess = `echo ' ${process.pid} 1 1 S Mon Dec 28 12:00:00 2020'`

    afterEach(() => {
        vi.useRealTimers()
        vi.restoreAllMocks()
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

        await expect(stopLeftoverProcesses(pid, seenAlive(), notes())).resolves.toBe(true)
        expect(left.some(isProcessAlive)).toBe(false)
        expect(probeLeftoverProcesses(pid)).toBe('none')
    })

    it.runIf(process.platform === 'linux')('recognizes the group by its session if the child was never seen alive', async () => {
        const { pid, left } = await killedChild('sleep 60 & echo $!', 1)
        await expect(stopLeftoverProcesses(pid, { aliveAt: 0, sessionIds: ['reserved', 'own'] }, notes())).resolves.toBe(true)
        expect(left.some(isProcessAlive)).toBe(false)
    })

    it('leaves a group alone that may belong to a later process with the same PID', async () => {
        const { pid, left } = await killedChild('sleep 60 & echo $!', 1)
        await expect(stopLeftoverProcesses(pid, { aliveAt: Date.now() - 60_000, sessionIds: ['another'] }, notes())).resolves.toBe(false)
        expect(left.every(isProcessAlive)).toBe(true)
    })

    it.each([
        { milliseconds: 1999, isStopped: false },
        { milliseconds: 2000, isStopped: true }
    ])('needs a start that was $milliseconds ms before the child was last known to be alive, because start times are cut off ($isStopped)', async ({ milliseconds, isStopped }) => {
        const { pid, left: [agent] } = await killedChild('sleep 60 & echo $!', 1)
        replacePs(`${listThisProcess}; if kill -0 ${agent}; then echo ' ${agent} 1 ${pid} S Mon Dec 28 12:00:00 2020'; fi`)
        const aliveAt = Date.UTC(2020, 11, 28, 12) + milliseconds
        await expect(stopLeftoverProcesses(pid, { aliveAt, sessionIds: [] }, notes())).resolves.toBe(isStopped)
        expect(isProcessAlive(agent!)).toBe(!isStopped)
    })

    it('leaves a process alone that has the PID of the child by now, which also proves that nothing is left', async () => {
        const child = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' })
        started.push(child.pid!)
        await expect(stopLeftoverProcesses(child.pid!, seenAlive(), notes())).resolves.toBe(true)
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
            ${listThisProcess}
            if mkdir "$(dirname "$0")/listed" 2>/dev/null; then
                echo ' ${agent} 1 ${pid} S Mon Dec 28 12:00:00 2020'
                echo ' ${other} ${agent} ${other} S Mon Dec 28 12:00:00 2020'
            else
                echo ' ${other} 1 ${groupId} S ${later}'
                ${leader ? `echo ' ${pid} 1 ${pid} S ${later}'` : ''}
            fi`)
        await expect(stopLeftoverProcesses(pid, seenAlive(), notes())).resolves.toBe(result)
        expect(isProcessAlive(agent!)).toBe(false)
        expect(isProcessAlive(other!)).toBe(true)
    })

    /** An agent, and its command in a group of its own. */
    const agentWithCommand = (command: string) => `(set -m; (${command}) & echo $!; echo $BASHPID; wait) & true`

    it('finds a command again that it could not stop the first time, although its agent is gone', async () => {
        const { pid, left: [command, agent] } = await killedChild(agentWithCommand(`trap '' TERM; while :; do sleep 0.1; done`), 2)
        const leftovers = notes()
        replacePs(`mkdir "$(dirname "$0")/listed" 2>/dev/null || exit 1; PATH='${process.env.PATH}' exec ps "$@"`)
        await expect(stopLeftoverProcesses(pid, seenAlive(), leftovers)).resolves.toBe(false)
        expect([agent, command].map((left) => isProcessAlive(left!))).toEqual([false, true])
        expect(probeLeftoverProcesses(pid)).toBe('none')

        vi.unstubAllEnvs()
        await expect(stopLeftoverProcesses(pid, seenAlive(), leftovers)).resolves.toBe(true)
        expect(isProcessAlive(command!)).toBe(false)
        expect(leftovers.read()).toEqual([])
    }, 15_000)

    it('stops a command that outlives its agent, even if somebody else deletes the notes', async () => {
        const { pid, left } = await killedChild(agentWithCommand(`trap '' TERM; while :; do sleep 0.1; done`), 2)
        await expect(stopLeftoverProcesses(pid, seenAlive(), { read: () => [], write: () => {} })).resolves.toBe(true)
        expect(left.some(isProcessAlive)).toBe(false)
    })

    it('does not overlook a command if somebody else stops its agent just before the processes are listed', async () => {
        const { pid, left: [command, agent] } = await killedChild(agentWithCommand('exec sleep 60'), 2)
        const startTime = execFileSync('ps', ['-o', 'lstart=', '-p', String(command)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } })
        const noted: LeftoverProcess = [command!, Date.parse(`${startTime.trim()} UTC`)]
        replacePs(`kill -9 ${agent}; while kill -0 ${agent}; do sleep 0.01; done 2>/dev/null; PATH='${process.env.PATH}' exec ps "$@"`)
        await expect(stopLeftoverProcesses(pid, seenAlive(), {
            read: () => isProcessAlive(agent!) ? [] : [noted],
            write: () => {}
        })).resolves.toBe(true)
        expect(isProcessAlive(command!)).toBe(false)
    })

    it('stops nothing that it could not note down', async () => {
        const { pid, left } = await killedChild('sleep 60 & echo $!', 1)
        const write = () => { throw new Error('no space left on device') }
        await expect(stopLeftoverProcesses(pid, seenAlive(), { ...notes(), write })).rejects.toThrow('no space left')
        expect(left.every(isProcessAlive)).toBe(true)
    })

    it.runIf(process.platform === 'linux').each([
        { session: 'own', isStopped: true },
        { session: 'another', isStopped: false }
    ])('stops a known PID whose start time has changed only if it is in its session ($session: $isStopped)', async ({ session, isStopped }) => {
        const { pid, left: [command, agent] } = await killedChild(agentWithCommand('exec sleep 60'), 2)
        process.kill(agent!, 'SIGKILL')
        await vi.waitFor(() => expect(probeLeftoverProcesses(pid)).toBe('none'))
        await expect(stopLeftoverProcesses(pid, { aliveAt: 0, sessionIds: [session] }, notes([[command!, 1000]]))).resolves.toBe(true)
        expect(isProcessAlive(command!)).toBe(!isStopped)
    })

    it('does not wait for a command that another user runs', async () => {
        const { pid, left: [command, agent] } = await killedChild(agentWithCommand('exec sleep 60'), 2)
        const kill = process.kill.bind(process)
        vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
            if (target === command) throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' })
            return kill(target, signal)
        })
        await expect(stopLeftoverProcesses(pid, seenAlive(), notes())).resolves.toBe(true)
        vi.restoreAllMocks()
        expect([agent, command].map((left) => isProcessAlive(left!))).toEqual([false, true])
    })

    it('has nothing to do when nothing is left', async () => {
        const { pid, left } = await killedChild('sleep 60 & echo $!', 1)
        process.kill(left[0]!, 'SIGKILL')
        await vi.waitFor(() => expect(probeLeftoverProcesses(pid)).toBe('none'))
        await expect(stopLeftoverProcesses(pid, seenAlive(), notes())).resolves.toBe(true)
    })

    it.each([
        { listing: 'no', ps: `${listThisProcess}; exit 1` },
        { listing: 'an incomplete', ps: `echo ' 123 1 123 S Mon Dec 28 12:00:00 2020'` }
    ])('stops nothing if it gets $listing listing', async ({ ps }) => {
        const { pid, left } = await killedChild('sleep 60 & echo $!', 1)
        replacePs(ps)
        await expect(stopLeftoverProcesses(pid, seenAlive(), notes())).resolves.toBe(false)
        expect(left.every(isProcessAlive)).toBe(true)
    })

    it.each([
        { kind: 'a process that survives every signal', state: 'S', result: false },
        { kind: `another user's process`, state: 'S', isDenied: true, result: false },
        { kind: 'a zombie', state: 'Z', result: true }
    ])('answers $result if $kind stays in the group', async ({ state, isDenied, result }) => {
        const { pid, left } = await killedChild('sleep 60 & echo $!', 1)
        replacePs(`${listThisProcess}; echo ' ${left[0]} 1 ${pid} ${state} Mon Dec 28 12:00:00 2020'`)
        const kill = process.kill.bind(process)
        vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
            if (target !== left[0]) return kill(target, signal)
            if (isDenied) throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' })
            return true
        })
        vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] })
        const stopped = stopLeftoverProcesses(pid, seenAlive(), notes())
        await vi.advanceTimersByTimeAsync(3 * 2000)
        await expect(stopped).resolves.toBe(result)
    })
})
