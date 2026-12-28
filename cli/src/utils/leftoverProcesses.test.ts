import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os, { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { isGone, isProcessAlive, isZombie, probeLeftoverProcesses, stopLeftoverProcesses, type LeftoverProcess } from './process'

/** By path, what reading a file returns instead of its content. */
const replacedFiles = vi.hoisted(() => new Map<string, () => string>())
vi.mock('node:fs', async (importOriginal) => {
    const fs = await importOriginal<typeof import('node:fs')>()
    return {
        ...fs,
        readFileSync: (path: string, encoding: BufferEncoding) => replacedFiles.get(path)?.() ?? fs.readFileSync(path, encoding)
    }
})

describe.skipIf(process.platform === 'win32')('stopLeftoverProcesses', () => {
    const started: number[] = []
    const directories: string[] = []
    /** Late enough for a process that started just now (see startedBefore). */
    const seenAlive = (seconds = 3) => ({
        lastSeen: { time: Date.now() + seconds * 1000, uptime: os.uptime() + seconds },
        sessionIds: []
    })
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

    /** In seconds since the boot. */
    const readLinuxStart = (pid: number) => Number(readFileSync(`/proc/${pid}/stat`, 'utf8').split(' ')[21]) / 100

    /** Linux does not use it, but has /proc. */
    function replacePs(script: string): void {
        vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
        replacedFiles.set('/proc/self/mounts', () => { throw new Error('ENOENT') })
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
        replacedFiles.clear()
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
        await expect(stopLeftoverProcesses(pid, { sessionIds: ['reserved', 'own'] }, notes())).resolves.toBe(true)
        expect(left.some(isProcessAlive)).toBe(false)
    })

    it('leaves a group alone that may belong to a later process with the same PID', async () => {
        const { pid, left } = await killedChild('sleep 60 & echo $!', 1)
        const child = { ...seenAlive(-60), sessionIds: ['another'], serverPid: process.pid }
        await expect(stopLeftoverProcesses(pid, child, notes())).resolves.toBe(false)
        expect(left.every(isProcessAlive)).toBe(true)
    })

    it('recognizes the group by its server', async () => {
        const { pid, left } = await killedChild('sleep 60 & echo $!; sleep 60 & echo $!', 2)
        await expect(stopLeftoverProcesses(pid, { sessionIds: [], serverPid: left[1] }, notes())).resolves.toBe(true)
        expect(left.some(isProcessAlive)).toBe(false)
    })

    it.each([
        { milliseconds: 999, isStopped: false },
        { milliseconds: 1000, isStopped: true }
    ])('needs a start that was $milliseconds ms before the child was last seen, because `ps` cuts it off ($isStopped)', async ({ milliseconds, isStopped }) => {
        const { pid, left: [agent] } = await killedChild('sleep 60 & echo $!', 1)
        replacePs(`${listThisProcess}; if kill -0 ${agent}; then echo ' ${agent} 1 ${pid} S Mon Dec 28 12:00:00 2020'; fi`)
        const lastSeen = { time: Date.UTC(2020, 11, 28, 12) + milliseconds, uptime: os.uptime() }
        await expect(stopLeftoverProcesses(pid, { lastSeen, sessionIds: [] }, notes())).resolves.toBe(isStopped)
        expect(isProcessAlive(agent!)).toBe(!isStopped)
    })

    it.each([
        { seconds: 1, isStopped: false },
        { seconds: 2, isStopped: true }
    ])('needs a start that was $seconds s before that by the uptime, too, because uptimes may be rounded up ($isStopped)', async ({ seconds, isStopped }) => {
        const { pid, left: [agent] } = await killedChild('sleep 60 & echo $!', 1)
        replacePs(`${listThisProcess}; if kill -0 ${agent}; then echo ' ${agent} 1 ${pid} S Mon Dec 28 12:00:00 2020'; fi`)
        vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2020, 11, 28, 12, 1))
        vi.spyOn(os, 'uptime').mockReturnValue(1000)
        const lastSeen = { time: Infinity, uptime: 940 + seconds }
        await expect(stopLeftoverProcesses(pid, { lastSeen, sessionIds: [] }, notes())).resolves.toBe(isStopped)
        expect(isProcessAlive(agent!)).toBe(!isStopped)
    })

    it.runIf(process.platform === 'linux').each([
        { seconds: 0.99, isStopped: false },
        { seconds: 1.02, isStopped: true }
    ])('needs a start that was $seconds s before the child was last seen, because uptimes may be rounded up ($isStopped)', async ({ seconds, isStopped }) => {
        const { pid, left: [agent] } = await killedChild('sleep 60 & echo $!', 1)
        const lastSeen = { time: 0, uptime: readLinuxStart(agent!) + seconds }
        await expect(stopLeftoverProcesses(pid, { lastSeen, sessionIds: [] }, notes())).resolves.toBe(isStopped)
        expect(isProcessAlive(agent!)).toBe(!isStopped)
    })

    it.runIf(process.platform === 'linux')('notes down start times that do not change when the clock is set', async () => {
        const { pid, left: [agent] } = await killedChild('sleep 60 & echo $!', 1)
        const startedAt = readLinuxStart(agent!)
        const write = vi.fn()
        await stopLeftoverProcesses(pid, seenAlive(), { read: () => [], write })
        expect(write.mock.calls[0]).toEqual([[[agent, startedAt]]])
    })

    it.runIf(process.platform === 'linux')('is not misled by the name of a process', async () => {
        const { pid, left } = await killedChild(`(printf 'a) Z 1 (b' > /proc/$BASHPID/comm; echo $BASHPID; while :; do sleep 0.1; done) & true`, 1)
        await expect(stopLeftoverProcesses(pid, seenAlive(), notes())).resolves.toBe(true)
        expect(left.some(isProcessAlive)).toBe(false)
    })

    it.runIf(process.platform === 'linux').each([
        { zombie: 'agent', mounts: 'proc /srv/proc proc rw,hidepid=2 0 0\nproc /proc proc rw,relatime 0 0\n', result: true },
        { zombie: 'agent', mounts: 'sysfs /sys sysfs rw 0 0\nproc /proc proc rw,relatime,gid=10,hidepid=2 0 0\n', result: false },
        { zombie: 'agent', mounts: 'proc /proc proc rw,relatime,hidepid=invisible 0 0\n', result: false },
        { zombie: 'agent', mounts: null, result: false },
        { zombie: 'child', mounts: 'proc /proc proc rw,relatime 0 0\n', result: true },
        { zombie: 'child', mounts: 'proc /proc proc rw,relatime,hidepid=2 0 0\n', result: false }
    ])('answers $result if only a zombie is left that nobody collects ($zombie), as others may be hidden (mounts: $mounts)', async ({ zombie: kind, mounts, result }) => {
        const own = kind === 'child' ? 'setsid' : ''
        const { pid: groupId, left: [zombie, parent] } = await killedChild(`(${own} sleep 60 & echo $!; echo $BASHPID; exec setsid sleep 60) & true`, 2)
        const pid = kind === 'child' ? zombie! : groupId
        await vi.waitFor(() => {
            for (const running of [zombie, parent]) expect(readFileSync(`/proc/${running}/comm`, 'utf8')).toBe('sleep\n')
        })
        expect([isZombie, isGone].map((is) => is(zombie!))).toEqual([false, false])
        process.kill(zombie!, 'SIGKILL')
        await vi.waitFor(() => expect([isZombie, isGone].map((is) => is(zombie!))).toEqual([true, true]))
        expect(probeLeftoverProcesses(pid)).toBe('left')

        replacedFiles.set('/proc/self/mounts', () => {
            if (mounts === null) throw new Error('EACCES')
            return mounts
        })
        await expect(stopLeftoverProcesses(pid, seenAlive(), notes())).resolves.toBe(result)
        expect(isProcessAlive(parent!)).toBe(true)
    })

    it.each(process.platform === 'linux' ? ['/proc', 'ps'] : ['ps'])('does not signal a process that got the PID of one that %s has just listed', async (source) => {
        const { pid, left: [agent] } = await killedChild('sleep 60 & echo $!', 1)
        if (source === '/proc') {
            const path = `/proc/${agent}/stat`
            const listed = readFileSync(path, 'utf8')
            const started = listed.split(' ')[21]!
            let reads = 0
            replacedFiles.set(path, () => reads++ % 2 ? listed.replace(` ${started} `, ` ${Number(started) + 1} `) : listed)
        } else {
            const print = (year: number) => `echo ' ${agent} 1 ${pid} S Mon Dec 28 12:00:00 ${year}'`
            replacePs(`${listThisProcess}; if [ "$1" = -p ]; then ${print(2021)}; else ${print(2020)}; fi`)
        }
        vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] })
        const stopped = stopLeftoverProcesses(pid, seenAlive(), notes())
        await vi.advanceTimersByTimeAsync(3 * 2000)
        await expect(stopped).resolves.toBe(false)
        expect(isProcessAlive(agent!)).toBe(true)
    })

    it.each([false, true])('leaves a process alone that has the PID of the child by now, which also proves that nothing is left (others may be hidden: %s)', async (isHiding) => {
        if (isHiding) replacedFiles.set('/proc/self/mounts', () => 'proc /proc proc rw,relatime,hidepid=2 0 0\n')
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
        const { pid, left: [agent, other] } = await killedChild(`
            sleep 60 & echo $!
            ${group === 'other' ? 'set -m' : ''}
            (trap '' TERM; echo $BASHPID; while :; do sleep 0.1; done) & true`, 2)
        const later = 'Thu Jan 1 12:00:00 2099'
        const groupId = group === 'child' ? pid : other
        replacePs(`
            ${listThisProcess}
            if [ "$1" = axo ]; then mkdir "$0.first" 2>/dev/null || mkdir "$0.later"; fi
            if [ ! -d "$0.later" ]; then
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

    it.each([
        { who: 'its own process', where: 'below the agent' },
        { who: 'its own process', where: 'in the group of the agent' },
        { who: 'its own process', where: 'above the agent' },
        { who: 'the runner', where: 'below the agent' },
        { who: 'the runner', where: 'in the group of the agent' },
        { who: 'the runner', where: 'above the agent' }
    ])('leaves $who and what that started alone, but not the agent, if it is $where', async ({ who, where }) => {
        const { pid, left: [agent, session, other] } = await killedChild('sleep 60 & echo $!; sleep 60 & echo $!; sleep 60 & echo $!', 3)
        const runner = who === 'the runner' ? other! : process.pid
        const print = (running: number, parent: number, group: number) => `echo ' ${running} ${parent} ${group} S Mon Dec 28 12:00:00 2020'`
        replacePs([
            print(agent!, where === 'above the agent' ? runner : 1, pid),
            print(runner, where === 'below the agent' ? agent! : 1, where === 'in the group of the agent' ? pid : runner),
            print(session!, runner, session!),
            ...(who === 'the runner' ? [listThisProcess] : [])
        ].join('; '))
        const kill = vi.spyOn(process, 'kill').mockReturnValue(true)
        vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] })
        const stopped = stopLeftoverProcesses(pid, { ...seenAlive(), runnerPid: who === 'the runner' ? runner : undefined }, notes())
        await vi.advanceTimersByTimeAsync(3 * 2000)
        await expect(stopped).resolves.toBe(false)
        expect(kill.mock.calls.filter(([, signal]) => signal)).toEqual([[agent, 'SIGTERM'], [agent, 'SIGKILL'], [agent, 'SIGKILL']])
    })

    /** An agent, and its command in a group of its own. */
    const agentWithCommand = (command: string) => `(set -m; (${command}) & echo $!; echo $BASHPID; wait) & true`

    it('finds a command again that it could not stop the first time, although its agent is gone', async () => {
        const { pid, left: [command, agent] } = await killedChild(agentWithCommand(`trap '' TERM; while :; do sleep 0.1; done`), 2)
        const leftovers = notes()
        replacePs(`[ "$1" = -p ] || mkdir "$0.listed" || exit 1; PATH='${process.env.PATH}' exec ps "$@"`)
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
        const noted: LeftoverProcess = [command!, Date.parse(`${startTime.trim()} UTC`) / 1000]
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

    it('leaves a process alone that has the PID of a noted one by now, even if it is in the same session', async () => {
        const { pid, left: [command, agent] } = await killedChild(agentWithCommand('exec sleep 60'), 2)
        process.kill(agent!, 'SIGKILL')
        await vi.waitFor(() => expect(probeLeftoverProcesses(pid)).toBe('none'))
        await expect(stopLeftoverProcesses(pid, { ...seenAlive(), sessionIds: ['own'] }, notes([[command!, 1]]))).resolves.toBe(true)
        expect(isProcessAlive(command!)).toBe(true)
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

    it.each([
        { others: 'may be left in the group', result: false },
        { others: 'have the PID of the child by now', isPidTaken: true, result: true },
        { others: 'are not left in the group because the PID of the child is used again', isPidListed: true, result: true }
    ])('answers $result if hidden processes $others', async ({ isPidTaken, isPidListed, result }) => {
        const pid = 4_000_001
        replacePs([listThisProcess, ...(isPidListed ? [`echo ' ${pid} 1 ${pid} S Mon Dec 28 12:00:00 2020'`] : [])].join('; '))
        vi.spyOn(process, 'kill').mockImplementation((target) => {
            const isOthers = target === -pid || (target === pid && isPidTaken)
            throw Object.assign(new Error('kill'), { code: isOthers ? 'EPERM' : 'ESRCH' })
        })
        await expect(stopLeftoverProcesses(pid, { sessionIds: [] }, notes())).resolves.toBe(result)
    })
})
