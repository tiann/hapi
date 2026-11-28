import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { execFileMock, syncMock } = vi.hoisted(() => ({ execFileMock: vi.fn(), syncMock: vi.fn() }))
const authority = vi.hoisted(() => ({ now: 0 }))
vi.mock('node:child_process', () => ({ execFile: execFileMock }))
vi.mock('cross-spawn', () => ({ default: { sync: syncMock } }))
vi.mock('./time', () => ({ monotonicTimeMs: () => authority.now }))
import { killProcessTreeByPid } from './process'
import {
    readWindowsProcessTable,
    windowsGenerationExitKey,
    windowsGenerationMayBeAlive,
    windowsProbeMayClearFromTombstone,
} from './windowsProcessStop'
import { windowsSystemTool } from './windowsSystemTools'

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
type Row = { ProcessId: number; ParentProcessId: number; CreationDate: string | null }
const row = (pid: number, parent = 0, marker: string | null = `gen-${pid}`): Row => ({
    ProcessId: pid, ParentProcessId: parent, CreationDate: marker
})

describe('Windows asynchronous tree stop', () => {
    let rows: Row[]
    let kills: Array<{ pid: number; force: boolean; tree: boolean }>
    let onKill: (pid: number, force: boolean) => void
    let rejectSoft: boolean
    beforeEach(() => {
        Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' })
        rows = [row(0, 0, null), row(100), row(200, 100)]
        authority.now = 0
        kills = []
        rejectSoft = false
        onKill = pid => { rows = rows.filter(p => p.ProcessId !== pid) }
        syncMock.mockReset().mockReturnValue({ status: 1, error: new Error('No synchronous probes permitted') })
        execFileMock.mockReset().mockImplementation((file, args, _options, callback) => {
            queueMicrotask(() => {
                if (file === windowsSystemTool('powershell')) {
                    callback(null, JSON.stringify({ complete: true, processes: rows }), '')
                } else {
                    const pid = Number(args[args.indexOf('/PID') + 1])
                    kills.push({ pid, force: args.includes('/F'), tree: args.includes('/T') })
                    onKill(pid, args.includes('/F'))
                    callback(rejectSoft && !args.includes('/F') ? new Error('Soft termination refused') : null, '', '')
                }
            })
            return { kill: vi.fn() }
        })
    })
    afterEach(() => {
        Object.defineProperty(process, 'platform', originalPlatform)
        vi.useRealTimers()
        vi.restoreAllMocks()
    })

    it('confirms all descendants without blocking the runner with per-PID shell probes', async () => {
        await expect(killProcessTreeByPid(100, true)).resolves.toBe(true)
        expect(kills.map(k => k.pid)).toEqual([100, 200])
        expect(syncMock).not.toHaveBeenCalled()
    })

    it('retains the upstream stop report while an expired lease prevents signalling', async () => {
        const reports: Array<import('./windowsProcessStop').WindowsStopReport> = []
        authority.now = 100
        expect(await killProcessTreeByPid(100, true, report => reports.push(report), 100)).toBe(false)
        expect(kills).toEqual([])
        expect(reports).toEqual([expect.objectContaining({ confirmed: false, phase: 'initial-snapshot' })])
        expect(syncMock).not.toHaveBeenCalled()
    })

    it.each([1, 2])('does not signal after caller authority expires during async snapshot %s', async scan => {
        let scans = 0
        const implementation = execFileMock.getMockImplementation()!
        execFileMock.mockImplementation((file, ...args) => {
            if (file === windowsSystemTool('powershell') && ++scans === scan) authority.now = 100
            return implementation(file, ...args)
        })
        expect(await killProcessTreeByPid(100, true, undefined, 100)).toBe(false)
        expect(kills).toEqual([])
    })

    it.each([false, true])('rejects a deferred generation snapshot completed after lease expiry (force=%s)', async force => {
        let scans = 0
        let snapshotBudget = 0
        let resumeSnapshot!: () => void
        let snapshotStarted!: () => void
        const pendingSnapshot = new Promise<void>(resolve => { snapshotStarted = resolve })
        const implementation = execFileMock.getMockImplementation()!
        execFileMock.mockImplementation((file, args, options, callback) => {
            if (file === windowsSystemTool('powershell') && ++scans === 2) {
                snapshotBudget = options.timeout
                resumeSnapshot = () => callback(null, JSON.stringify({ complete: true, processes: rows }), '')
                snapshotStarted()
                return { kill: vi.fn() }
            }
            return implementation(file, args, options, callback)
        })
        const operation = killProcessTreeByPid(100, force, undefined, 100)
        await pendingSnapshot
        expect(authority.now).toBe(0)
        expect(execFileMock.mock.calls.filter(([file]) => file === windowsSystemTool('taskkill'))).toEqual([])
        authority.now = 100
        resumeSnapshot()
        expect(await operation).toBe(false)
        expect(snapshotBudget).toBeLessThanOrEqual(100)
        expect(execFileMock.mock.calls.filter(([file]) => file === windowsSystemTool('taskkill'))).toEqual([])
        expect(kills).toEqual([])
        expect(syncMock).not.toHaveBeenCalled()
    })

    it('caps async OS query budgets by remaining caller authority', async () => {
        const budgets: number[] = []
        const implementation = execFileMock.getMockImplementation()!
        execFileMock.mockImplementation((file, args, options, callback) => {
            budgets.push(options.timeout)
            return implementation(file, args, options, callback)
        })
        expect(await killProcessTreeByPid(100, true, undefined, 100)).toBe(true)
        expect(budgets.length).toBeGreaterThan(0)
        expect(budgets.every(budget => budget > 0 && budget <= 100)).toBe(true)
    })

    it('does not escalate a refused soft stop after its caller lease expires', async () => {
        rejectSoft = true
        onKill = (_pid, force) => {
            if (!force) { authority.now = 100; rows.push(row(300, 100)) }
            else rows = [row(0, 0, null)]
        }
        expect(await killProcessTreeByPid(100, false, undefined, 100)).toBe(false)
        expect(kills).toEqual([{ pid: 100, force: false, tree: true }])
    })

    it('does not signal surviving descendants after authority expires following root exit', async () => {
        onKill = pid => {
            rows = rows.filter(p => p.ProcessId !== pid)
            if (pid === 100) authority.now = 100
        }
        expect(await killProcessTreeByPid(100, true, undefined, 100)).toBe(false)
        expect(kills).toEqual([{ pid: 100, force: true, tree: true }])
    })

    it('does not use the CIM fallback root probe after its caller lease expires', async () => {
        execFileMock.mockImplementation((file, args, _options, callback) => {
            queueMicrotask(() => {
                if (file === windowsSystemTool('powershell')) {
                    if (String(args.at(-1)).includes('Get-CimInstance')) callback(new Error('CIM failed'), '', '')
                    else { authority.now = 100; callback(null, JSON.stringify({ complete: true, processes: [row(100)] }), '') }
                } else { kills.push({ pid: 100, force: true, tree: true }); callback(null, '', '') }
            })
            return { kill: vi.fn() }
        })
        expect(await killProcessTreeByPid(100, true, undefined, 100)).toBe(false)
        expect(kills).toEqual([])
    })

    it('does not terminate a PID reused after the original descendant exits', async () => {
        onKill = pid => {
            rows = rows.filter(p => p.ProcessId !== pid)
            if (pid === 100) rows = [row(0, 0, null), row(200, 0, 'new-generation')]
        }
        await expect(killProcessTreeByPid(100, true)).resolves.toBe(true)
        expect(kills.map(k => k.pid)).toEqual([100])
    })

    it.each(['refused', 'grace-expired'])('force-stops new descendants tree-wide when soft termination is %s', async reason => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
        rejectSoft = reason === 'refused'
        onKill = (pid, force) => {
            if (!force) { rows.push(row(300, 100)); return }
            if (pid === 100 && kills.at(-1)?.tree) rows = [row(0, 0, null)]
            else rows = rows.filter(p => p.ProcessId !== pid)
        }
        const operation = killProcessTreeByPid(100, false)
        await vi.advanceTimersByTimeAsync(3_000)
        await expect(operation).resolves.toBe(true)
        expect(kills).toContainEqual({ pid: 100, force: true, tree: true })
        expect(rows.some(p => p.ProcessId === 300)).toBe(false)
    })

    it('does not confirm cleanup if a newly discovered descendant survives forced tree termination', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
        rejectSoft = true
        onKill = (pid, force) => {
            if (!force) { rows.push(row(300, 100)); return }
            if (pid !== 300) rows = rows.filter(p => p.ProcessId !== pid)
        }
        const operation = killProcessTreeByPid(100, false)
        await vi.advanceTimersByTimeAsync(46_000)
        await expect(operation).resolves.toBe(false)
        expect(rows.some(p => p.ProcessId === 300)).toBe(true)
    })

    it('does not force a replacement root or its new children after soft termination', async () => {
        rejectSoft = true
        onKill = (pid, force) => {
            if (!force) {
                rows = [row(0, 0, null), row(100, 0, 'replacement-root'), row(200, 100), row(300, 100)]
                return
            }
            rows = rows.filter(p => p.ProcessId !== pid)
        }
        await expect(killProcessTreeByPid(100, false)).resolves.toBe(true)
        expect(kills.filter(k => k.force).map(k => k.pid)).toEqual([200])
        expect(rows.map(p => p.ProcessId)).toContain(300)
    })

    it.each([false, true])('terminates late descendants behind an exited intermediate process (force=%s)', async force => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
        rows = [row(0, 0, null), row(100), row(200, 100), row(300, 200)]
        onKill = (pid) => {
            if (pid === 100) { rows = [row(0, 0, null), row(300, 200), row(400, 300)]; return }
            if (pid === 300 && kills.at(-1)?.tree) rows = [row(0, 0, null)]
            else rows = rows.filter(p => p.ProcessId !== pid)
        }
        const operation = killProcessTreeByPid(100, force)
        await vi.advanceTimersByTimeAsync(3_000)
        await expect(operation).resolves.toBe(true)
        expect(kills).toContainEqual({ pid: 300, force: true, tree: true })
        expect(rows.some(p => p.ProcessId === 400)).toBe(false)
    })

    it('does not confirm a disconnected survivor subtree while its new child remains alive', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
        rows = [row(0, 0, null), row(100), row(200, 100), row(300, 200)]
        onKill = pid => {
            if (pid === 100) { rows = [row(0, 0, null), row(300, 200), row(400, 300)]; return }
            if (pid !== 400) rows = rows.filter(p => p.ProcessId !== pid)
        }
        const operation = killProcessTreeByPid(100, true)
        await vi.advanceTimersByTimeAsync(46_000)
        await expect(operation).resolves.toBe(false)
        expect(rows.some(p => p.ProcessId === 400)).toBe(true)
    })

    it('attempts root tree termination through a direct probe when CIM is unavailable', async () => {
        execFileMock.mockImplementation((file, args, _options, callback) => {
            queueMicrotask(() => {
                if (file === windowsSystemTool('powershell')) {
                    const script = String(args.at(-1))
                    if (script.includes('Get-CimInstance')) callback(new Error('CIM failed'), '', '')
                    else callback(null, JSON.stringify({ complete: true, processes: [row(100)] }), '')
                } else {
                    const pid = Number(args[args.indexOf('/PID') + 1])
                    kills.push({ pid, force: args.includes('/F'), tree: args.includes('/T') })
                    callback(null, '', '')
                }
            })
            return { kill: vi.fn() }
        })
        await expect(killProcessTreeByPid(100, true)).resolves.toBe(false)
        expect(kills).toContainEqual({ pid: 100, force: true, tree: true })
    })

    it('never treats a failed snapshot as proof of exit', async () => {
        execFileMock.mockImplementation((_file, _args, _options, callback) => {
            queueMicrotask(() => callback(new Error('CIM failed'), '', ''))
            return { kill: vi.fn() }
        })
        await expect(killProcessTreeByPid(100, true)).resolves.toBe(false)
        expect(kills).toEqual([])
    })

    it('does not confirm when the recorded root is absent from the initial snapshot', async () => {
        // Wrapper already gone before the first CIM read — empty unresolved
        // must not authorize a generation tombstone (#2658).
        rows = [row(0, 0, null), row(999)]
        await expect(killProcessTreeByPid(100, true)).resolves.toBe(false)
    })

    it('does not confirm when the root is absent but a linked child remains', async () => {
        // Child still parented to the missing root PID — later child exit must
        // not authorize a generation tombstone for the unobserved root (#2658).
        rows = [row(0, 0, null), row(200, 100)]
        await expect(killProcessTreeByPid(
            100, true, undefined, undefined, undefined, 'gen-100',
        )).resolves.toBe(false)
    })

    it('does not confirm when the initial snapshot shows a reused root PID', async () => {
        rows = [row(0, 0, null), row(100, 0, 'reused-root'), row(200, 100)]
        await expect(killProcessTreeByPid(
            100, true, undefined, undefined, undefined, 'gen-100',
        )).resolves.toBe(false)
        // Must not signal the replacement tree (#2658).
        expect(kills).toEqual([])
    })

    it('does not signal a reused root through the CIM-failure fallback', async () => {
        execFileMock.mockImplementation((file, args, _options, callback) => {
            queueMicrotask(() => {
                if (file === windowsSystemTool('powershell')) {
                    const script = String(args.at(-1))
                    if (script.includes('Get-CimInstance')) callback(new Error('CIM failed'), '', '')
                    else callback(null, JSON.stringify({
                        complete: true,
                        processes: [row(100, 0, 'reused-root')],
                    }), '')
                } else {
                    const pid = Number(args[args.indexOf('/PID') + 1])
                    kills.push({ pid, force: args.includes('/F'), tree: args.includes('/T') })
                    callback(null, '', '')
                }
            })
            return { kill: vi.fn() }
        })
        await expect(killProcessTreeByPid(
            100, true, undefined, undefined, undefined, 'gen-100',
        )).resolves.toBe(false)
        expect(kills).toEqual([])
    })

    it('confirms only after observing the expected root marker', async () => {
        await expect(killProcessTreeByPid(
            100, true, undefined, undefined, undefined, 'gen-100',
        )).resolves.toBe(true)
        expect(kills.map(k => k.pid)).toEqual([100, 200])
    })

    it.each(['', '[]', '{"complete":true,"processes":[]}', '{"complete":false,"processes":[]}',
        '{"complete":true,"processes":[{"ProcessId":100}]}'])('rejects incomplete or malformed snapshot %s', async output => {
        execFileMock.mockImplementation((_file, _args, _options, callback) => {
            queueMicrotask(() => callback(null, output, ''))
            return { kill: vi.fn() }
        })
        expect(await readWindowsProcessTable()).toBeNull()
    })

    it('keeps ownership on failed or missing markers and recognizes only positive exit evidence', async () => {
        const table = await readWindowsProcessTable()
        expect(windowsGenerationMayBeAlive(null, 100, 'gen-100')).toBe(true)
        expect(windowsGenerationMayBeAlive(table, 100, 'gen-100')).toBe(true)
        expect(windowsGenerationMayBeAlive(table, 100, 'old-generation')).toBe(false)
        expect(windowsGenerationMayBeAlive(table, 999, 'gen-999')).toBe(false)
    })

    it('does not signal a root whose PID was reused between snapshots', async () => {
        let scans = 0
        const implementation = execFileMock.getMockImplementation()!
        execFileMock.mockImplementation((file, ...args) => {
            if (file === windowsSystemTool('powershell') && ++scans === 2) rows = [row(0, 0, null), row(100, 0, 'new-root')]
            return implementation(file, ...args)
        })
        await expect(killProcessTreeByPid(100, true)).resolves.toBe(true)
        expect(kills).toEqual([])
    })

    it('keeps the Runner event loop responsive while OS probes are pending', async () => {
        const callbacks: Array<() => void> = []
        execFileMock.mockImplementation((_file, _args, _options, callback) => {
            callbacks.push(() => callback(new Error('probe unavailable'), '', ''))
            return { kill: vi.fn() }
        })
        const operation = killProcessTreeByPid(100, true)
        await new Promise(resolve => setTimeout(resolve, 0))
        expect(callbacks).toHaveLength(1)
        callbacks[0]()
        await new Promise(resolve => setTimeout(resolve, 0))
        expect(callbacks).toHaveLength(2)
        callbacks[1]()
        await expect(operation).resolves.toBe(false)
    })

    it('bounds an unkillable tree by elapsed time including OS queries', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
        onKill = () => {}
        const operation = killProcessTreeByPid(100, true)
        await vi.advanceTimersByTimeAsync(46_000)
        await expect(operation).resolves.toBe(false)
        expect(kills.every(k => k.force)).toBe(true)
        expect(syncMock).not.toHaveBeenCalled()
    })
})

describe('Windows ProbeSessionExit generation tombstones (#2658)', () => {
    it('keys exit evidence by PID and start marker', () => {
        expect(windowsGenerationExitKey(3704400, 'worker-A')).toBe('PID-3704400:worker-A')
    })

    it('rejects session-keyed or wrapper-only tombstones without a marker match', () => {
        const tombstones = new Set<string>([
            'session-abc',
            'PID-100',
            'PID-100:other-gen',
        ])
        const hasTombstone = (key: string) => tombstones.has(key)
        // Session id alone must not clear a generation.
        expect(windowsProbeMayClearFromTombstone({
            pid: 100,
            expectedMarker: 'worker-A',
            hasTombstone: (key) => key === 'session-abc',
        })).toBe(false)
        // Bare PID-N (wrapper-only StopSession) must not clear.
        expect(windowsProbeMayClearFromTombstone({
            pid: 100,
            expectedMarker: 'worker-A',
            hasTombstone,
        })).toBe(false)
        // Wrong marker must not clear.
        expect(windowsProbeMayClearFromTombstone({
            pid: 100,
            expectedMarker: 'worker-A',
            hasTombstone: (key) => key === 'PID-100:other-gen',
        })).toBe(false)
        // Matching PID+marker clears.
        tombstones.add('PID-100:worker-A')
        expect(windowsProbeMayClearFromTombstone({
            pid: 100,
            expectedMarker: 'worker-A',
            hasTombstone,
        })).toBe(true)
        // Missing expected marker → unknown (never invent clear).
        expect(windowsProbeMayClearFromTombstone({
            pid: 100,
            hasTombstone,
        })).toBe(false)
    })
})
