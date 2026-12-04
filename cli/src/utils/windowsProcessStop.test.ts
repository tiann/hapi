import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { execFileMock, syncMock } = vi.hoisted(() => ({ execFileMock: vi.fn(), syncMock: vi.fn() }))
const authority = vi.hoisted(() => ({ now: 0 }))
vi.mock('node:child_process', () => ({ execFile: execFileMock }))
vi.mock('cross-spawn', () => ({ default: { sync: syncMock } }))
vi.mock('./time', () => ({ monotonicTimeMs: () => authority.now }))
import { killProcessTreeByPid } from './process'
import { readWindowsProcessTable, windowsGenerationMayBeAlive, type ProcessStopSignalPhase } from './windowsProcessStop'
import { windowsSystemTool } from './windowsSystemTools'
import { captureStopSignalBinding } from '../runner/processBinding'

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
type Row = { ProcessId: number; ParentProcessId: number; CreationDate: string | null }
const row = (pid: number, parent = 0, marker: string | null = `gen-${pid}`): Row => ({
    ProcessId: pid, ParentProcessId: parent, CreationDate: marker
})

describe('Windows asynchronous tree stop', () => {
    it('applies binding guards inside the asynchronous stop helper', async () => {
        let scans = 0
        execFileMock.mockImplementation((file, _args, _options, callback) => {
            queueMicrotask(() => {
                if (file !== windowsSystemTool('powershell')) return callback(null, '', '')
                scans += 1
                if (scans === 1) callback(new Error('CIM unavailable'), '', '')
                else callback(null, JSON.stringify({ complete: true, processes: [row(100)] }), '')
            })
            return { kill: vi.fn() }
        })
        const canSignal = vi.fn(() => false)

        await expect(killProcessTreeByPid(100, true, undefined, canSignal)).resolves.toBe(false)
        expect(canSignal).toHaveBeenCalledWith('root')
        expect(kills).toEqual([])
    })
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

    it('reports a binding veto immediately instead of polling a still-live sibling', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
        const reports: import('./windowsProcessStop').WindowsStopReport[] = []
        const operation = killProcessTreeByPid(100, false, report => reports.push(report), undefined, undefined, () => false)
        await vi.advanceTimersByTimeAsync(1)
        expect(reports).toEqual([expect.objectContaining({ confirmed: false, phase: 'binding-veto', snapshots: 3 })])
        expect(await operation).toBe(false)
        expect(kills).toEqual([])
    })

    it('continues descendant cleanup when the root exits while the verification snapshot is pending', async () => {
        let scans = 0
        execFileMock.mockImplementation((file, args, _options, callback) => {
            queueMicrotask(() => {
                if (file === windowsSystemTool('powershell')) {
                    const sampled = [...rows]
                    if (++scans === 2) rows = rows.filter(process => process.ProcessId !== 100)
                    callback(null, JSON.stringify({ complete: true, processes: sampled }), '')
                    return
                }
                const pid = Number(args[args.indexOf('/PID') + 1])
                kills.push({ pid, force: args.includes('/F'), tree: args.includes('/T') })
                onKill(pid, args.includes('/F'))
                callback(null, '', '')
            })
            return { kill: vi.fn() }
        })
        const canSignal = vi.fn((phase?: ProcessStopSignalPhase) => phase === 'descendant')
        expect(await killProcessTreeByPid(100, true, undefined, undefined, undefined, canSignal)).toBe(true)
        expect(canSignal.mock.calls.flat()).toEqual(['root', 'descendant', 'descendant'])
        expect(kills.map(kill => kill.pid)).toEqual([200])
    })

    it('still cleans up descendants if a root sampled before escalation exits', async () => {
        let scans = 0
        rejectSoft = true
        onKill = (pid, force) => { if (force) rows = rows.filter(entry => entry.ProcessId !== pid) }
        const execute = execFileMock.getMockImplementation()!
        execFileMock.mockImplementation((file, args, options, callback) => {
            if (file !== windowsSystemTool('powershell')) return execute(file, args, options, callback)
            return execute(file, args, options, (error: Error | null, stdout: string, stderr: string) => {
                if (++scans === 4) rows = rows.filter(entry => entry.ProcessId !== 100)
                callback(error, stdout, stderr)
            })
        })
        const canSignal = (phase?: ProcessStopSignalPhase) => phase === 'descendant' || rows.some(entry => entry.ProcessId === 100)
        expect(await killProcessTreeByPid(100, false, undefined, undefined, undefined, canSignal)).toBe(true)
        expect(kills.map(kill => [kill.pid, kill.force])).toEqual([[100, false], [200, true]])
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

    it.each(['early', 'late', 'unproven-order', 'sibling', 'reused-child'])('handles a rebound root (%s)', async scenario => {
        const late = scenario === 'late'
        const marker = (second: string) => `2026-11-26T00:00:${second}.0000000Z`
        const oldRoot = row(100, 0, marker('01'))
        const child = row(200, 100, marker('02'))
        const replacement = row(100, 0, marker(scenario === 'unproven-order' ? '02' : '03'))
        const newChild = row(300, 100, marker('04'))
        let binding = 'old'
        const guard = captureStopSignalBinding(() => [binding], () => scenario === 'sibling' && binding === 'replacement')
        rows = [row(0, 0, null), oldRoot, child]
        let scans = 0
        execFileMock.mockImplementation((file, args, _options, callback) => {
            queueMicrotask(() => {
                if (file === windowsSystemTool('powershell')) {
                    if (++scans === (late ? 5 : 2)) {
                        rows = rows.filter(p => p.ProcessId !== 100).concat(replacement, newChild)
                        binding = 'replacement'
                    }
                    if (scenario === 'reused-child' && scans === 4) {
                        rows = rows.filter(p => p.ProcessId !== 200).concat(row(200, 100, marker('05')))
                    }
                    callback(null, JSON.stringify({ complete: true, processes: rows }), '')
                } else {
                    const pid = Number(args[args.indexOf('/PID') + 1])
                    kills.push({ pid, force: args.includes('/F'), tree: args.includes('/T') })
                    onKill(pid, args.includes('/F'))
                    callback(null, '', '')
                }
            })
            return { kill: vi.fn() }
        })
        const killChild = scenario === 'early' || scenario === 'late'
        await expect(killProcessTreeByPid(100, true, undefined, undefined, undefined, guard))
            .resolves.toBe(killChild || scenario === 'reused-child')
        expect(kills.filter(kill => kill.pid !== 100)).toEqual(killChild ? [{ pid: 200, force: true, tree: false }] : [])
        expect(kills.filter(kill => kill.pid === 100)).toHaveLength(late ? 1 : 0)
        expect(rows).toContain(replacement)
        expect(rows).toContain(newChild)
    })

    // A survivor keeps its own subtree across the wrapper's PID reuse. A tool it
    // starts after the initial snapshot is never in the captured member set, so
    // the rebound branch has to expand and verify that subtree itself.
    it.each(['killed', 'survives'])('verifies a tool a rebound survivor launched after the initial snapshot (%s)', async outcome => {
        const marker = (second: string) => `2026-11-26T00:00:${second}.0000000Z`
        const child = row(200, 100, marker('02'))
        const replacement = row(100, 0, marker('03'))
        const lateTool = row(400, 200, marker('04'))
        let binding = 'old'
        rows = [row(0, 0, null), row(100, 0, marker('01')), child]
        let scans = 0
        execFileMock.mockImplementation((file, args, _options, callback) => {
            queueMicrotask(() => {
                if (file === windowsSystemTool('powershell')) {
                    if (++scans === 2) {
                        rows = [row(0, 0, null), child, lateTool, replacement]
                        binding = 'replacement'
                    }
                    callback(null, JSON.stringify({ complete: true, processes: rows }), '')
                } else {
                    const pid = Number(args[args.indexOf('/PID') + 1])
                    const tree = args.includes('/T')
                    kills.push({ pid, force: args.includes('/F'), tree })
                    // The tool refuses its own signal in the "survives" case,
                    // which must keep the whole stop unconfirmed.
                    rows = outcome === 'killed' || pid !== 400
                        ? rows.filter(p => p.ProcessId !== pid)
                        : rows
                    callback(null, '', '')
                }
            })
            return { kill: vi.fn() }
        })
        const guard = captureStopSignalBinding(() => [binding], () => false)
        const reports: import('./windowsProcessStop').WindowsStopReport[] = []
        await expect(killProcessTreeByPid(100, true, report => reports.push(report), undefined, undefined, guard))
            .resolves.toBe(outcome === 'killed')
        // The unconfirmed outcome must be reported as soon as the survivor's
        // subtree cannot be verified, not after polling to the stop deadline.
        expect(reports).toEqual([expect.objectContaining({ confirmed: outcome === 'killed' })])
        expect(reports[0].elapsedMs).toBeLessThan(5_000)
        // Every verified generation is signalled on its own, deepest first; a
        // tree kill would also reach whatever sits below the survivor.
        expect(kills).toEqual([
            { pid: 400, force: true, tree: false },
            { pid: 200, force: true, tree: false },
        ])
        expect(rows.some(p => p.ProcessId === 400)).toBe(outcome === 'survives')
    })

    it('never signals a replacement wrapper that a survivor started under the reused root PID', async () => {
        const marker = (second: string) => `2026-11-26T00:00:${second}.0000000Z`
        const survivor = row(200, 100, marker('02'))
        const replacement = row(100, 200, marker('03'))
        const replacementChild = row(500, 100, marker('04'))
        let binding = 'old'
        rows = [row(0, 0, null), row(100, 0, marker('01')), survivor]
        let scans = 0
        execFileMock.mockImplementation((file, args, _options, callback) => {
            queueMicrotask(() => {
                if (file === windowsSystemTool('powershell')) {
                    if (++scans === 2) {
                        // The old wrapper exits; the survivor keeps running and
                        // starts a new wrapper that inherits the freed PID.
                        rows = [row(0, 0, null), survivor, replacement, replacementChild]
                        binding = 'replacement'
                    }
                    callback(null, JSON.stringify({ complete: true, processes: rows }), '')
                } else {
                    const pid = Number(args[args.indexOf('/PID') + 1])
                    kills.push({ pid, force: args.includes('/F'), tree: args.includes('/T') })
                    rows = rows.filter(p => p.ProcessId !== pid)
                    callback(null, '', '')
                }
            })
            return { kill: vi.fn() }
        })
        const guard = captureStopSignalBinding(() => [binding], () => false)
        await expect(killProcessTreeByPid(100, true, undefined, undefined, undefined, guard)).resolves.toBe(true)
        expect(kills).toEqual([{ pid: 200, force: true, tree: false }])
        expect(rows.map(p => p.ProcessId)).toEqual(expect.arrayContaining([100, 500]))
    })

    it('never signals a tool it cannot attribute after the survivor exited', async () => {
        const marker = (second: string) => `2026-11-26T00:00:${second}.0000000Z`
        const tool = row(400, 200, marker('04'))
        let binding = 'old'
        rows = [row(0, 0, null), row(100, 0, marker('01')), row(200, 100, marker('02'))]
        let scans = 0
        execFileMock.mockImplementation((file, args, _options, callback) => {
            queueMicrotask(() => {
                if (file === windowsSystemTool('powershell')) {
                    if (++scans === 2) {
                        // The survivor is gone before any signal, but the tool it
                        // started still lists it as its parent.
                        rows = [row(0, 0, null), row(100, 0, marker('03')), tool]
                        binding = 'replacement'
                    }
                    callback(null, JSON.stringify({ complete: true, processes: rows }), '')
                } else {
                    const pid = Number(args[args.indexOf('/PID') + 1])
                    kills.push({ pid, force: args.includes('/F'), tree: args.includes('/T') })
                    rows = rows.filter(p => p.ProcessId !== pid)
                    callback(null, '', '')
                }
            })
            return { kill: vi.fn() }
        })
        const guard = captureStopSignalBinding(() => [binding], () => false)
        await expect(killProcessTreeByPid(100, true, undefined, undefined, undefined, guard)).resolves.toBe(false)
        // The parent PID may have been reused between snapshots, so the tool is
        // never signalled on timestamps alone.
        expect(kills).toEqual([])
        expect(rows.some(p => p.ProcessId === 400)).toBe(true)
    })

    it('protects a replacement wrapper that has no Runner binding yet', async () => {
        const marker = (second: string) => `2026-11-26T00:00:${second}.0000000Z`
        const survivor = row(200, 100, marker('02'))
        // The replacement inherited the freed root PID and is started BY the
        // survivor, so it sits below it; it has not reported a webhook yet, so
        // every captured binding stays empty and the descendant guard is open.
        const replacement = row(100, 200, marker('03'))
        const replacementChild = row(500, 100, marker('04'))
        const binding: string | undefined = undefined
        rows = [row(0, 0, null), row(100, 0, marker('01')), survivor]
        let scans = 0
        execFileMock.mockImplementation((file, args, _options, callback) => {
            queueMicrotask(() => {
                if (file === windowsSystemTool('powershell')) {
                    if (++scans === 2) rows = [row(0, 0, null), survivor, replacement, replacementChild]
                    callback(null, JSON.stringify({ complete: true, processes: rows }), '')
                } else {
                    const pid = Number(args[args.indexOf('/PID') + 1])
                    const tree = args.includes('/T')
                    kills.push({ pid, force: args.includes('/F'), tree })
                    // A real /T also takes the whole subtree, including any
                    // replacement wrapper that a survivor started.
                    const removed = new Set<number>([pid])
                    if (tree) {
                        let grew = true
                        while (grew) {
                            grew = false
                            for (const entry of rows) {
                                if (!removed.has(entry.ProcessId) && removed.has(entry.ParentProcessId)) {
                                    removed.add(entry.ProcessId)
                                    grew = true
                                }
                            }
                        }
                    }
                    rows = rows.filter(p => !removed.has(p.ProcessId))
                    callback(null, '', '')
                }
            })
            return { kill: vi.fn() }
        })
        const guard = captureStopSignalBinding(() => [binding], () => false)
        await expect(killProcessTreeByPid(100, true, undefined, undefined, undefined, guard)).resolves.toBe(true)
        expect(kills).toEqual([{ pid: 200, force: true, tree: false }])
        expect(rows.map(p => p.ProcessId)).toEqual(expect.arrayContaining([100, 500]))
    })

    it('stays unconfirmed when the survivor row has no readable creation marker', async () => {
        const marker = (second: string) => `2026-11-26T00:00:${second}.0000000Z`
        const survivor = row(200, 100, marker('02'))
        let binding = 'old'
        rows = [row(0, 0, null), row(100, 0, marker('01')), survivor]
        let scans = 0
        execFileMock.mockImplementation((file, args, _options, callback) => {
            queueMicrotask(() => {
                if (file === windowsSystemTool('powershell')) {
                    const scan = ++scans
                    if (scan === 2) {
                        rows = [row(0, 0, null), row(100, 0, marker('03')), survivor]
                        binding = 'replacement'
                    }
                    // The rebound scan itself returns a live row without CreationDate.
                    if (scan === 4) rows = [row(0, 0, null), row(100, 0, marker('03')), row(200, 100, null)]
                    callback(null, JSON.stringify({ complete: true, processes: rows }), '')
                } else {
                    const pid = Number(args[args.indexOf('/PID') + 1])
                    kills.push({ pid, force: args.includes('/F'), tree: args.includes('/T') })
                    rows = rows.filter(p => p.ProcessId !== pid)
                    callback(null, '', '')
                }
            })
            return { kill: vi.fn() }
        })
        const guard = captureStopSignalBinding(() => [binding], () => false)
        await expect(killProcessTreeByPid(100, true, undefined, undefined, undefined, guard)).resolves.toBe(false)
        expect(kills).toEqual([])
    })

    it('stays unconfirmed when a tool was created between the captured parent and its replacement', async () => {
        const marker = (second: string) => `2026-11-26T00:00:${second}.0000000Z`
        let scans = 0
        rows = [row(0, 0, null), row(100, 0, marker('01')), row(200, 100, marker('02'))]
        execFileMock.mockImplementation((file, args, _options, callback) => {
            queueMicrotask(() => {
                if (file === windowsSystemTool('powershell')) {
                    if (++scans === 2) {
                        // The child started a tool, exited and its PID was reused;
                        // the tool still lists the numeric parent.
                        rows = [row(0, 0, null), row(100, 0, marker('03')),
                            row(400, 200, marker('04')), row(200, 0, marker('05'))]
                    }
                    callback(null, JSON.stringify({ complete: true, processes: rows }), '')
                } else {
                    const pid = Number(args[args.indexOf('/PID') + 1])
                    kills.push({ pid, force: args.includes('/F'), tree: args.includes('/T') })
                    callback(null, '', '')
                }
            })
            return { kill: vi.fn() }
        })
        await expect(killProcessTreeByPid(100, true)).resolves.toBe(false)
        expect(kills).toEqual([])
        expect(rows.some(p => p.ProcessId === 400)).toBe(true)
    })

    it('stays unconfirmed when a late child has no creation marker', async () => {
        const marker = (second: string) => `2026-11-26T00:00:${second}.0000000Z`
        rows = [row(0, 0, null), row(100, 0, marker('01'))]
        let scans = 0
        execFileMock.mockImplementation((file, args, _options, callback) => {
            queueMicrotask(() => {
                if (file === windowsSystemTool('powershell')) {
                    // A tool starts after the subtree snapshot; its creation time
                    // is unavailable in the completion snapshot.
                    if (++scans === 3) rows = [row(0, 0, null), row(400, 100, null)]
                    callback(null, JSON.stringify({ complete: true, processes: rows }), '')
                } else {
                    const pid = Number(args[args.indexOf('/PID') + 1])
                    kills.push({ pid, force: args.includes('/F'), tree: args.includes('/T') })
                    rows = rows.filter(p => p.ProcessId !== pid)
                    callback(null, '', '')
                }
            })
            return { kill: vi.fn() }
        })
        await expect(killProcessTreeByPid(100, true)).resolves.toBe(false)
        expect(rows.some(p => p.ProcessId === 400)).toBe(true)
    })

    it('adopts a new child that reused a captured PID under a surviving parent', async () => {
        const marker = (second: string) => `2026-11-26T00:00:${second}.0000000Z`
        rows = [row(0, 0, null), row(100, 0, marker('01')), row(200, 100, marker('02')),
            row(300, 200, marker('03'))]
        execFileMock.mockImplementation((file, args, _options, callback) => {
            queueMicrotask(() => {
                if (file === windowsSystemTool('powershell')) {
                    callback(null, JSON.stringify({ complete: true, processes: rows }), '')
                } else {
                    const pid = Number(args[args.indexOf('/PID') + 1])
                    kills.push({ pid, force: args.includes('/F'), tree: args.includes('/T') })
                    if (pid === 100 && args.includes('/T')) rows = rows.filter(p => p.ProcessId !== 100)
                    else rows = rows.filter(p => p.ProcessId !== pid)
                    // The survivor replaces its tool: the new one reuses PID 300.
                    if (pid === 100) rows = rows.filter(p => p.ProcessId !== 300).concat(row(300, 200, marker('05')))
                    callback(null, '', '')
                }
            })
            return { kill: vi.fn() }
        })
        await expect(killProcessTreeByPid(100, true)).resolves.toBe(true)
        // The adopted generation is signalled like any other captured member.
        expect(kills).toContainEqual({ pid: 300, force: true, tree: false })
        expect(rows.some(p => p.ProcessId === 300)).toBe(false)
    })

    it('captures a survivor subtree once and signals its members without another host-wide scan', async () => {
        const marker = (second: string) => `2026-11-26T00:00:${second}.0000000Z`
        rows = [row(0, 0, null), row(100, 0, marker('01')), row(200, 100, marker('02')),
            row(300, 200, marker('03')), row(310, 200, marker('04')), row(400, 300, marker('05'))]
        let hostScans = 0
        execFileMock.mockImplementation((file, args, _options, callback) => {
            queueMicrotask(() => {
                if (file === windowsSystemTool('powershell')) {
                    if (String(args.at(-1)).includes('Get-CimInstance')) hostScans += 1
                    callback(null, JSON.stringify({ complete: true, processes: rows }), '')
                } else {
                    const pid = Number(args[args.indexOf('/PID') + 1])
                    kills.push({ pid, force: args.includes('/F'), tree: args.includes('/T') })
                    rows = rows.filter(p => p.ProcessId !== pid)
                    callback(null, '', '')
                }
            })
            return { kill: vi.fn() }
        })
        await expect(killProcessTreeByPid(100, true)).resolves.toBe(true)
        const descendantKills = kills.filter(kill => kill.pid !== 100)
        expect(descendantKills.map(kill => kill.pid).sort()).toEqual([200, 300, 310, 400])
        expect(descendantKills.every(kill => kill.tree === false)).toBe(true)
        // Initial + one survivor-subtree + completion; the captured children are
        // signalled from that snapshot instead of scanning again each.
        expect(hostScans).toBeLessThanOrEqual(4)
    })

    it('queues a newly adopted generation whose PID was already queued', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
        const marker = (second: string) => `2026-11-26T00:00:${second}.0000000Z`
        // PID 300 is discovered (and queued) before its surviving sibling 200.
        rows = [row(0, 0, null), row(100, 0, marker('01')),
            row(300, 100, marker('02')), row(200, 100, marker('03'))]
        execFileMock.mockImplementation((file, args, _options, callback) => {
            queueMicrotask(() => {
                if (file === windowsSystemTool('powershell')) {
                    callback(null, JSON.stringify({ complete: true, processes: rows }), '')
                } else {
                    const pid = Number(args[args.indexOf('/PID') + 1])
                    kills.push({ pid, force: args.includes('/F'), tree: args.includes('/T') })
                    rows = rows.filter(p => p.ProcessId !== pid)
                    if (pid === 100) {
                        // 300 exits and 200 immediately launches a tool on its PID.
                        rows = rows.filter(p => p.ProcessId !== 300).concat(row(300, 200, marker('06')))
                    }
                    callback(null, '', '')
                }
            })
            return { kill: vi.fn() }
        })
        const operation = killProcessTreeByPid(100, true)
        await vi.advanceTimersByTimeAsync(5_000)
        await expect(operation).resolves.toBe(true)
        // The adopted generation gets its own queue entry and is signalled.
        expect(kills).toContainEqual({ pid: 300, force: true, tree: false })
        expect(rows.some(p => p.ProcessId === 300)).toBe(false)
    })

    it('stays unconfirmed when both the child and the parent PID were reused', async () => {
        const marker = (second: string) => `2026-11-26T00:00:${second}.0000000Z`
        // PID 300 was captured earlier in this tree and is reused below.
        rows = [row(0, 0, null), row(100, 0, marker('01')), row(200, 100, marker('02')),
            row(300, 200, marker('03'))]
        let scans = 0
        execFileMock.mockImplementation((file, args, _options, callback) => {
            queueMicrotask(() => {
                if (file === windowsSystemTool('powershell')) {
                    if (++scans === 2) {
                        // The parent started a tool on its freed child PID, then
                        // its own PID was reused.
                        rows = [row(0, 0, null), row(100, 0, marker('04')),
                            row(300, 200, marker('05')), row(200, 0, marker('07'))]
                    }
                    callback(null, JSON.stringify({ complete: true, processes: rows }), '')
                } else {
                    const pid = Number(args[args.indexOf('/PID') + 1])
                    kills.push({ pid, force: args.includes('/F'), tree: args.includes('/T') })
                    rows = rows.filter(p => p.ProcessId !== pid)
                    callback(null, '', '')
                }
            })
            return { kill: vi.fn() }
        })
        await expect(killProcessTreeByPid(100, true)).resolves.toBe(false)
        expect(rows.some(p => p.ProcessId === 300)).toBe(true)
    })

    it('reuses the rebound scan for previously captured children', async () => {
        const marker = (second: string) => `2026-11-26T00:00:${second}.0000000Z`
        const survivor = row(200, 100, marker('02'))
        rows = [row(0, 0, null), row(100, 0, marker('01')), survivor,
            row(300, 200, marker('03')), row(310, 200, marker('04'))]
        let binding = 'old'
        let scans = 0
        let hostScans = 0
        execFileMock.mockImplementation((file, args, _options, callback) => {
            queueMicrotask(() => {
                if (file === windowsSystemTool('powershell')) {
                    if (String(args.at(-1)).includes('Get-CimInstance')) hostScans += 1
                    if (++scans === 2) {
                        rows = [row(0, 0, null), row(100, 0, marker('05')), survivor,
                            row(300, 200, marker('03')), row(310, 200, marker('04'))]
                        binding = 'replacement'
                    }
                    callback(null, JSON.stringify({ complete: true, processes: rows }), '')
                } else {
                    const pid = Number(args[args.indexOf('/PID') + 1])
                    kills.push({ pid, force: args.includes('/F'), tree: args.includes('/T') })
                    rows = rows.filter(p => p.ProcessId !== pid)
                    callback(null, '', '')
                }
            })
            return { kill: vi.fn() }
        })
        const guard = captureStopSignalBinding(() => [binding], () => false)
        await expect(killProcessTreeByPid(100, true, undefined, undefined, undefined, guard)).resolves.toBe(true)
        expect(kills.map(kill => kill.pid).sort()).toEqual([200, 300, 310])
        // Initial + one rebound scan + completion; the captured children reuse it.
        expect(hostScans).toBeLessThanOrEqual(3)
    })

    it('keeps an earlier generation so a late tool is still checked after adoption', async () => {
        const marker = (second: string) => `2026-11-26T00:00:${second}.0000000Z`
        // The captured child started a tool, then its PID was reused by a live
        // process; the tool predates that replacement.
        rows = [row(0, 0, null), row(100, 0, marker('01')), row(200, 100, marker('02'))]
        let scans = 0
        execFileMock.mockImplementation((file, args, _options, callback) => {
            queueMicrotask(() => {
                if (file === windowsSystemTool('powershell')) {
                    if (++scans === 2) {
                        rows = [row(0, 0, null), row(100, 0, marker('03')),
                            row(200, 100, marker('05')), row(400, 200, marker('04'))]
                    }
                    callback(null, JSON.stringify({ complete: true, processes: rows }), '')
                } else {
                    const pid = Number(args[args.indexOf('/PID') + 1])
                    kills.push({ pid, force: args.includes('/F'), tree: args.includes('/T') })
                    rows = rows.filter(p => p.ProcessId !== pid)
                    callback(null, '', '')
                }
            })
            return { kill: vi.fn() }
        })
        // The live replacement parent keeps ownership ambiguous.
        await expect(killProcessTreeByPid(100, true)).resolves.toBe(false)
        expect(rows.some(p => p.ProcessId === 400)).toBe(true)
    })

    it('stays unconfirmed when a tool starts between the subtree snapshot and the survivor signal', async () => {
        const marker = (second: string) => `2026-11-26T00:00:${second}.0000000Z`
        rows = [row(0, 0, null), row(100, 0, marker('01')), row(200, 100, marker('02'))]
        execFileMock.mockImplementation((file, args, _options, callback) => {
            queueMicrotask(() => {
                if (file === windowsSystemTool('powershell')) {
                    callback(null, JSON.stringify({ complete: true, processes: rows }), '')
                } else {
                    const pid = Number(args[args.indexOf('/PID') + 1])
                    kills.push({ pid, force: args.includes('/F'), tree: args.includes('/T') })
                    rows = rows.filter(p => p.ProcessId !== pid)
                    // The survivor launched a tool just before it was signalled.
                    if (pid === 200) rows = rows.concat(row(400, 200, marker('06')))
                    callback(null, '', '')
                }
            })
            return { kill: vi.fn() }
        })
        await expect(killProcessTreeByPid(100, true)).resolves.toBe(false)
        // Its parent is already gone, so ownership cannot be proven and it must
        // not be signalled; the stop reports unconfirmed instead.
        expect(kills.map(kill => kill.pid)).toEqual([100, 200])
        expect(rows.some(p => p.ProcessId === 400)).toBe(true)
    })

    it('never signals a child of a PID that an unrelated process reused and freed', async () => {
        const marker = (second: string) => `2026-11-26T00:00:${second}.0000000Z`
        rows = [row(0, 0, null), row(100, 0, marker('01')), row(200, 100, marker('02'))]
        let scans = 0
        execFileMock.mockImplementation((file, args, _options, callback) => {
            queueMicrotask(() => {
                if (file === windowsSystemTool('powershell')) {
                    if (++scans === 2) {
                        // An unrelated process held the freed PID 200, started
                        // this child and exited before completion.
                        rows = [row(0, 0, null), row(100, 0, marker('03')),
                            row(500, 200, marker('08'))]
                    }
                    callback(null, JSON.stringify({ complete: true, processes: rows }), '')
                } else {
                    const pid = Number(args[args.indexOf('/PID') + 1])
                    kills.push({ pid, force: args.includes('/F'), tree: args.includes('/T') })
                    rows = rows.filter(p => p.ProcessId !== pid)
                    callback(null, '', '')
                }
            })
            return { kill: vi.fn() }
        })
        await expect(killProcessTreeByPid(100, true)).resolves.toBe(false)
        expect(kills.some(kill => kill.pid === 500)).toBe(false)
        expect(rows.some(p => p.ProcessId === 500)).toBe(true)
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
        // Each captured generation is signalled on its own, so nothing below a
        // survivor is reached through a tree kill.
        expect(kills).toContainEqual({ pid: 300, force: true, tree: false })
        expect(kills).toContainEqual({ pid: 400, force: true, tree: false })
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
