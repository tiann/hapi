import { EventEmitter } from 'node:events'
import {
    chmodSync,
    existsSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
    buildJobRunCliArgs,
    formatJobLine,
    getDetachSupervisorCommand,
    jobCommand,
    launchDetachedJobRun,
    parseJobArgs,
    writeJobReadyError
} from '@/commands/job'
import * as projectPath from '@/projectPath'
import { DISCLAIM_RESPONSIBILITY_ENV } from '@/runtime/disclaimExec'
import * as responsibility from '@/runtime/responsibility'
import {
    SessionJobError,
    SESSION_JOB_GATE,
    exitCodeForSessionJobError,
    resolveSessionByPrefix,
    resolveSessionIdForJobCli
} from '@/modules/sessionJob/sessionJob'

describe('hapi job --help', () => {
    it('states when a job may be attached', async () => {
        const log = vi.spyOn(console, 'log').mockImplementation(() => {})
        try {
            await jobCommand.run({ args: ['job', '--help'], subcommand: 'job', commandArgs: ['--help'] })
            const help = log.mock.calls.flat().join(' ').replace(/\s+/g, ' ')
            expect(help).toContain(SESSION_JOB_GATE)
            expect(help).toMatch(/--detach/)
            expect(help).toMatch(/job attach/)
            expect(help).toMatch(/unexpected flag: --progress/)
        } finally {
            log.mockRestore()
        }
    })
})

describe('parseJobArgs', () => {
    it('parses set with long flags', () => {
        const parsed = parseJobArgs([
            'set',
            'abcd1234',
            'beets',
            '--label',
            'beets import',
            '--progress=fraction',
            '--remaining',
            '12',
            '--total',
            '100',
            '--unit=tracks'
        ])
        expect(parsed.action).toBe('set')
        expect(parsed.sessionIdPrefix).toBe('abcd1234')
        expect(parsed.jobKey).toBe('beets')
        expect(parsed.label).toBe('beets import')
        expect(parsed.progress).toBe('fraction')
        expect(parsed.remaining).toBe(12)
        expect(parsed.total).toBe(100)
        expect(parsed.unit).toBe('tracks')
    })

    it('parses run with command after --', () => {
        const parsed = parseJobArgs([
            'run',
            'sid',
            'drain',
            '--label=rsync',
            '--progress=unknown',
            '--why=total only known after the scan',
            '--heartbeat-sec=60',
            '--',
            'bash',
            '-c',
            'echo hi'
        ])
        expect(parsed.action).toBe('run')
        expect(parsed.label).toBe('rsync')
        expect(parsed.progress).toBe('unknown')
        expect(parsed.heartbeatSec).toBe(60)
        expect(parsed.command).toEqual(['bash', '-c', 'echo hi'])
    })

    it('requires --why when --progress is unknown', () => {
        expect(() => parseJobArgs([
            'run', 'sid', 'drain', '--label=rsync', '--progress=unknown', '--', 'true'
        ])).toThrow(/--why/)

        const parsed = parseJobArgs([
            'run',
            'sid',
            'drain',
            '--label=rsync',
            '--progress=unknown',
            '--why=file count only exists after the scan',
            '--',
            'true'
        ])
        expect(parsed.progressWhy).toBe('file count only exists after the scan')
    })

    it('rejects --why outside --progress unknown', () => {
        expect(() => parseJobArgs([
            'run', 'sid', 'k', '--label=x', '--progress=fraction', '--total=10', '--done=1',
            '--why=because', '--', 'true'
        ])).toThrow(/--why is only valid with --progress unknown/)
    })

    it('keeps the numeric-sleep diagnostic ahead of the --why requirement', () => {
        expect(() => parseJobArgs([
            'run', 'sid', 'wait', '--label', 'Wait', '--progress', 'unknown', '--', 'sleep', '300'
        ])).toThrow(/known-duration countdown/)
        expect(() => parseJobArgs([
            'run', 'sid', 'wait', '--label', 'Wait', '--progress', 'unknown',
            '--why', 'no total exists', '--', 'sleep', '300'
        ])).toThrow(/known-duration countdown/)
    })

    it('does not let a missing --why value swallow the next flag', () => {
        expect(() => parseJobArgs([
            'run', 'sid', 'k', '--label=scan', '--progress=unknown', '--why', '--detach', '--', './scan.sh'
        ])).toThrow(/--why requires a value/)

        const parsed = parseJobArgs([
            'run', 'sid', 'k', '--label=scan', '--progress=unknown',
            '--why=-50 items still pending', '--detach', '--', './scan.sh'
        ])
        expect(parsed.progressWhy).toBe('-50 items still pending')
        expect(parsed.detach).toBe(true)
    })

    it('parses run --detach and attach --pid', () => {
        const detached = parseJobArgs([
            'run',
            'sid',
            'drain',
            '--label=rsync',
            '--progress=unknown',
            '--why=total only known after the scan',
            '--detach',
            '--detach-log=/tmp/job.log',
            '--',
            'true'
        ])
        expect(detached.detach).toBe(true)
        expect(detached.detachLog).toBe('/tmp/job.log')

        const attached = parseJobArgs([
            'attach',
            'sid',
            'xfer',
            '--pid=4242',
            '--label=rsync',
            '--progress=unknown',
            '--why=total only known after the scan',
            '--started-at=1700000000000'
        ])
        expect(attached.action).toBe('attach')
        expect(attached.pid).toBe(4242)
        expect(attached.startedAt).toBe(1700000000000)
        expect(attached.progress).toBe('unknown')
    })

    it('buildJobRunCliArgs keeps workload --detach and label values intact', () => {
        const parsed = parseJobArgs([
            'run', 'sid', 'k', '--label', '--detach', '--progress=unknown', '--why=total only known after the scan',
            '--detach', '--', 'tool', '--detach', '--detach-log=keep'
        ])
        expect(buildJobRunCliArgs(parsed)).toEqual([
            'job', 'run', 'sid', 'k', '--label=--detach', '--progress=unknown', '--why=total only known after the scan',
            '--', 'tool', '--detach', '--detach-log=keep'
        ])
    })

    it('buildJobRunCliArgs round-trips a literal -- label via --flag=value', () => {
        const parsed = parseJobArgs([
            'run', 'sid', 'k', '--label=--', '--progress=unknown', '--why=total only known after the scan', '--unit=--',
            '--detail=--', '--wake-prompt=--', '--', 'true'
        ])
        expect(parsed.label).toBe('--')
        const rebuilt = buildJobRunCliArgs(parsed)
        expect(rebuilt).toContain('--label=--')
        expect(rebuilt).toContain('--unit=--')
        expect(rebuilt).toContain('--detail=--')
        expect(rebuilt).toContain('--wake-prompt=--')
        const child = parseJobArgs(rebuilt.slice(1))
        expect(child.label).toBe('--')
        expect(child.unit).toBe('--')
        expect(child.detail).toBe('--')
        expect(child.wakePrompt).toBe('--')
        expect(child.command).toEqual(['true'])
    })

    it('buildJobRunCliArgs omits derived until stamps and re-infers sleep', () => {
        const until = parseJobArgs([
            'run', 'sid', 'cd', '--label=countdown', '--progress=until', '--until=+5m',
            '--', 'sleep', '999'
        ])
        const rebuiltUntil = buildJobRunCliArgs(until)
        expect(rebuiltUntil.some((a) => a === '--progress=until' || a.startsWith('--progress='))).toBe(true)
        expect(rebuiltUntil.some((a) => a.startsWith('--until='))).toBe(true)
        expect(rebuiltUntil.some((a) => a === '--remaining' || a.startsWith('--remaining='))).toBe(false)
        expect(rebuiltUntil.some((a) => a === '--total' || a.startsWith('--total='))).toBe(false)
        // Round-trip parse must succeed (until forbids remaining/total).
        expect(() => parseJobArgs(rebuiltUntil.slice(1))).not.toThrow()

        const sleep = parseJobArgs([
            'run', 'sid', 'wait', '--label=wait', '--', 'sleep', '60'
        ])
        expect(sleep.durationMs).toBe(60_000)
        const rebuiltSleep = buildJobRunCliArgs(sleep)
        expect(rebuiltSleep).not.toContain('--progress')
        expect(rebuiltSleep).not.toContain('--until')
        expect(rebuiltSleep.slice(-2)).toEqual(['sleep', '60'])
        const child = parseJobArgs(rebuiltSleep.slice(1))
        expect(child.progress).toBe('until')
        expect(child.durationMs).toBe(60_000)
    })

    it('buildJobRunCliArgs carries --unit for until and inferred-sleep re-exec', () => {
        const until = parseJobArgs([
            'run', 'sid', 'cd', '--label=countdown', '--progress=until', '--until=+5m',
            '--unit=minutes', '--', 'sleep', '999'
        ])
        const rebuiltUntil = buildJobRunCliArgs(until)
        expect(rebuiltUntil).toEqual(expect.arrayContaining(['--unit=minutes']))

        const sleep = parseJobArgs([
            'run', 'sid', 'wait', '--label=wait', '--unit=s', '--', 'sleep', '60'
        ])
        const rebuiltSleep = buildJobRunCliArgs(sleep)
        expect(rebuiltSleep).toEqual(expect.arrayContaining(['--unit=s']))
    })

    it('rejects attach without --pid and detach-log without --detach', () => {
        expect(() => parseJobArgs([
            'attach',
            'sid',
            'xfer',
            '--label=x',
            '--progress=unknown'
        ])).toThrow(/requires --pid/)
        expect(() => parseJobArgs([
            'run',
            'sid',
            'drain',
            '--label=x',
            '--progress=unknown',
            '--why=total only known after the scan',
            '--detach-log=/tmp/x',
            '--',
            'true'
        ])).toThrow(/requires --detach/)
    })

    it('allows attach --help without requiring --pid', () => {
        const parsed = parseJobArgs(['attach', '--help'])
        expect(parsed.help).toBe(true)
        expect(parsed.action).toBe('attach')
        expect(parsed.pid).toBeUndefined()
    })

    it('parses wake-on-terminal flags', () => {
        const parsed = parseJobArgs([
            'run',
            'sid',
            'drain',
            '--label=rsync',
            '--progress=unknown',
            '--why=total only known after the scan',
            '--wake-on-terminal',
            '--wake-prompt=Next chunk',
            '--',
            'true'
        ])
        expect(parsed.wakeOnTerminal).toBe(true)
        expect(parsed.wakePrompt).toBe('Next chunk')
        expect(parsed.command).toEqual(['true'])
    })

    it('requires --progress on run/set and stamps until mode', () => {
        expect(() => parseJobArgs([
            'run',
            'sid',
            'drain',
            '--label=rsync',
            '--',
            'true'
        ])).toThrow(/requires --progress/)

        const until = parseJobArgs([
            'run',
            'sid',
            'dogfood',
            '--label=countdown',
            '--progress=until',
            '--until=2099-01-01T00:00:00.000Z',
            '--',
            'sleep',
            '1'
        ])
        expect(until.progress).toBe('until')
        expect(until.untilMs).toBe(Date.parse('2099-01-01T00:00:00.000Z'))
        expect(until.remaining).toBeGreaterThan(0)
        expect(until.total).toBe(until.remaining)
        expect(until.unit).toBe('s')
    })

    it('parses --wake-on-terminal and --wake-prompt on update (dogfood arm-later)', () => {
        const parsed = parseJobArgs([
            'update',
            'sid',
            'oos-llm-from-studio',
            '--done',
            '1',
            '--total',
            '2',
            '--wake-on-terminal',
            '--wake-prompt',
            'delete studio dupes'
        ])
        expect(parsed.action).toBe('update')
        expect(parsed.wakeOnTerminal).toBe(true)
        expect(parsed.wakePrompt).toBe('delete studio dupes')
        expect(parsed.done).toBe(1)
        expect(parsed.total).toBe(2)
    })

    it('rejects --wake-prompt without a value', () => {
        expect(() => parseJobArgs([
            'update',
            'sid',
            'k',
            '--wake-on-terminal',
            '--wake-prompt'
        ])).toThrow(/--wake-prompt requires a value/)
    })

    it('rejects bad status', () => {
        expect(() => parseJobArgs(['update', 's', 'k', '--status', 'nope'])).toThrow(SessionJobError)
    })

    it('parses --started-at for set', () => {
        const parsed = parseJobArgs([
            'set',
            'sid',
            'beets',
            '--label=beets',
            '--progress=unknown',
            '--why=total only known after the scan',
            '--started-at=1785304595000'
        ])
        expect(parsed.startedAt).toBe(1_785_304_595_000)
    })

    it('allows --started-at on until run and stamps full-window total', () => {
        const until = Date.now() + 48 * 3600 * 1000
        const windowStart = until - 48 * 3600 * 1000
        const parsed = parseJobArgs([
            'run',
            'sid',
            'dogfood',
            '--label=countdown',
            '--progress=until',
            `--until=${until}`,
            `--started-at=${windowStart}`,
            '--',
            'sleep',
            '999999'
        ])
        expect(parsed.startedAt).toBe(windowStart)
        expect(parsed.total).toBe(48 * 3600)
        expect(parsed.remaining).toBeLessThanOrEqual(parsed.total!)
        expect(parsed.remaining).toBeGreaterThan(47 * 3600)
    })

    it('rejects numeric sleep under --progress unknown', () => {
        expect(() => parseJobArgs([
            'run',
            'sid',
            'dogfood',
            '--label=countdown',
            '--progress=unknown',
            '--why=total only known after the scan',
            '--',
            'sleep',
            '150747'
        ])).toThrow(/--progress until/)
    })

    it('accepts relative deadlines and preserves explicit countdowns', () => {
        const before = Date.now()
        const parsed = parseJobArgs(['run', 'sid', 'wait', '--progress=until', '--until=+5m', '--', 'sleep', '60'])
        expect(parsed.untilMs).toBeGreaterThanOrEqual(before + 300_000)
        expect(parsed.untilMs).toBeLessThanOrEqual(Date.now() + 300_000)
        expect(parsed.total).toBe(300)
        expect(parsed.durationMs).toBeUndefined()
    })

    it.each([
        ['bash', '-c', 'sleep 60'],
        ['sleep', 'infinity'],
        ['sleep', '60', '--help'],
        ['sleep', '9007199254740992'],
    ])('requires an explicit mode for unsupported command %j', (...command) => {
        expect(() => parseJobArgs(['run', 'sid', 'wait', '--', ...command])).toThrow(/requires --progress/)
    })

    it('rejects unrepresentable inferred deadlines', () => {
        expect(() => parseJobArgs(['run', 'sid', 'wait', '--', 'sleep', '8640000000000']))
            .toThrow(/supported timestamp range/)
    })

    it('does not infer over explicit progress or count fields', () => {
        expect(() => parseJobArgs(['run', 'sid', 'wait', '--progress=until', '--', 'sleep', '60']))
            .toThrow(/requires --until/)
        expect(() => parseJobArgs(['run', 'sid', 'wait', '--done=1', '--total=2', '--', 'sleep', '60']))
            .toThrow(/derives remaining/)
        expect(() => parseJobArgs(['set', 'sid', 'wait'])).toThrow(/requires --progress/)
    })

    it('auto-infers until progress mode when running numeric sleep without explicit progress', () => {
        const parsed = parseJobArgs([
            'run',
            'sid',
            'wait',
            '--label=wait',
            '--',
            'sleep',
            '60'
        ])
        expect(parsed.progress).toBe('until')
        expect(parsed.remaining).toBe(60)
        expect(parsed.total).toBe(60)
        expect(parsed.unit).toBe('s')
        expect(parsed.durationMs).toBe(60_000)
        expect(parsed.untilMs).toBeUndefined()

        // Multi-argument sleep: sleep 5 60 -> 65s
        const multiParsed = parseJobArgs([
            'run',
            'sid',
            'wait',
            '--label=wait',
            '--',
            'sleep',
            '5',
            '60'
        ])
        expect(multiParsed.progress).toBe('until')
        expect(multiParsed.remaining).toBe(65)
        expect(multiParsed.total).toBe(65)
    })

    it('rejects --started-at on update', () => {
        expect(() => parseJobArgs([
            'update',
            'sid',
            'beets',
            '--started-at=1785304595000'
        ])).toThrow(/--started-at is only valid with job set/)
    })

    it('rejects --started-at on unknown run', () => {
        expect(() => parseJobArgs([
            'run',
            'sid',
            'k',
            '--label=x',
            '--progress=unknown',
            '--why=total only known after the scan',
            '--started-at=1785304595000',
            '--',
            'true'
        ])).toThrow(/only valid with --progress until/)
    })

    it('rejects --heartbeat-sec on non-run actions', () => {
        expect(() => parseJobArgs([
            'set',
            'sid',
            'beets',
            '--label=beets',
            '--progress=unknown',
            '--why=total only known after the scan',
            '--heartbeat-sec=300'
        ])).toThrow(/--heartbeat-sec is only valid with job run/)
        expect(() => parseJobArgs([
            'update',
            'sid',
            'beets',
            '--heartbeat-sec=60'
        ])).toThrow(/--heartbeat-sec is only valid with job run/)
    })

    it.each([
        ['list', ['list', 'sid', '--label=x'], /job list does not accept mutation flags/],
        ['clear+status', ['clear', 'sid', 'beets', '--status', 'completed'], /job clear only accepts --expected-run-id/],
        ['run+status', ['run', 'sid', 'beets', '--label=x', '--progress=unknown', '--why=total only known after the scan', '--status', 'completed', '--', 'true'], /--status is not valid with job run/],
        ['clear+cmd', ['clear', 'sid', 'beets', '--', 'rm', '-rf', '/'], /-- <cmd> is only valid with job run/]
    ] as const)('rejects unsupported flags for %s', (_name, argv, pattern) => {
        expect(() => parseJobArgs([...argv])).toThrow(pattern)
    })

    it('parses --clear-remaining as null for update patches', () => {
        const parsed = parseJobArgs([
            'update',
            'sid',
            'beets',
            '--clear-remaining',
            '--done',
            '3',
            '--total',
            '10'
        ])
        expect(parsed.remaining).toBeNull()
        expect(parsed.done).toBe(3)
        expect(parsed.total).toBe(10)
    })

    it('parses --run-id on set and --expected-run-id on update/clear', () => {
        const setParsed = parseJobArgs([
            'set',
            'sid',
            'beets',
            '--label=beets',
            '--progress=unknown',
            '--why=total only known after the scan',
            '--run-id=11111111-1111-1111-1111-111111111111'
        ])
        expect(setParsed.runId).toBe('11111111-1111-1111-1111-111111111111')

        const updateParsed = parseJobArgs([
            'update',
            'sid',
            'beets',
            '--remaining=9',
            '--expected-run-id=11111111-1111-1111-1111-111111111111'
        ])
        expect(updateParsed.expectedRunId).toBe('11111111-1111-1111-1111-111111111111')

        const clearParsed = parseJobArgs([
            'clear',
            'sid',
            'beets',
            '--expected-run-id=11111111-1111-1111-1111-111111111111'
        ])
        expect(clearParsed.expectedRunId).toBe('11111111-1111-1111-1111-111111111111')
    })

    it('rejects --run-id on update and --expected-run-id on set', () => {
        expect(() => parseJobArgs([
            'update',
            'sid',
            'beets',
            '--run-id=11111111-1111-1111-1111-111111111111'
        ])).toThrow(/--run-id is only valid with job set/)
        expect(() => parseJobArgs([
            'set',
            'sid',
            'beets',
            '--label=beets',
            '--progress=unknown',
            '--why=total only known after the scan',
            '--expected-run-id=11111111-1111-1111-1111-111111111111'
        ])).toThrow(/--expected-run-id is only valid with job update or clear/)
    })
})

describe('resolveSessionByPrefix', () => {
    const sessions = [
        { id: 'aaaaaaaa-1111-1111-1111-111111111111' },
        { id: 'bbbbbbbb-2222-2222-2222-222222222222' },
        { id: 'bbbbcccc-3333-3333-3333-333333333333' }
    ]

    it('matches exact id', () => {
        expect(resolveSessionByPrefix(sessions, sessions[0]!.id).id).toBe(sessions[0]!.id)
    })

    it('matches unique prefix', () => {
        expect(resolveSessionByPrefix(sessions, 'aaaa').id).toBe(sessions[0]!.id)
    })

    it('errors on ambiguous prefix', () => {
        expect(() => resolveSessionByPrefix(sessions, 'bbbb')).toThrow(/matches 2 sessions/)
    })

    it('errors on no match', () => {
        expect(() => resolveSessionByPrefix(sessions, 'zzzz')).toThrow(/no session matching/)
    })
})

describe('resolveSessionIdForJobCli', () => {
    it('passes a full UUID through when missing from the session list', () => {
        const deleted = 'cccccccc-4444-4444-4444-444444444444'
        expect(resolveSessionIdForJobCli([], deleted)).toBe(deleted)
    })

    it('still errors for a non-uuid prefix with no list match', () => {
        expect(() => resolveSessionIdForJobCli([], 'deadbeef')).toThrow(/no session matching/)
    })
})

describe('exitCodeForSessionJobError', () => {
    it('maps codes', () => {
        expect(exitCodeForSessionJobError(new SessionJobError('bad_args', 'x'))).toBe(2)
        expect(exitCodeForSessionJobError(new SessionJobError('auth_failed', 'x'))).toBe(3)
        expect(exitCodeForSessionJobError(new SessionJobError('not_found', 'x'))).toBe(4)
        expect(exitCodeForSessionJobError(new SessionJobError('ambiguous', 'x'))).toBe(5)
        expect(exitCodeForSessionJobError(new SessionJobError('request_failed', 'x'))).toBe(1)
    })
})

describe('formatJobLine stale flag', () => {
    it('marks jobs the hub lists as stale', () => {
        const job = { key: 'beets', label: 'import', status: 'running' }
        expect(formatJobLine({ ...job, stale: true })).toBe('beets · import · running · stale')
        expect(formatJobLine({ ...job, stale: false })).toBe('beets · import · running')
        expect(formatJobLine(job)).toBe('beets · import · running')
    })
})

describe('formatJobLine terminal sanitization', () => {
    it('strips ANSI/OSC and C0 controls from job text fields', () => {
        const line = formatJobLine({
            key: 'beets\u0007',
            label: '\u001b[31mimport\u001b[0m',
            status: 'running',
            unit: 'tracks\u001b]8;;http://evil\u0007',
            detail: 'phase\u001b]52;c;QUFB\u0007done\u009devil\u009c',
            runId: 'run-\u001b[1mid\u001b[0m',
            remaining: 3,
            heartbeatAt: Date.now() - 5_000,
            startedAt: Date.now() - 60_000
        }, { includeTiming: true })
        expect(line).not.toMatch(/\u001b/)
        expect(line).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/)
        expect(line).toContain('beets')
        expect(line).toContain('import')
        expect(line).toContain('3 tracks left')
        expect(line).toContain('phase')
        expect(line).toContain('done')
        expect(line).toContain('runId run-id')
        expect(line).not.toMatch(/http:\/\/evil/)
        expect(line).not.toMatch(/QUFB/)
    })
})

describe('detach supervisor launch', () => {
    function mockChild() {
        const ee = new EventEmitter()
        return Object.assign(ee, {
            pid: 4242,
            exitCode: null as number | null,
            signalCode: null as NodeJS.Signals | null,
            unref() { /* noop */ }
        })
    }

    it('getDetachSupervisorCommand uses process.execPath when compiled', () => {
        const spy = vi.spyOn(projectPath, 'isBunCompiled').mockReturnValue(true)
        try {
            const cmd = getDetachSupervisorCommand(['job', 'run', 'sid', 'k'])
            expect(cmd.command).toBe(process.execPath)
            expect(cmd.args).toEqual(['job', 'run', 'sid', 'k'])
        } finally {
            spy.mockRestore()
        }
    })

    it('requests macOS responsibility disclaim for the detached supervisor when allowed', async () => {
        const child = mockChild()
        const canDisclaim = vi.spyOn(responsibility, 'canDisclaimForChildren').mockReturnValue(true)
        const platformDesc = Object.getOwnPropertyDescriptor(process, 'platform')
        Object.defineProperty(process, 'platform', { value: 'darwin' })
        let spawnedEnv: NodeJS.ProcessEnv | undefined
        try {
            await expect(launchDetachedJobRun({
                jobKey: 'k',
                cliArgs: ['job', 'run', 'sid', 'k', '--label=x', '--', 'true'],
                spawnImpl: ((_cmd: string, _args: readonly string[], opts: { env?: NodeJS.ProcessEnv }) => {
                    spawnedEnv = opts.env
                    child.exitCode = 1
                    return child
                }) as never,
                nowImpl: () => 0,
                sleepImpl: async () => { /* noop */ }
            })).rejects.toThrow(/exited/)
            expect(spawnedEnv?.[DISCLAIM_RESPONSIBILITY_ENV]).toBe(String(process.pid))
        } finally {
            canDisclaim.mockRestore()
            if (platformDesc) {
                Object.defineProperty(process, 'platform', platformDesc)
            }
        }
    })

    it('reports signalCode as killed, not as a registration timeout', async () => {
        const child = mockChild()
        let clock = 0
        await expect(launchDetachedJobRun({
            jobKey: 'k',
            cliArgs: ['job', 'run', 'sid', 'k', '--label=x', '--', 'true'],
            spawnImpl: (() => child) as never,
            nowImpl: () => clock,
            sleepImpl: async () => {
                child.signalCode = 'SIGTERM'
                clock += 100
            }
        })).rejects.toThrow(/killed by SIGTERM/)
    })

    it('does not exit 0 on a stale registered ready file after supervisor exit', async () => {
        const child = mockChild()
        let readyPath = ''
        await expect(launchDetachedJobRun({
            jobKey: 'k',
            cliArgs: ['job', 'run', 'sid', 'k', '--label=x', '--', 'true'],
            spawnImpl: ((_cmd: string, _args: readonly string[], opts: { env?: NodeJS.ProcessEnv }) => {
                readyPath = String(opts.env?.HAPI_JOB_READY_FILE ?? '')
                writeFileSync(readyPath, 'registered key=k runId=r session=s\n', { mode: 0o600 })
                child.exitCode = 1
                return child
            }) as never,
            nowImpl: () => 0,
            sleepImpl: async () => { /* noop */ }
        })).rejects.toThrow(/exited after writing registered|exited 1 before registering/)
    })

    it('keeps the cleanup-failed marker when the supervisor writes its ready error', () => {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-job-ready-'))
        const ready = join(dir, 'ready')
        try {
            writeFileSync(ready, 'cleanup-failed cancelled: hub down\n', { mode: 0o600 })
            writeJobReadyError(ready, 'cancelled before start')
            const text = readFileSync(ready, 'utf8')
            expect(text.startsWith('error cancelled before start\n')).toBe(true)
            expect(text).toContain('cleanup-failed cancelled: hub down')
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('warns the key may still show running when the ready error follows a failed cleanup', async () => {
        const child = mockChild()
        await expect(launchDetachedJobRun({
            jobKey: 'k',
            cliArgs: ['job', 'run', 'sid', 'k', '--label=x', '--', 'true'],
            spawnImpl: ((_cmd: string, _args: readonly string[], opts: { env?: NodeJS.ProcessEnv }) => {
                const readyPath = String(opts.env?.HAPI_JOB_READY_FILE ?? '')
                writeFileSync(readyPath, 'cleanup-failed cancelled: hub down\n', { mode: 0o600 })
                writeJobReadyError(readyPath, 'cancelled before start')
                child.exitCode = 1
                return child
            }) as never,
            nowImpl: () => 0,
            sleepImpl: async () => { /* noop */ }
        })).rejects.toThrow(/cancelled before start; job k may still show running/)
    })

    it('refuses a symlink detach-log path on POSIX', async () => {
        if (process.platform === 'win32') return
        const dir = mkdtempSync(join(tmpdir(), 'hapi-job-log-symlink-'))
        const target = join(dir, 'real.log')
        const link = join(dir, 'link.log')
        writeFileSync(target, '', { mode: 0o600 })
        chmodSync(target, 0o600)
        symlinkSync(target, link)
        const child = mockChild()
        try {
            await expect(launchDetachedJobRun({
                jobKey: 'k',
                detachLog: link,
                cliArgs: ['job', 'run', 'sid', 'k', '--label=x', '--', 'true'],
                spawnImpl: (() => child) as never,
                nowImpl: () => 0,
                sleepImpl: async () => { /* unused */ }
            })).rejects.toThrow(/symlink/)
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('refuses a FIFO detach-log path without blocking on POSIX', async () => {
        if (process.platform === 'win32') return
        const { spawnSync } = await import('node:child_process')
        const dir = mkdtempSync(join(tmpdir(), 'hapi-job-log-fifo-'))
        const fifo = join(dir, 'pipe.log')
        const mkfifo = spawnSync('mkfifo', [fifo], { encoding: 'utf8' })
        if (mkfifo.status !== 0) {
            rmSync(dir, { recursive: true, force: true })
            return
        }
        const child = mockChild()
        try {
            await expect(launchDetachedJobRun({
                jobKey: 'k',
                detachLog: fifo,
                cliArgs: ['job', 'run', 'sid', 'k', '--label=x', '--', 'true'],
                spawnImpl: (() => child) as never,
                nowImpl: () => 0,
                sleepImpl: async () => { /* unused */ }
            })).rejects.toThrow(/FIFO|not a regular file/)
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('cancels the detached supervisor when the launcher is interrupted', async () => {
        const child = mockChild()
        let cancelPath = ''
        let clock = 0
        let sawCancel = false
        await expect(launchDetachedJobRun({
            jobKey: 'k',
            cliArgs: ['job', 'run', 'sid', 'k', '--label=x', '--', 'true'],
            spawnImpl: ((
                _cmd: string,
                _args: readonly string[],
                opts: { env?: NodeJS.ProcessEnv }
            ) => {
                cancelPath = String(opts.env?.HAPI_JOB_CANCEL_FILE ?? '')
                return child
            }) as never,
            nowImpl: () => clock,
            sleepImpl: async () => {
                if (!sawCancel) {
                    process.emit('SIGINT')
                }
                if (cancelPath && existsSync(cancelPath)) {
                    const text = readFileSync(cancelPath, 'utf8')
                    if (text.includes('cancel')) {
                        sawCancel = true
                        child.exitCode = 1
                    }
                }
                clock += 200
            }
        })).rejects.toThrow(/launcher interrupted|cancel/)
        expect(sawCancel).toBe(true)
    })

    it('cancels via handshake file on register timeout and observes exit', async () => {
        const child = mockChild()
        let cancelPath = ''
        let clock = 0
        let sawCancel = false
        await expect(launchDetachedJobRun({
            jobKey: 'k',
            cliArgs: ['job', 'run', 'sid', 'k', '--label=x', '--', 'true'],
            spawnImpl: ((
                _cmd: string,
                _args: readonly string[],
                opts: { env?: NodeJS.ProcessEnv }
            ) => {
                cancelPath = String(opts.env?.HAPI_JOB_CANCEL_FILE ?? '')
                return child
            }) as never,
            nowImpl: () => clock,
            sleepImpl: async () => {
                if (clock < 60_000) {
                    clock = 60_001
                    return
                }
                if (cancelPath && existsSync(cancelPath)) {
                    const text = readFileSync(cancelPath, 'utf8')
                    if (text.includes('cancel')) {
                        sawCancel = true
                        child.exitCode = 1
                    }
                }
                clock += 200
            }
        })).rejects.toThrow(/cancel requested|timed out waiting/)
        expect(sawCancel).toBe(true)
    })
})
