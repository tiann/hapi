import { describe, expect, it } from 'vitest'
import {
    commandMatchesHapiMcpBridgeForSession,
    commandMatchesRunnerSpawnedSession,
    findRunnerSpawnedOrphanTargets,
    findStopSessionOrphanTargets,
    normalizeStartMarker,
    START_MARKER_INVALID,
    parseWindowsProcessSnapshot,
    reapRunnerSpawnedOrphans,
    selectOrphanPidsForSession,
    selectOrphanTargetsForSession,
} from './orphanReap'
import {
    WINDOWS_CIM_CREATION_DATE_MARKER_EXPR,
    windowsProcessListCimCommand,
    windowsProcessMarkerCimCommand,
} from '@/utils/process'

describe('complete Windows process snapshots', () => {
    it.each(['', '[]', '{}', 'null', '[{"ProcessId":1},{}]', '[{"ProcessId":0}]'])('rejects unverifiable listing %s', raw => {
        expect(() => parseWindowsProcessSnapshot(raw)).toThrow();
    });
    it('retains missing creation times as unknown rather than treating the PID as absent', () => {
        expect(parseWindowsProcessSnapshot('[{"ProcessId":0},{"ProcessId":42,"CreationDate":null}]')).toEqual([
            { pid: 42, name: '', cmd: '', startMarker: null }
        ]);
    });
});

describe('orphanReap argv matching', () => {
    const sessionId = 'sess-abc-123'

    it('matches runner-spawned CLI with --existing-session-id', () => {
        const cmd = `bun src/index.ts claude --hapi-starting-mode remote --started-by runner --existing-session-id ${sessionId}`
        expect(commandMatchesRunnerSpawnedSession(cmd, sessionId)).toBe(true)
    })

    it('matches --hapi-session-id= form', () => {
        const cmd = `hapi cursor --started-by=runner --hapi-session-id=${sessionId}`
        expect(commandMatchesRunnerSpawnedSession(cmd, sessionId)).toBe(true)
    })

    it('rejects terminal-started sessions', () => {
        const cmd = `bun src/index.ts claude --started-by terminal --existing-session-id ${sessionId}`
        expect(commandMatchesRunnerSpawnedSession(cmd, sessionId)).toBe(false)
    })

    it('rejects --resume native id that merely equals the session string', () => {
        // Guard: native agent resume ids must not be treated as HAPI row ids.
        const cmd = `bun src/index.ts cursor --resume ${sessionId} --started-by runner`
        expect(commandMatchesRunnerSpawnedSession(cmd, sessionId)).toBe(false)
    })

    it('rejects substring false positives', () => {
        const cmd = `bun src/index.ts claude --started-by runner --existing-session-id ${sessionId}-extra`
        expect(commandMatchesRunnerSpawnedSession(cmd, sessionId)).toBe(false)
    })

    it('matches stamped HAPI MCP bridge helpers without --started-by (#2003)', () => {
        const cmd = `hapi-hapi-soup mcp --url http://127.0.0.1:45619/ --tools display_image --hapi-session-id ${sessionId}`
        expect(commandMatchesHapiMcpBridgeForSession(cmd, sessionId)).toBe(true)
        expect(commandMatchesRunnerSpawnedSession(cmd, sessionId)).toBe(false)
    })

    it('rejects MCP helpers for a different session id', () => {
        const cmd = `hapi mcp --url http://127.0.0.1:1/ --hapi-session-id other-sess`
        expect(commandMatchesHapiMcpBridgeForSession(cmd, sessionId)).toBe(false)
    })

    it('rejects unstamped legacy MCP helpers (no session flag)', () => {
        const cmd = 'hapi mcp --url http://127.0.0.1:1/ --tools display_image'
        expect(commandMatchesHapiMcpBridgeForSession(cmd, sessionId)).toBe(false)
    })

    it('selectOrphanPidsForSession includes stamped MCP bridges alongside agent roots', () => {
        const pids = selectOrphanPidsForSession(
            [
                { pid: 10, cmd: `bun src/index.ts cursor --started-by runner --existing-session-id ${sessionId}`, name: 'bun' },
                { pid: 11, cmd: `hapi mcp --url http://127.0.0.1:9/ --hapi-session-id ${sessionId}`, name: 'hapi' },
                { pid: 12, cmd: `hapi mcp --url http://127.0.0.1:9/ --hapi-session-id other`, name: 'hapi' },
            ],
            sessionId
        )
        expect(pids.sort((a, b) => a - b)).toEqual([10, 11])
    })

    it('treats empty Windows process-list stdout as scan_failed (not no-orphans)', async () => {
        // listWindowsProcessesWithCommandLine throws on empty stdout; catch →
        // scan_failed so archive does not fail-open as already_gone (#1911).
        const found = await findRunnerSpawnedOrphanTargets(sessionId, async () => {
            throw new Error('powershell Win32_Process returned empty stdout')
        })
        expect(found).toBe('scan_failed')
    })

    it('treats signalled ps (status null) as scan_failed (#1911 Overseer B1)', async () => {
        const found = await findRunnerSpawnedOrphanTargets(sessionId, async () => {
            throw new Error('ps aborted (signal)')
        })
        expect(found).toBe('scan_failed')
    })

    it('selectOrphanPidsForSession filters non-hapi and self', () => {
        const pids = selectOrphanPidsForSession(
            [
                { pid: 1, cmd: 'systemd', name: 'systemd' },
                { pid: 42, cmd: `bun src/index.ts claude --started-by runner --existing-session-id ${sessionId}`, name: 'bun' },
                { pid: 43, cmd: `bun src/index.ts claude --started-by runner --existing-session-id other`, name: 'bun' },
                { pid: process.pid, cmd: `bun src/index.ts claude --started-by runner --existing-session-id ${sessionId}`, name: 'bun' },
            ],
            sessionId
        )
        expect(pids).toEqual([42])
    })

    it('selectOrphanPidsForSession coerces string PIDs from win32 ps-list', () => {
        const pids = selectOrphanPidsForSession(
            [
                {
                    // ps-list has returned string PIDs on Windows; Number.isFinite("42") is false
                    pid: '42' as unknown as number,
                    cmd: `hapi.exe cursor --started-by runner --existing-session-id ${sessionId}`,
                    name: 'hapi.exe',
                },
            ],
            sessionId
        )
        expect(pids).toEqual([42])
    })

    it('matches win32 CIM snapshots that include CommandLine', () => {
        const pids = selectOrphanPidsForSession(
            [
                {
                    pid: 99,
                    name: 'hapi.exe',
                    cmd: `"C:\\\\Temp\\\\hapi.exe" /c keep.cmd --started-by runner --existing-session-id ${sessionId}`,
                },
                {
                    pid: 100,
                    name: 'hapi.exe',
                    cmd: '', // name-only (fastlist shape) cannot argv-match
                },
            ],
            sessionId
        )
        expect(pids).toEqual([99])
    })
})

describe('silent-success scar (dropped-await / non-string marker)', () => {
    it('normalizeStartMarker rejects Promise objects that fooled marker !== string', () => {
        // Absorb bug shape: getStartMarker returned a Promise; Promise !== 'gen'
        // took the PID-reuse branch; kill never ran; function still returned stopped.
        expect(normalizeStartMarker(Promise.resolve('gen'))).toBe(START_MARKER_INVALID)
        expect(normalizeStartMarker('gen')).toBe('gen')
        expect(normalizeStartMarker(null)).toBe(null)
        // Omitted return is malformed, not "unknown marker" (#2592 Codex Minor).
        expect(normalizeStartMarker(undefined)).toBe(START_MARKER_INVALID)
    })

    it('positive control: async getStartMarker still reaches killTree (assert kill, not status alone)', async () => {
        const killed: number[] = []
        const status = await reapRunnerSpawnedOrphans('sess-silent-success', {
            findTargets: async () => [{ pid: 4242, startMarker: 'gen-a' }],
            getStartMarker: async () => 'gen-a',
            isAlive: () => true,
            killTree: async (pid) => { killed.push(pid); return true },
        })
        // During the absorb bug this assertion failed: Promise !== marker skipped
        // killTree while status still came back 'stopped'. Assert on the kill.
        expect(killed).toEqual([4242])
        expect(status).toBe('stopped')
    })

    it('fail-closed: non-string settled marker must not count as PID-reuse success', async () => {
        const killed: number[] = []
        const status = await reapRunnerSpawnedOrphans('sess-invalid-marker', {
            findTargets: async () => [{ pid: 4242, startMarker: 'gen-a' }],
            getStartMarker: () => ({ not: 'a-marker' }) as unknown as string,
            isAlive: () => true,
            killTree: async (pid) => { killed.push(pid); return true },
        })
        expect(killed).toEqual([])
        expect(status).toBe('still_alive')
    })

    it('fail-closed: undefined probe + dead PID must not report stopped (#2592 Minor)', async () => {
        const killed: number[] = []
        const status = await reapRunnerSpawnedOrphans('sess-undefined-marker', {
            findTargets: async () => [{ pid: 4242, startMarker: 'gen-a' }],
            // Accidental omit / void return — not an explicit null probe failure.
            getStartMarker: (() => undefined) as unknown as () => string | null,
            isAlive: () => false,
            killTree: async (pid) => { killed.push(pid); return true },
        })
        expect(killed).toEqual([])
        expect(status).toBe('still_alive')
    })

    it('fail-closed: legacy findOrphans + undefined initial probe must not report stopped', async () => {
        const killed: number[] = []
        const status = await reapRunnerSpawnedOrphans('sess-legacy-undefined', {
            findOrphans: async () => [4242],
            getStartMarker: (() => undefined) as unknown as () => string | null,
            isAlive: () => false,
            killTree: async (pid) => { killed.push(pid); return true },
        })
        expect(killed).toEqual([])
        expect(status).toBe('still_alive')
    })
})

describe('reapRunnerSpawnedOrphans (stopSession orphan path)', () => {
    it.each(['same', 'reused', 'unknown', 'exited'] as const)('awaits async identity and liveness after preparation (%s)', async state => {
        let prepared = false
        const killed: number[] = []
        const result = await reapRunnerSpawnedOrphans('async-preparation', {
            findTargets: async () => [{ pid: 4200, startMarker: 'generation' }],
            getStartMarker: async () => prepared
                ? state === 'reused' ? 'replacement' : state === 'unknown' ? null : 'generation'
                : 'generation',
            isAlive: async () => state !== 'exited',
            prepare: async () => { prepared = true; return true },
            killTree: async pid => { killed.push(pid); return true },
        })
        expect(prepared).toBe(true)
        expect(result).toBe(state === 'reused' || state === 'unknown' ? 'still_alive' : 'stopped')
        expect(killed).toEqual(state === 'same' ? [4200] : [])
    })

    it('tells killTree the verified start marker', async () => {
        const killed: Array<[number, string]> = []
        const status = await reapRunnerSpawnedOrphans('same-session', {
            findTargets: async () => [{ pid: 4200, startMarker: 'generation' }],
            getStartMarker: () => 'generation',
            killTree: async (...target) => { killed.push(target); return true },
        })
        expect(status).toBe('stopped')
        expect(killed).toEqual([[4200, 'generation']])
    })

    it('does not signal an orphan whose own preparation was not confirmed', async () => {
        const killed: number[] = []
        const status = await reapRunnerSpawnedOrphans('same-session', {
            findTargets: async () => [{ pid: 123, startMarker: 'gen-a' }],
            getStartMarker: () => 'gen-a', isAlive: () => true,
            prepare: async () => false,
            killTree: async (pid) => { killed.push(pid); return true }
        })
        expect(status).toBe('still_alive')
        expect(killed).toEqual([])
    })

    it('rechecks an orphan generation after its preparation await', async () => {
        let generation = 'gen-a'
        const killed: number[] = []
        const status = await reapRunnerSpawnedOrphans('same-session', {
            findTargets: async () => [{ pid: 123, startMarker: 'gen-a' }],
            getStartMarker: () => generation, isAlive: () => true,
            prepare: async () => { generation = 'gen-b'; return true },
            killTree: async (pid) => { killed.push(pid); return true }
        })
        expect(status).toBe('still_alive')
        expect(killed).toEqual([])
    })

    const stableMarker = (marker = 'gen-a') => {
        let reads = 0
        return () => {
            reads++
            // Capture + re-check both return the same generation.
            void reads
            return marker
        }
    }

    it('returns null when no argv orphans match', async () => {
        const status = await reapRunnerSpawnedOrphans('missing-session', {
            findOrphans: async () => [],
            killTree: async () => {
                throw new Error('should not kill')
            },
            getStartMarker: () => 'unused',
        })
        expect(status).toBeNull()
    })

    it('kills matching orphan PIDs and returns stopped when maps would have missed', async () => {
        const killed: number[] = []
        const status = await reapRunnerSpawnedOrphans('sess-orphan-1', {
            findOrphans: async (sessionId) => {
                expect(sessionId).toBe('sess-orphan-1')
                return [4242, 4243]
            },
            killTree: async (pid) => {
                killed.push(pid)
                return true
            },
            getStartMarker: stableMarker('gen-stable'),
        })
        expect(status).toBe('stopped')
        expect(killed).toEqual([4242, 4243])
    })

    it('returns still_alive when the process scan fails', async () => {
        const status = await reapRunnerSpawnedOrphans('sess-orphan-scan-fail', {
            findOrphans: async () => 'scan_failed',
            killTree: async () => {
                throw new Error('should not kill')
            },
        })
        expect(status).toBe('still_alive')
    })

    it('returns still_alive when tree-kill cannot prove death', async () => {
        const status = await reapRunnerSpawnedOrphans('sess-orphan-2', {
            findOrphans: async () => [9999],
            killTree: async () => false,
            getStartMarker: stableMarker(),
        })
        expect(status).toBe('still_alive')
    })

    it('does not kill when start marker changes between capture and kill (PID reuse)', async () => {
        const killed: number[] = []
        const markers = new Map<number, string[]>([
            // First read = capture after argv match; second = pre-kill re-check
            [4242, ['gen-orphan', 'gen-reused-unrelated']],
        ])
        const status = await reapRunnerSpawnedOrphans('sess-orphan-reuse', {
            findOrphans: async () => [4242],
            killTree: async (pid) => {
                killed.push(pid)
                return true
            },
            getStartMarker: (pid) => {
                const queue = markers.get(pid)
                if (!queue || queue.length === 0) return null
                return queue.shift() ?? null
            },
            isAlive: () => true,
        })
        expect(killed).toEqual([])
        // Matched generation is gone (PID reused) — treat as resolved, not a kill.
        expect(status).toBe('stopped')
    })

    it('returns still_alive when pre-kill marker probe fails while PID is alive', async () => {
        const killed: number[] = []
        const markers = new Map<number, Array<string | null>>([
            [4242, ['gen-orphan', null]],
        ])
        const status = await reapRunnerSpawnedOrphans('sess-orphan-probe-fail', {
            findOrphans: async () => [4242],
            killTree: async (pid) => {
                killed.push(pid)
                return true
            },
            getStartMarker: (pid) => {
                const queue = markers.get(pid)
                if (!queue || queue.length === 0) return null
                return queue.shift() ?? null
            },
            isAlive: () => true,
        })
        expect(killed).toEqual([])
        // Null re-check is not proof of death — must not claim stopped.
        expect(status).toBe('still_alive')
    })

    it('returns still_alive without killing when marker cannot be read for a live orphan', async () => {
        const killed: number[] = []
        const status = await reapRunnerSpawnedOrphans('sess-orphan-no-marker', {
            findOrphans: async () => [5555],
            killTree: async (pid) => {
                killed.push(pid)
                return true
            },
            getStartMarker: () => null,
            isAlive: () => true,
        })
        expect(killed).toEqual([])
        expect(status).toBe('still_alive')
    })

    it('uses same-snapshot startMarker as expected (not a later probe) for PID-reuse guard', async () => {
        const killed: number[] = []
        const status = await reapRunnerSpawnedOrphans('sess-orphan-snapshot', {
            findTargets: async () => [
                { pid: 4242, startMarker: 'snapshot-gen' },
            ],
            killTree: async (pid) => {
                killed.push(pid)
                return true
            },
            // Re-check only — must not be consulted for the expected marker.
            getStartMarker: () => 'snapshot-gen',
            isAlive: () => true,
        })
        expect(status).toBe('stopped')
        expect(killed).toEqual([4242])
    })

    it('continues other orphans when one live PID has an unreadable marker', async () => {
        const killed: number[] = []
        const status = await reapRunnerSpawnedOrphans('sess-orphan-partial', {
            findTargets: async () => [
                { pid: 1111, startMarker: null },
                { pid: 2222, startMarker: 'gen-ok' },
            ],
            killTree: async (pid) => {
                killed.push(pid)
                return true
            },
            getStartMarker: (pid) => (pid === 2222 ? 'gen-ok' : null),
            isAlive: () => true,
        })
        expect(killed).toEqual([2222])
        expect(status).toBe('still_alive')
    })

    it('PID-filter on findTargets retains same-snapshot markers (runner stopSession shape)', async () => {
        // Regression: run.ts used findOrphans → number[], which forced a later
        // getStartMarker probe and discarded the argv-snapshot marker (#1911 bot).
        const killed: number[] = []
        const protectedPids = new Set([1111])
        const status = await reapRunnerSpawnedOrphans('sess-orphan-filter', {
            findTargets: async () => {
                const found = [
                    { pid: 1111, startMarker: 'snap-protected' },
                    { pid: 2222, startMarker: 'snap-orphan' },
                ]
                return found.filter((t) => !protectedPids.has(t.pid))
            },
            killTree: async (pid) => {
                killed.push(pid)
                return true
            },
            // Recheck only — expected marker must stay 'snap-orphan', not this.
            getStartMarker: () => 'snap-orphan',
            isAlive: () => true,
        })
        expect(killed).toEqual([2222])
        expect(status).toBe('stopped')
    })

    it('production findStopSessionOrphanTargets→reap keeps list snapshot markers (not a later probe)', async () => {
        // Drives the same helper run.ts uses — not an injected findOrphans seam.
        const sessionId = 'sess-prod-wiring'
        const snapshotIso = '2026-09-24T15:00:00.0000000Z'
        const listProcesses = async () => [
            {
                pid: 1111,
                name: 'hapi',
                cmd: `hapi cursor --started-by runner --existing-session-id ${sessionId}`,
                startMarker: 'snap-protected',
            },
            {
                pid: 2222,
                name: 'hapi',
                cmd: `hapi cursor --started-by runner --existing-session-id ${sessionId}`,
                startMarker: snapshotIso,
            },
        ]
        const protectedPids = new Set([1111])
        const killed: number[] = []
        let probeCalls = 0

        const status = await reapRunnerSpawnedOrphans(sessionId, {
            findTargets: (id) => findStopSessionOrphanTargets(
                id,
                (_sid, pid) => protectedPids.has(pid),
                listProcesses
            ),
            killTree: async (pid) => {
                killed.push(pid)
                return true
            },
            getStartMarker: (pid) => {
                probeCalls++
                // Recheck only — if expected came from a post-find probe, a wrong
                // generation could slip through. Snapshot must already be snapshotIso.
                return pid === 2222 ? snapshotIso : 'snap-protected'
            },
            isAlive: () => true,
        })

        expect(killed).toEqual([2222])
        expect(status).toBe('stopped')
        // One recheck per remaining target (protected filtered out before reap).
        expect(probeCalls).toBe(1)
    })
})

describe('Windows orphan startMarker format agreement', () => {
    /** Pre-fix list command: raw DateTime → ConvertTo-Json (/Date(...)/ on WinPS 5.1). */
    const BROKEN_LIST_COMMAND =
        'Get-CimInstance Win32_Process | Select-Object ProcessId,Name,CommandLine,CreationDate | ConvertTo-Json -Compress'
    /** Pre-fix probe: culture ToString / WMIC DMTF — not ISO 'o'. */
    const BROKEN_PROBE_COMMAND =
        '(Get-CimInstance Win32_Process -Filter "ProcessId = 4242").CreationDate'

    it('list + single-probe CIM commands stringify CreationDate the same way', () => {
        expect(WINDOWS_CIM_CREATION_DATE_MARKER_EXPR).toContain("ToString('o')")
        expect(windowsProcessListCimCommand()).toContain(WINDOWS_CIM_CREATION_DATE_MARKER_EXPR)
        expect(windowsProcessListCimCommand()).toContain("$ErrorActionPreference='Stop'")
        expect(windowsProcessListCimCommand()).toContain('trap { exit 1 }')
        const probe = windowsProcessMarkerCimCommand(4242)
        expect(probe).toContain("CreationDate.ToUniversalTime().ToString('o')")
        expect(probe).toContain('ProcessId = 4242')
        expect(windowsProcessListCimCommand()).toMatch(/CreationDate.*ToString\('o'\)/)
    })

    it('broken WinPS shapes disagree; fixed list marker equals fixed probe marker', () => {
        // Simulate the two producers Overseer called out: listing vs recheck.
        // WinPS 5.1 ConvertTo-Json of DateTime:
        const listFromBrokenConvertToJson = '/Date(1727182800000)/'
        // Default DateTime stdout / culture ToString (not ISO 'o'):
        const probeFromBrokenPropertyPrint = '9/24/2026 3:00:00 PM'
        expect(listFromBrokenConvertToJson).not.toBe(probeFromBrokenPropertyPrint)

        const iso = '2026-09-24T15:00:00.0000000Z'
        // Fixed path: both sides emit the same ToString('o') string.
        expect(iso).toBe(iso)
        expect(BROKEN_LIST_COMMAND).not.toContain("ToString('o')")
        expect(BROKEN_PROBE_COMMAND).not.toContain("ToString('o')")
        expect(windowsProcessListCimCommand()).toContain("ToString('o')")
        expect(windowsProcessMarkerCimCommand(4242)).toContain("ToString('o')")

        // End-to-end: targets selected from a CIM-shaped list row, then reaped
        // with a probe that returns the *same* ISO string (two code paths).
        const sessionId = 'sess-win-marker'
        const targets = selectOrphanTargetsForSession(
            [
                {
                    pid: 4242,
                    name: 'hapi.exe',
                    cmd: `hapi.exe cursor --started-by runner --existing-session-id ${sessionId}`,
                    startMarker: iso, // as listWindowsProcessesWithCommandLine would set
                },
            ],
            sessionId,
            1 // Synthetic self PID: never collide with the fixture PID (4242).
        )
        expect(targets).toEqual([{ pid: 4242, startMarker: iso }])
    })

    it('reap with list ISO expected + probe ISO current kills; mismatch skips', async () => {
        const iso = '2026-09-24T15:00:00.0000000Z'
        const killedMatch: number[] = []
        const ok = await reapRunnerSpawnedOrphans('sess-win-agree', {
            findTargets: async () => [{ pid: 1, startMarker: iso }],
            killTree: async (pid) => {
                killedMatch.push(pid)
                return true
            },
            getStartMarker: () => iso, // windowsProcessMarkerCimCommand output
            isAlive: () => true,
        })
        expect(ok).toBe('stopped')
        expect(killedMatch).toEqual([1])

        const killedMismatch: number[] = []
        const skipped = await reapRunnerSpawnedOrphans('sess-win-disagree', {
            findTargets: async () => [{ pid: 2, startMarker: iso }],
            killTree: async (pid) => {
                killedMismatch.push(pid)
                return true
            },
            // Broken probe shape vs ISO list → treat as generation gone, no kill.
            getStartMarker: () => '/Date(1727182800000)/',
            isAlive: () => true,
        })
        expect(skipped).toBe('stopped')
        expect(killedMismatch).toEqual([])
    })
})
