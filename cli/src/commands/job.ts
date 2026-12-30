import chalk from 'chalk'
import { spawn as spawnProcess } from 'node:child_process'
import {
    chmodSync,
    closeSync,
    constants as fsConstants,
    fstatSync,
    mkdtempSync,
    openSync,
    readFileSync,
    rmSync,
    unlinkSync,
    writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initializeToken } from '@/ui/tokenInit'
import { isBunCompiled } from '@/projectPath'
import {
    DISCLAIM_RESPONSIBILITY_ENV,
    shouldDisclaimResponsibility
} from '@/runtime/disclaimExec'
import { canDisclaimForChildren } from '@/runtime/responsibility'
import { getHappyCliCommand } from '@/utils/spawnHappyCLI'
import type { AttachedJobPatch, AttachedJobUpsert } from '@hapi/protocol'
import {
    SessionJobError,
    SESSION_JOB_GATE,
    SESSION_JOB_REMAINING_ZERO_HINT,
    SESSION_JOB_SET_STALE_WARNING,
    clearSessionJob,
    exitCodeForSessionJobError,
    formatSessionJobNotFoundHint,
    listSessionJobs,
    setSessionJob,
    updateSessionJob
} from '@/modules/sessionJob/sessionJob'
import { formatJobLine } from '@/modules/sessionJob/formatJobLine'
import { attachSessionJob } from '@/modules/sessionJob/attachSessionJob'
import { runSessionJob, stripJobHandshakeEnv } from '@/modules/sessionJob/runSessionJob'
import {
    assertCreateProgressMode,
    assertNumericSleepUsesUntil,
    computeNumericSleepSeconds,
    type JobProgressMode,
    parseUntilTimestamp,
    stampUntilProgress
} from '@/modules/sessionJob/jobProgressMode'
import type { CommandDefinition } from './types'

export { formatJobLine, terminalText } from '@/modules/sessionJob/formatJobLine'

export type ParsedJobArgs = {
    help: boolean
    action?: 'set' | 'update' | 'clear' | 'list' | 'run' | 'attach'
    sessionIdPrefix?: string
    jobKey?: string
    label?: string
    status?: 'running' | 'completed' | 'failed'
    progress?: JobProgressMode
    /** Required with --progress unknown: why the total cannot be known up front. */
    progressWhy?: string
    untilMs?: number
    /** Inferred sleep duration; the supervisor anchors it after preflight. */
    durationMs?: number
    done?: number | null
    total?: number | null
    remaining?: number | null
    unit?: string | null
    detail?: string | null
    startedAt?: number
    heartbeatSec?: number
    runId?: string
    expectedRunId?: string
    wakeOnTerminal?: boolean
    wakePrompt?: string
    command?: string[]
    /** Positive PID for `job attach`. */
    pid?: number
    /**
     * `job run --detach`: parent exits 0 only after hub registration succeeds;
     * supervisor continues in a detached child. Prefer this over `nohup job run &`
     * (shell exit 0 only means the fork happened).
     */
    detach?: boolean
    /** Optional log path for detached supervisor stdout/stderr. */
    detachLog?: string
}

function showHelp(): void {
    console.log(`
${chalk.bold('hapi job')} - Attach long-running work to a HAPI session (tiann/hapi#1404)

${chalk.bold('When to use:')}
  ${SESSION_JOB_GATE.replaceAll('. ', '.\n  ')}
  Not thinking progress or in-agent background tools.

${chalk.bold('Agent contract:')}
  Prefer ${chalk.bold('hapi job run')} — it heartbeats for you and marks completed/failed on exit.
  An idle agent cannot heartbeat; set-once jobs go amber after ~15m.
  ${chalk.bold('run/set require --progress')} unknown|fraction|until, except inferred numeric sleep countdowns.
  unknown → indeterminate stripes (no counts). fraction → remaining+total or done+total.
  ${chalk.bold('--progress unknown also requires --why')} "<why the total is unknowable up front>". Say it before you start.
  until → --until <ISO|epoch|duration (+5m, 300s)>; remaining/total derived (job run heartbeats re-stamp remaining).
  Fraction without a continuous updater freezes under heartbeats — keep
  ${chalk.bold('job update')}ing done/remaining (or use --progress unknown).
  Numeric ${chalk.bold('sleep N')} automatically infers ${chalk.bold('--progress until')} (supports multi-operand sleep N M).
  Never invent a fake percent.
  Do not wrap hapi-restart-hub / stack-switch in job run (hub down → zombie running meter).

${chalk.bold('Usage:')}
  hapi job run <session> <job-key> --label <text> --progress unknown|fraction|until [--why <text>] […] [--detach [--detach-log <path>]] -- <cmd>…
  hapi job attach <session> <job-key> --pid <pid> --label <text> --progress unknown|fraction|until [--why <text>] […]
  hapi job set <session> <job-key> --label <text> --progress unknown|fraction|until [--why <text>] […]
  hapi job update <session> <job-key> [--expected-run-id UUID] [--remaining N] [--done N] [--total N] [--status running|completed|failed] [--wake-on-terminal] [--wake-prompt <text>] [--detail ...]
                       [--clear-remaining|--clear-done|--clear-total|--clear-unit|--clear-detail]
  hapi job clear <session> <job-key> [--expected-run-id UUID]
  hapi job list <session>

${chalk.bold('Detached supervisor (agent shells):')}
  ${chalk.bold('job run')} IS the long-lived supervisor — do not wrap it in ${chalk.bold('nohup … &')}
  and trust the shell exit code (that only means the fork succeeded). Prefer:
    hapi job run … --detach --detach-log /tmp/job.log -- <cmd>…
  Parent exits 0 only after the hub meter is registered; supervisor keeps heartbeating.
  If you must background by hand: ${chalk.bold('setsid')} hapi job run … >log 2>&1 < /dev/null & disown
  then verify with ${chalk.bold('hapi job list')} (empty list = never registered).
  If you see ${chalk.bold('unexpected flag: --progress')}, your CLI predates progress modes —
  upgrade past tiann/hapi#1424 (do not keep using a stale /opt binary against new docs).

${chalk.bold('Wake on terminal (tiann/hapi#1489, default off):')}
  --wake-on-terminal   When the job hits completed/failed, hub resumes the owning
                       session and posts a prompt so an idle agent can continue.
  --wake-prompt TEXT   Optional prescription appended to the wake message.
  Use when your follow-up is needed, e.g. continue batches, check in at a deadline, verify artifacts, diagnose/retry failures.
  Keep meter-only when the terminal state needs no action from you.
  Write an actionable --wake-prompt; hub drops wakes while the session is thinking.

${chalk.bold('Progress UI (--progress):')}
  unknown             → "running · 2h" + subtle indeterminate striped bar (no %)
  --why TEXT          → required with unknown: one line on why no total exists yet
                        (if a total is derivable, fraction is the honest mode)
  fraction            → remaining+total or done+total → fill bar
  until               → determinate countdown from --until (unit s)
  elapsed always from startedAt (wall clock) — never an ETA field
  --clear-remaining   → drop leftover meter so done/total can take over (PATCH null)

${chalk.bold('startedAt / elapsed:')}
  Prefer ${chalk.bold('update')} for heartbeats/progress so the clock is never wiped.
  PATCH rejects startedAt. PUT/set without --started-at keeps the existing clock.
  Late attach or wrong clock: ${chalk.bold('set --started-at <epoch-ms>')} (explicit PUT),
  or clear then set with --started-at (works on older hubs that ignored PUT corrections).
  Mid-window countdown re-attach: ${chalk.bold('run --progress until --until … --started-at <window-start-ms>')}
  so heartbeat total stays until−start (not "time left from this restart").
  Manual babysitter wrappers: mint one UUID per run (${chalk.bold('set --run-id <uuid>')}),
  then pass the same value on every heartbeat (${chalk.bold('update --expected-run-id <uuid>')})
  and on clear (${chalk.bold('clear --expected-run-id <uuid>')}) so a key-reuse cannot
  steal the older wrapper's PATCHes or DELETE the newer run.

${chalk.bold('Notes:')}
  Hub-persisted. Prefer "$HAPI_SESSION_ID" when it matches the operator chat row
  (/sessions/<id> in the web URL). Remote Cursor runner may export a worker-row id —
  pass that URL uuid explicitly (see docs/guide/session-jobs.md).
  Needs a hub/CLI that includes the job subcommand (soup / feat build — not every npm release).
  Job key: 1-128 chars, alnum / . _ -
  Session lookup prefers exact id; prefix scan is the 500 most-recently-updated sessions.
  Docs: docs/guide/session-jobs.md

${chalk.bold('Env:')}
  HAPI_API_URL / CLI_API_TOKEN (or ~/.hapi/settings.json via \`hapi auth login\`)
`)
}

function parseOptionalNumber(flag: string, value: string | undefined): number {
    if (value === undefined) {
        throw new SessionJobError('bad_args', `${flag} requires a number`)
    }
    const n = Number(value)
    if (!Number.isFinite(n)) {
        throw new SessionJobError('bad_args', `${flag} must be a number`)
    }
    return n
}

export function parseJobArgs(args: string[]): ParsedJobArgs {
    const result: ParsedJobArgs = { help: false }
    const dashDash = args.indexOf('--')
    const flagArgs = dashDash >= 0 ? args.slice(0, dashDash) : args
    if (dashDash >= 0) {
        result.command = args.slice(dashDash + 1)
    }

    for (let i = 0; i < flagArgs.length; i++) {
        const arg = flagArgs[i]!
        if (arg === '--help' || arg === '-h') {
            result.help = true
            continue
        }
        if (arg === '--label') {
            result.label = flagArgs[++i]
            if (!result.label) throw new SessionJobError('bad_args', '--label requires a value')
            continue
        }
        if (arg.startsWith('--label=')) {
            result.label = arg.slice('--label='.length)
            continue
        }
        if (arg === '--status') {
            const value = flagArgs[++i]
            if (value !== 'running' && value !== 'completed' && value !== 'failed') {
                throw new SessionJobError('bad_args', '--status must be running|completed|failed')
            }
            result.status = value
            continue
        }
        if (arg.startsWith('--status=')) {
            const value = arg.slice('--status='.length)
            if (value !== 'running' && value !== 'completed' && value !== 'failed') {
                throw new SessionJobError('bad_args', '--status must be running|completed|failed')
            }
            result.status = value
            continue
        }
        if (arg === '--done') {
            result.done = parseOptionalNumber('--done', flagArgs[++i])
            continue
        }
        if (arg.startsWith('--done=')) {
            result.done = parseOptionalNumber('--done', arg.slice('--done='.length))
            continue
        }
        if (arg === '--total') {
            result.total = parseOptionalNumber('--total', flagArgs[++i])
            continue
        }
        if (arg.startsWith('--total=')) {
            result.total = parseOptionalNumber('--total', arg.slice('--total='.length))
            continue
        }
        if (arg === '--remaining') {
            result.remaining = parseOptionalNumber('--remaining', flagArgs[++i])
            continue
        }
        if (arg.startsWith('--remaining=')) {
            result.remaining = parseOptionalNumber('--remaining', arg.slice('--remaining='.length))
            continue
        }
        if (arg === '--unit') {
            result.unit = flagArgs[++i]
            if (!result.unit) throw new SessionJobError('bad_args', '--unit requires a value')
            continue
        }
        if (arg.startsWith('--unit=')) {
            result.unit = arg.slice('--unit='.length)
            continue
        }
        if (arg === '--detail') {
            result.detail = flagArgs[++i]
            if (result.detail === undefined) throw new SessionJobError('bad_args', '--detail requires a value')
            continue
        }
        if (arg.startsWith('--detail=')) {
            result.detail = arg.slice('--detail='.length)
            continue
        }
        if (arg === '--heartbeat-sec') {
            result.heartbeatSec = parseOptionalNumber('--heartbeat-sec', flagArgs[++i])
            continue
        }
        if (arg.startsWith('--heartbeat-sec=')) {
            result.heartbeatSec = parseOptionalNumber('--heartbeat-sec', arg.slice('--heartbeat-sec='.length))
            continue
        }
        if (arg === '--started-at') {
            result.startedAt = parseOptionalNumber('--started-at', flagArgs[++i])
            continue
        }
        if (arg.startsWith('--started-at=')) {
            result.startedAt = parseOptionalNumber('--started-at', arg.slice('--started-at='.length))
            continue
        }
        if (arg === '--clear-remaining') {
            result.remaining = null
            continue
        }
        if (arg === '--clear-done') {
            result.done = null
            continue
        }
        if (arg === '--clear-total') {
            result.total = null
            continue
        }
        if (arg === '--clear-unit') {
            result.unit = null
            continue
        }
        if (arg === '--clear-detail') {
            result.detail = null
            continue
        }
        if (arg === '--run-id') {
            result.runId = flagArgs[++i]
            if (!result.runId) throw new SessionJobError('bad_args', '--run-id requires a value')
            continue
        }
        if (arg.startsWith('--run-id=')) {
            result.runId = arg.slice('--run-id='.length)
            if (!result.runId) throw new SessionJobError('bad_args', '--run-id requires a value')
            continue
        }
        if (arg === '--expected-run-id') {
            result.expectedRunId = flagArgs[++i]
            if (!result.expectedRunId) {
                throw new SessionJobError('bad_args', '--expected-run-id requires a value')
            }
            continue
        }
        if (arg.startsWith('--expected-run-id=')) {
            result.expectedRunId = arg.slice('--expected-run-id='.length)
            if (!result.expectedRunId) {
                throw new SessionJobError('bad_args', '--expected-run-id requires a value')
            }
            continue
        }
        if (arg === '--wake-on-terminal') {
            result.wakeOnTerminal = true
            continue
        }
        if (arg === '--wake-prompt') {
            result.wakePrompt = flagArgs[++i]
            if (result.wakePrompt === undefined) {
                throw new SessionJobError('bad_args', '--wake-prompt requires a value')
            }
            continue
        }
        if (arg.startsWith('--wake-prompt=')) {
            result.wakePrompt = arg.slice('--wake-prompt='.length)
            continue
        }
        if (arg === '--progress') {
            const value = flagArgs[++i]
            if (value !== 'unknown' && value !== 'fraction' && value !== 'until') {
                throw new SessionJobError('bad_args', '--progress must be unknown|fraction|until')
            }
            result.progress = value
            continue
        }
        if (arg.startsWith('--progress=')) {
            const value = arg.slice('--progress='.length)
            if (value !== 'unknown' && value !== 'fraction' && value !== 'until') {
                throw new SessionJobError('bad_args', '--progress must be unknown|fraction|until')
            }
            result.progress = value
            continue
        }
        if (arg === '--why') {
            const value = flagArgs[++i]
            // An option-like token is a missing value, not a reason: `--why --detach`
            // must not swallow the flag and silently change how the job launches.
            if (value === undefined || value.startsWith('-')) {
                throw new SessionJobError(
                    'bad_args',
                    '--why requires a value (use --why="<reason>" when the text itself starts with a dash)'
                )
            }
            result.progressWhy = value
            continue
        }
        if (arg.startsWith('--why=')) {
            result.progressWhy = arg.slice('--why='.length)
            continue
        }
        if (arg === '--until') {
            const value = flagArgs[++i]
            if (value === undefined) {
                throw new SessionJobError('bad_args', '--until requires a value')
            }
            result.untilMs = parseUntilTimestamp(value)
            continue
        }
        if (arg.startsWith('--until=')) {
            result.untilMs = parseUntilTimestamp(arg.slice('--until='.length))
            continue
        }
        if (arg === '--detach') {
            result.detach = true
            continue
        }
        if (arg === '--detach-log') {
            result.detachLog = flagArgs[++i]
            if (!result.detachLog) {
                throw new SessionJobError('bad_args', '--detach-log requires a path')
            }
            continue
        }
        if (arg.startsWith('--detach-log=')) {
            result.detachLog = arg.slice('--detach-log='.length)
            if (!result.detachLog) {
                throw new SessionJobError('bad_args', '--detach-log requires a path')
            }
            continue
        }
        if (arg === '--pid') {
            result.pid = parseOptionalNumber('--pid', flagArgs[++i])
            continue
        }
        if (arg.startsWith('--pid=')) {
            result.pid = parseOptionalNumber('--pid', arg.slice('--pid='.length))
            continue
        }
        if (arg.startsWith('-')) {
            throw new SessionJobError('bad_args', `unexpected flag: ${arg}`)
        }
        if (!result.action) {
            if (
                arg !== 'set'
                && arg !== 'update'
                && arg !== 'clear'
                && arg !== 'list'
                && arg !== 'run'
                && arg !== 'attach'
            ) {
                throw new SessionJobError(
                    'bad_args',
                    `unknown action '${arg}' (set|update|clear|list|run|attach)`
                )
            }
            result.action = arg
            continue
        }
        if (!result.sessionIdPrefix) {
            result.sessionIdPrefix = arg
            continue
        }
        if (!result.jobKey && result.action !== 'list') {
            result.jobKey = arg
            continue
        }
        throw new SessionJobError('bad_args', `unexpected arg: ${arg}`)
    }

    if (result.startedAt !== undefined && result.action !== undefined) {
        if (result.action === 'set' || result.action === 'attach') {
            // ok — late attach / correct historical clock
        } else if (result.action === 'run' && result.progress === 'until') {
            // ok — mid-window countdown: heartbeats keep total = until - startedAt
        } else if (result.action === 'run') {
            throw new SessionJobError(
                'bad_args',
                '--started-at on job run is only valid with --progress until '
                + '(pass the window start so total stays honest across re-attach)'
            )
        } else {
            throw new SessionJobError(
                'bad_args',
                '--started-at is only valid with job set|attach, or job run --progress until'
            )
        }
    }

    if (
        result.heartbeatSec !== undefined
        && result.action !== undefined
        && result.action !== 'run'
        && result.action !== 'attach'
    ) {
        throw new SessionJobError('bad_args', '--heartbeat-sec is only valid with job run or attach')
    }

    if (result.detach && result.action !== undefined && result.action !== 'run') {
        throw new SessionJobError('bad_args', '--detach is only valid with job run')
    }
    if (result.detachLog !== undefined && !result.detach) {
        throw new SessionJobError('bad_args', '--detach-log requires --detach')
    }
    if (result.pid !== undefined && result.action !== undefined && result.action !== 'attach') {
        throw new SessionJobError('bad_args', '--pid is only valid with job attach')
    }
    if (result.action === 'attach' && result.pid === undefined && !result.help) {
        throw new SessionJobError('bad_args', 'attach requires --pid <pid>')
    }

    const clearUsed =
        result.done === null
        || result.total === null
        || result.remaining === null
        || result.unit === null
        || result.detail === null
    if (clearUsed && result.action !== undefined && result.action !== 'update') {
        throw new SessionJobError('bad_args', '--clear-* flags are only valid with job update')
    }
    if (result.runId !== undefined && result.action !== undefined && result.action !== 'set') {
        throw new SessionJobError('bad_args', '--run-id is only valid with job set')
    }
    if (
        result.expectedRunId !== undefined
        && result.action !== undefined
        && result.action !== 'update'
        && result.action !== 'clear'
    ) {
        throw new SessionJobError('bad_args', '--expected-run-id is only valid with job update or clear')
    }

    const mutationFieldsUsed = [
        result.label,
        result.status,
        result.done,
        result.total,
        result.remaining,
        result.unit,
        result.detail
    ].some((value) => value !== undefined)

    if (result.action === 'list' && mutationFieldsUsed) {
        throw new SessionJobError('bad_args', 'job list does not accept mutation flags')
    }
    if (result.action === 'clear' && mutationFieldsUsed) {
        throw new SessionJobError('bad_args', 'job clear only accepts --expected-run-id')
    }
    if (
        (result.action === 'run' || result.action === 'attach')
        && result.status !== undefined
    ) {
        throw new SessionJobError('bad_args', '--status is not valid with job run or attach')
    }

    if (
        result.command !== undefined
        && result.action !== undefined
        && result.action !== 'run'
    ) {
        throw new SessionJobError('bad_args', '-- <cmd> is only valid with job run')
    }
    if (result.action === 'attach' && result.command !== undefined) {
        throw new SessionJobError('bad_args', 'attach watches --pid; do not pass -- <cmd>')
    }

    if (
        (result.progress !== undefined || result.untilMs !== undefined || result.progressWhy !== undefined)
        && result.action !== undefined
        && result.action !== 'run'
        && result.action !== 'set'
        && result.action !== 'attach'
    ) {
        throw new SessionJobError(
            'bad_args',
            '--progress/--until/--why are only valid with job run, set, or attach'
        )
    }

    if (
        !result.help
        && (result.action === 'run' || result.action === 'set' || result.action === 'attach')
    ) {
        // Auto-infer until mode when running `sleep N [M...]` without explicit --progress or --until
        if (
            result.action === 'run'
            && result.command
            && result.progress === undefined
            && result.untilMs === undefined
        ) {
            const sleepSec = computeNumericSleepSeconds(result.command)
            if (sleepSec !== null && sleepSec > 0) {
                result.progress = 'until'
                result.durationMs = sleepSec * 1000
            }
        }

        // A numeric `sleep N` is a countdown, not an unknown total: say so before
        // the unknown-progress validator asks for a reason the caller cannot give.
        if (result.action === 'run' && result.command && result.progress !== undefined) {
            assertNumericSleepUsesUntil(result.progress, result.command)
        }
        const untilMs = result.untilMs ?? (result.durationMs !== undefined
            ? parseUntilTimestamp(`${result.durationMs / 1000}s`)
            : undefined)
        assertCreateProgressMode(result.action, {
            progress: result.progress,
            progressWhy: result.progressWhy,
            untilMs,
            done: result.done,
            total: result.total,
            remaining: result.remaining
        })
        if (result.progress === 'until' && untilMs !== undefined) {
            const startedAt = result.startedAt ?? Date.now()
            const stamped = stampUntilProgress(untilMs, Date.now(), startedAt)
            result.remaining = stamped.remaining
            result.total = stamped.total
            result.unit = result.unit ?? stamped.unit
        }
        if (result.action === 'run' && result.command && result.progress === undefined) {
            assertNumericSleepUsesUntil(result.progress!, result.command)
        }
    }

    return result
}

function formatCliJobLine(job: {
    key: string
    label: string
    status: string
    done?: number
    total?: number
    remaining?: number
    unit?: string
    detail?: string
    runId?: string
    heartbeatAt: number
    startedAt: number
}): string {
    return formatJobLine(job, { includeTiming: true })
}

/**
 * Rebuild `hapi job run …` argv from the parsed struct (never filter process.argv).
 * Avoids Bun `/$bunfs/` entry replay and accidental stripping of `--label --detach`.
 */
export function buildJobRunCliArgs(parsed: ParsedJobArgs): string[] {
    if (
        parsed.action !== 'run'
        || !parsed.sessionIdPrefix
        || !parsed.jobKey
        || !parsed.label
        || !parsed.progress
        || !parsed.command
        || parsed.command.length === 0
    ) {
        throw new SessionJobError('bad_args', 'cannot rebuild job run argv from incomplete parse')
    }
    // Free-text / value flags as `--flag=value` so a literal `--` label/detail/unit
    // cannot be re-parsed as the workload separator on detach re-exec.
    const args = [
        'job',
        'run',
        parsed.sessionIdPrefix,
        parsed.jobKey,
        `--label=${parsed.label}`
    ]
    // Inferred numeric sleep: omit --progress/--until so the child re-infers and
    // anchors durationMs at workload launch (not parent parse time).
    const inferredSleep = parsed.durationMs !== undefined && parsed.untilMs === undefined
    if (!inferredSleep) {
        args.push(`--progress=${parsed.progress}`)
        if (parsed.progress === 'unknown' && typeof parsed.progressWhy === 'string') {
            args.push(`--why=${parsed.progressWhy}`)
        }
        if (parsed.progress === 'fraction') {
            if (typeof parsed.done === 'number') args.push(`--done=${parsed.done}`)
            if (typeof parsed.total === 'number') args.push(`--total=${parsed.total}`)
            if (typeof parsed.remaining === 'number') args.push(`--remaining=${parsed.remaining}`)
        }
        // until mode: pass only --until; never the derived remaining/total stamps
        if (parsed.progress === 'until') {
            if (parsed.untilMs === undefined) {
                throw new SessionJobError('bad_args', 'until mode requires --until for detach re-exec')
            }
            args.push(`--until=${parsed.untilMs}`)
        }
    }
    if (parsed.wakeOnTerminal) args.push('--wake-on-terminal')
    if (parsed.wakePrompt !== undefined) args.push(`--wake-prompt=${parsed.wakePrompt}`)
    if (parsed.heartbeatSec !== undefined) args.push(`--heartbeat-sec=${parsed.heartbeatSec}`)
    // Carry explicit --unit for until and inferred-sleep re-exec (child may
    // re-stamp remaining/total but must keep the operator's unit label).
    if (typeof parsed.unit === 'string') args.push(`--unit=${parsed.unit}`)
    if (typeof parsed.detail === 'string') args.push(`--detail=${parsed.detail}`)
    if (parsed.startedAt !== undefined) args.push(`--started-at=${parsed.startedAt}`)
    args.push('--', ...parsed.command)
    return args
}

/**
 * Detach re-exec must use THIS process's binary — never an inherited
 * HAPI_CLI_EXECUTABLE (that can be an older build without the spawn gate).
 */
export function getDetachSupervisorCommand(cliArgs: string[]): { command: string; args: string[] } {
    if (isBunCompiled()) {
        return { command: process.execPath, args: cliArgs }
    }
    return getHappyCliCommand(cliArgs)
}

function supervisorHasExited(child: { exitCode: number | null; signalCode: NodeJS.Signals | null }): boolean {
    return child.exitCode !== null || child.signalCode !== null
}

function describeSupervisorExit(
    child: { exitCode: number | null; signalCode: NodeJS.Signals | null },
    jobKey: string
): string {
    if (child.signalCode) {
        return `detached supervisor killed by ${child.signalCode} before registering job ${jobKey}`
    }
    return `detached supervisor exited ${child.exitCode} before registering job ${jobKey}`
}

/**
 * Ask the supervisor to fail-closed via handshake cancel (works on Windows where
 * SIGTERM does not run JS handlers). Wait to *observe* exit.
 *
 * Never force-kill: a missing ready-file `registered` is not proof the hub PUT
 * failed — the supervisor may still be mid-failRegistered. Leave it alive to
 * finish generation-fenced cleanup; report cleanup-pending if exit unproven.
 */
async function cancelDetachedSupervisor(options: {
    child: { pid?: number; exitCode: number | null; signalCode: NodeJS.Signals | null }
    cancelFile: string
    readyFile: string
    sleep: (ms: number) => Promise<void>
    now: () => number
    observeMs?: number
}): Promise<'exited' | 'cleanup-pending'> {
    try {
        writeFileSync(options.cancelFile, 'cancel\n', { mode: 0o600 })
    } catch {
        // fall through to observe
    }
    // Wait long enough for failRegistered + at least one 15s hub timeout + retries.
    const deadline = options.now() + (options.observeMs ?? 120_000)
    while (options.now() < deadline) {
        if (supervisorHasExited(options.child)) return 'exited'
        await options.sleep(100)
    }
    if (supervisorHasExited(options.child)) return 'exited'
    return 'cleanup-pending'
}

/**
 * Write the detached supervisor's `error ...` readiness line without dropping
 * a `cleanup-failed` marker the run already appended (failed cleanup PATCH):
 * the launcher needs it to warn that the meter may still show running.
 */
export function writeJobReadyError(readyFile: string, message: string): void {
    let preserved = ''
    try {
        preserved = readFileSync(readyFile, 'utf8')
            .split('\n')
            .filter((line) => line.startsWith('cleanup-failed'))
            .map((line) => `${line}\n`)
            .join('')
    } catch {
        // nothing written yet
    }
    try {
        writeFileSync(readyFile, `error ${message}\n${preserved}`, { mode: 0o600 })
    } catch {
        // parent may only see exit code
    }
}

/** Parent of `job run --detach`: spawn supervisor, exit 0 only after hub register. */
export async function launchDetachedJobRun(options: {
    jobKey: string
    cliArgs: string[]
    detachLog?: string
    /** Injected for tests. */
    spawnImpl?: typeof spawnProcess
    sleepImpl?: (ms: number) => Promise<void>
    nowImpl?: () => number
}): Promise<void> {
    const handshakeDir = mkdtempSync(join(tmpdir(), 'hapi-job-detach-'))
    try {
        chmodSync(handshakeDir, 0o700)
    } catch {
        // best-effort on platforms without chmod
    }
    const readyFile = join(handshakeDir, 'ready')
    const ackFile = join(handshakeDir, 'ack')
    const cancelFile = join(handshakeDir, 'cancel')
    // Always capture supervisor stdout/stderr — discarding them hides startup
    // failures. Prefer operator --detach-log; otherwise a private 0700 tmp dir
    // (not inside handshakeDir, which the supervisor removes after ack).
    let supervisorLog = options.detachLog
    if (!supervisorLog) {
        const logDir = mkdtempSync(join(tmpdir(), 'hapi-job-detach-log-'))
        try {
            chmodSync(logDir, 0o700)
        } catch {
            // best-effort
        }
        supervisorLog = join(logDir, 'supervisor.log')
    }
    const { command, args } = getDetachSupervisorCommand(options.cliArgs)

    // POSIX mode bits are meaningful; Windows synthesizes group/other from the
    // read-only attribute and would false-reject a fresh private default log.
    // Refuse final-component symlinks (O_NOFOLLOW) and foreign-owned 0600 files
    // so an elevated supervisor cannot append workload output into another
    // user's private path under a shared directory.
    const enforcePosixLogMode = process.platform !== 'win32'
    const euid = process.geteuid?.() ?? process.getuid?.()
    let logFd: number
    if (enforcePosixLogMode) {
        // O_NONBLOCK: a FIFO with no reader would otherwise block forever on open.
        const flags = fsConstants.O_WRONLY
            | fsConstants.O_CREAT
            | fsConstants.O_APPEND
            | fsConstants.O_NOFOLLOW
            | fsConstants.O_NONBLOCK
        try {
            logFd = openSync(supervisorLog, flags, 0o600)
        } catch (error) {
            const err = error as NodeJS.ErrnoException
            if (err.code === 'ELOOP') {
                throw new SessionJobError(
                    'bad_args',
                    `detach log ${supervisorLog} is a symlink — refuse to open; use a regular private file`
                )
            }
            if (err.code === 'ENXIO') {
                throw new SessionJobError(
                    'bad_args',
                    `detach log ${supervisorLog} is a FIFO/device with no reader — refuse to open`
                )
            }
            const message = error instanceof Error ? error.message : String(error)
            throw new SessionJobError('bad_args', `cannot open detach log ${supervisorLog}: ${message}`)
        }
        try {
            const st = fstatSync(logFd)
            if (!st.isFile()) {
                throw new SessionJobError(
                    'bad_args',
                    `detach log ${supervisorLog} is not a regular file`
                )
            }
            // Do not chmod-and-append: another local user may already hold a read fd
            // on a 0644 log and would still see new workload output after chmod.
            if ((st.mode & 0o077) !== 0) {
                throw new SessionJobError(
                    'bad_args',
                    `detach log ${supervisorLog} is group/world-accessible — refuse to append; `
                    + 'use a private path or remove the file (default detach log is 0600 under a 0700 tmp dir)'
                )
            }
            if (euid !== undefined && st.uid !== euid) {
                throw new SessionJobError(
                    'bad_args',
                    `detach log ${supervisorLog} is owned by uid ${st.uid}, not this process (euid ${euid}) — refuse to append`
                )
            }
        } catch (error) {
            try {
                closeSync(logFd)
            } catch {
                // ignore
            }
            if (error instanceof SessionJobError) throw error
            const message = error instanceof Error ? error.message : String(error)
            throw new SessionJobError('bad_args', `cannot verify detach log ${supervisorLog}: ${message}`)
        }
    } else {
        logFd = openSync(supervisorLog, 'a', 0o600)
    }

    const spawnFn = options.spawnImpl ?? spawnProcess
    let spawnErrorMessage: string | undefined
    // Detached supervisor outlives the launcher — same macOS responsibility
    // handoff as spawnHappyCLI (see runtime/disclaimExec.ts / cli/README.md).
    const supervisorEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HAPI_JOB_RUN_SUPERVISOR: '1',
        HAPI_JOB_READY_FILE: readyFile,
        HAPI_JOB_ACK_FILE: ackFile,
        HAPI_JOB_CANCEL_FILE: cancelFile,
        // Bun --cwd moves the supervisor into the CLI package root; keep the
        // launcher cwd for the eventual workload spawn.
        HAPI_JOB_WORKLOAD_CWD: process.cwd()
    }
    if (shouldDisclaimResponsibility(process.platform, true, canDisclaimForChildren)) {
        supervisorEnv[DISCLAIM_RESPONSIBILITY_ENV] = String(process.pid)
    } else {
        delete supervisorEnv[DISCLAIM_RESPONSIBILITY_ENV]
    }
    const child = spawnFn(command, args, {
        detached: true,
        windowsHide: true,
        stdio: ['ignore', logFd, logFd],
        env: supervisorEnv
    })
    // Surface spawn failures (missing +x, ENOENT) instead of only polling exitCode.
    child.once('error', (error) => {
        spawnErrorMessage = error instanceof Error ? error.message : String(error)
        try {
            writeFileSync(
                readyFile,
                `error supervisor spawn failed: ${spawnErrorMessage}\n`,
                { mode: 0o600 }
            )
        } catch {
            // poll loop still sees spawnErrorMessage
        }
    })
    child.unref()

    const sleep = options.sleepImpl
        ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
    const now = options.nowImpl ?? Date.now
    const deadline = now() + 60_000
    const cleanupDir = () => {
        try {
            rmSync(handshakeDir, { recursive: true, force: true })
        } catch {
            // ignore
        }
    }

    let sawRegistered = false
    const failAfterCancel = async (reason: string): Promise<never> => {
        const outcome = await cancelDetachedSupervisor({
            child,
            cancelFile,
            readyFile,
            sleep,
            now
        })
        // Read ready before removing the handshake — cleanupDir would erase
        // registered / cleanup-failed markers the operator warning needs.
        let meterMayRemain = sawRegistered
        try {
            const text = readFileSync(readyFile, 'utf8')
            if (/^registered\b/m.test(text) || /cleanup-failed/.test(text)) {
                meterMayRemain = true
            }
        } catch {
            // not written yet
        }
        // Only remove the handshake while the supervisor is confirmed gone —
        // deleting cancel early can let a suspended supervisor resume, PUT, and
        // clobber a successful retry's run ID.
        if (outcome === 'exited') {
            cleanupDir()
        }
        if (outcome === 'cleanup-pending') {
            throw new SessionJobError(
                'bad_args',
                `${reason} — supervisor cleanup not confirmed after cancel`
                + ' (left running with cancel marker intact to finish generation-fenced failed write;'
                + ' registration outcome may be unknown)'
                + `; job ${options.jobKey} may still show running — do not reuse this key `
                + 'until the meter is failed/cleared (hub rejects replacing a fresh running generation)'
                + ` — see ${supervisorLog}`
            )
        }
        throw new SessionJobError(
            'bad_args',
            reason
            + (meterMayRemain
                ? `; job ${options.jobKey} may still show running — do not reuse until failed/cleared`
                : '')
            + ` — see ${supervisorLog}`
        )
    }

    let launcherInterrupted = false
    const onLauncherInterrupt = () => {
        launcherInterrupted = true
    }
    process.on('SIGINT', onLauncherInterrupt)
    process.on('SIGTERM', onLauncherInterrupt)
    try {
    while (now() < deadline) {
        if (launcherInterrupted) {
            await failAfterCancel(
                `launcher interrupted before detached supervisor registered job ${options.jobKey}`
            )
        }
        if (spawnErrorMessage) {
            await failAfterCancel(`detached supervisor spawn failed: ${spawnErrorMessage}`)
        }
        // Observed exit always wins over a stale ready file: a supervisor that
        // wrote `registered` then died before ack must not make the parent exit 0.
        if (supervisorHasExited(child)) {
            let detail = describeSupervisorExit(child, options.jobKey)
            try {
                const text = readFileSync(readyFile, 'utf8')
                if (text.startsWith('error ')) {
                    detail = `detached supervisor failed: ${text.slice('error '.length).split('\n')[0].trim()}`
                    if (/^cleanup-failed\b/m.test(text)) {
                        detail += `; job ${options.jobKey} may still show running — do not reuse until failed/cleared`
                    }
                } else if (/^registered\b/m.test(text)) {
                    detail = `detached supervisor exited after writing registered but before ack `
                        + `(job ${options.jobKey} may still show running — clear manually if needed)`
                }
            } catch {
                // no ready file
            }
            if (spawnErrorMessage) {
                detail = `detached supervisor spawn failed: ${spawnErrorMessage}`
            }
            cleanupDir()
            throw new SessionJobError(
                'bad_args',
                detail + ` — see ${supervisorLog}`
            )
        }
        try {
            const text = readFileSync(readyFile, 'utf8')
            if (text.startsWith('error ')) {
                await failAfterCancel(
                    `detached supervisor failed before register: ${text.slice('error '.length).split('\n')[0].trim()}`
                )
            }
            if (/^registered\b/m.test(text)) {
                // Re-check exit after reading ready — TOCTOU with the check above.
                if (supervisorHasExited(child)) {
                    continue
                }
                if (launcherInterrupted) {
                    await failAfterCancel(
                        `launcher interrupted after register; refusing ack for job ${options.jobKey}`
                    )
                }
                sawRegistered = true
                try {
                    writeFileSync(ackFile, 'ack\n', { mode: 0o600 })
                } catch (error) {
                    const message = error instanceof Error ? error.message : String(error)
                    await failAfterCancel(
                        `failed to acknowledge detached supervisor registration: ${message}`
                    )
                }
                console.log(
                    `detached supervisor pid=${child.pid ?? '?'} job=${options.jobKey}`
                    + ` log=${supervisorLog}`
                    + ' — hub meter registered; parent exiting 0'
                )
                // Leave handshakeDir until the child reads ack; child removes the dir.
                return
            }
        } catch (error) {
            if (error instanceof SessionJobError) throw error
            // not ready yet
        }
        await sleep(100)
    }

    await failAfterCancel(
        `timed out waiting for detached supervisor to register job ${options.jobKey}`
        + ' (cancel requested; workload must not start)'
    )
    } finally {
        process.off('SIGINT', onLauncherInterrupt)
        process.off('SIGTERM', onLauncherInterrupt)
    }
}

export async function handleJobCommand(args: string[]): Promise<void> {
    const parsed = parseJobArgs(args)
    if (parsed.help || !parsed.action) {
        showHelp()
        if (!parsed.action && !parsed.help) {
            throw new SessionJobError('bad_args', 'missing action; usage: hapi job set|update|clear|list|run ...')
        }
        return
    }

    await initializeToken()

    if (!parsed.sessionIdPrefix) {
        showHelp()
        throw new SessionJobError('bad_args', 'missing session id')
    }

    if (parsed.action === 'list') {
        const result = await listSessionJobs({ sessionIdPrefix: parsed.sessionIdPrefix })
        console.log(`session ${result.sessionId}`)
        if (result.jobs.length === 0) {
            console.log('(no jobs)')
            return
        }
        for (const job of result.jobs) {
            const mark = result.primary?.key === job.key ? '*' : ' '
            console.log(`${mark} ${formatCliJobLine(job)}`)
        }
        return
    }

    if (!parsed.jobKey) {
        throw new SessionJobError('bad_args', 'missing job key')
    }

    if (parsed.action === 'clear') {
        const result = await clearSessionJob({
            sessionIdPrefix: parsed.sessionIdPrefix,
            jobKey: parsed.jobKey,
            ...(parsed.expectedRunId !== undefined
                ? { expectedRunId: parsed.expectedRunId }
                : {})
        })
        console.log(`cleared ${parsed.jobKey} on ${result.sessionId}`)
        return
    }

    if (parsed.action === 'set') {
        if (!parsed.label) {
            throw new SessionJobError('bad_args', 'set requires --label')
        }
        if (parsed.startedAt !== undefined && !Number.isFinite(parsed.startedAt)) {
            throw new SessionJobError('bad_args', '--started-at must be epoch milliseconds')
        }
        // --progress already asserted + until stamped in parseJobArgs
        const body: AttachedJobUpsert = {
            label: parsed.label,
            status: parsed.status ?? 'running',
            ...(typeof parsed.done === 'number' ? { done: parsed.done } : {}),
            ...(typeof parsed.total === 'number' ? { total: parsed.total } : {}),
            ...(typeof parsed.remaining === 'number' ? { remaining: parsed.remaining } : {}),
            ...(typeof parsed.unit === 'string' ? { unit: parsed.unit } : {}),
            ...(typeof parsed.detail === 'string' ? { detail: parsed.detail } : {}),
            ...(parsed.startedAt !== undefined ? { startedAt: parsed.startedAt } : {}),
            ...(parsed.runId !== undefined ? { runId: parsed.runId } : {}),
            ...(parsed.wakeOnTerminal !== undefined ? { wakeOnTerminal: parsed.wakeOnTerminal } : {}),
            ...(parsed.wakePrompt !== undefined ? { wakePrompt: parsed.wakePrompt } : {})
        }
        const result = await setSessionJob({
            sessionIdPrefix: parsed.sessionIdPrefix,
            jobKey: parsed.jobKey,
            body
        })
        // Heartbeat amber only applies to running meters.
        if (result.job.status === 'running') {
            console.error(chalk.yellow('hapi job warning:'), SESSION_JOB_SET_STALE_WARNING)
        }
        console.log(`set ${formatCliJobLine(result.job)}`)
        return
    }

    if (parsed.action === 'attach') {
        if (!parsed.label) {
            throw new SessionJobError('bad_args', 'attach requires --label')
        }
        if (parsed.pid === undefined) {
            throw new SessionJobError('bad_args', 'attach requires --pid <pid>')
        }
        if (parsed.startedAt !== undefined && !Number.isFinite(parsed.startedAt)) {
            throw new SessionJobError('bad_args', '--started-at must be epoch milliseconds')
        }
        const exitCode = await attachSessionJob({
            sessionIdPrefix: parsed.sessionIdPrefix,
            jobKey: parsed.jobKey,
            label: parsed.label,
            pid: parsed.pid,
            ...(parsed.heartbeatSec !== undefined
                ? { heartbeatMs: Math.max(5, parsed.heartbeatSec) * 1000 }
                : {}),
            ...(typeof parsed.done === 'number' ? { done: parsed.done } : {}),
            ...(typeof parsed.total === 'number' ? { total: parsed.total } : {}),
            ...(typeof parsed.remaining === 'number' ? { remaining: parsed.remaining } : {}),
            ...(typeof parsed.unit === 'string' ? { unit: parsed.unit } : {}),
            ...(typeof parsed.detail === 'string' ? { detail: parsed.detail } : {}),
            ...(parsed.untilMs !== undefined ? { untilMs: parsed.untilMs } : {}),
            ...(parsed.startedAt !== undefined ? { startedAtMs: parsed.startedAt } : {}),
            ...(parsed.wakeOnTerminal !== undefined ? { wakeOnTerminal: parsed.wakeOnTerminal } : {}),
            ...(parsed.wakePrompt !== undefined ? { wakePrompt: parsed.wakePrompt } : {})
        })
        if (exitCode !== 0) {
            process.exitCode = exitCode
        }
        console.log(`attach finished exit=${exitCode} job=${parsed.jobKey}`)
        return
    }

    if (parsed.action === 'run') {
        if (!parsed.label) {
            throw new SessionJobError('bad_args', 'run requires --label')
        }
        if (!parsed.command || parsed.command.length === 0) {
            throw new SessionJobError('bad_args', 'run requires a command after --')
        }
        if (parsed.startedAt !== undefined && !Number.isFinite(parsed.startedAt)) {
            throw new SessionJobError('bad_args', '--started-at must be epoch milliseconds')
        }

        // Parent side of --detach: re-exec without --detach, wait until hub set.
        if (parsed.detach && process.env.HAPI_JOB_RUN_SUPERVISOR !== '1') {
            await launchDetachedJobRun({
                detachLog: parsed.detachLog,
                jobKey: parsed.jobKey,
                cliArgs: buildJobRunCliArgs(parsed)
            })
            return
        }

        // Capture + clear handshake env so the supervised workload cannot inherit them.
        const readyFile = process.env.HAPI_JOB_READY_FILE
        const ackFile = process.env.HAPI_JOB_ACK_FILE
        const cancelFile = process.env.HAPI_JOB_CANCEL_FILE
        const workloadCwd = process.env.HAPI_JOB_WORKLOAD_CWD
        stripJobHandshakeEnv(process.env as Record<string, string | undefined>)
        const writeReadyError = (message: string) => {
            if (!readyFile) return
            writeJobReadyError(readyFile, message)
        }
        const cancelRequested = (): boolean => {
            if (!cancelFile) return false
            try {
                return readFileSync(cancelFile, 'utf8').includes('cancel')
            } catch {
                return false
            }
        }
        let exitCode: number
        try {
            exitCode = await runSessionJob({
                sessionIdPrefix: parsed.sessionIdPrefix,
                jobKey: parsed.jobKey,
                label: parsed.label,
                command: parsed.command,
                ...(parsed.heartbeatSec !== undefined
                    ? { heartbeatMs: Math.max(5, parsed.heartbeatSec) * 1000 }
                    : {}),
                ...(typeof parsed.done === 'number' ? { done: parsed.done } : {}),
                ...(typeof parsed.total === 'number' ? { total: parsed.total } : {}),
                ...(typeof parsed.remaining === 'number' ? { remaining: parsed.remaining } : {}),
                ...(typeof parsed.unit === 'string' ? { unit: parsed.unit } : {}),
                ...(typeof parsed.detail === 'string' ? { detail: parsed.detail } : {}),
                ...(parsed.untilMs !== undefined ? { untilMs: parsed.untilMs } : {}),
                ...(parsed.durationMs !== undefined ? { durationMs: parsed.durationMs } : {}),
                ...(parsed.startedAt !== undefined ? { startedAtMs: parsed.startedAt } : {}),
                ...(parsed.wakeOnTerminal !== undefined ? { wakeOnTerminal: parsed.wakeOnTerminal } : {}),
                ...(parsed.wakePrompt !== undefined ? { wakePrompt: parsed.wakePrompt } : {}),
                ...(workloadCwd ? { workloadCwd } : {}),
                ...(cancelFile ? { cancelFile } : {}),
                ...(readyFile
                    ? {
                        onRegistered: (info) => {
                            writeFileSync(
                                readyFile,
                                `registered key=${info.jobKey} runId=${info.runId} session=${info.sessionId}\n`,
                                { mode: 0o600 }
                            )
                        }
                    }
                    : {}),
                ...(ackFile
                    ? {
                        waitForSpawnGate: async () => {
                            const sleep = (ms: number) =>
                                new Promise<void>((resolve) => setTimeout(resolve, ms))
                            const deadline = Date.now() + 90_000
                            let cancelled = false
                            const onCancel = () => {
                                cancelled = true
                            }
                            process.on('SIGINT', onCancel)
                            process.on('SIGTERM', onCancel)
                            try {
                                while (Date.now() < deadline) {
                                    if (cancelled || cancelRequested()) {
                                        throw new SessionJobError(
                                            'bad_args',
                                            'detach cancelled before parent ack; refusing to start workload'
                                        )
                                    }
                                    try {
                                        const text = readFileSync(ackFile, 'utf8')
                                        if (text.includes('ack')) {
                                            try {
                                                rmSync(join(ackFile, '..'), {
                                                    recursive: true,
                                                    force: true
                                                })
                                            } catch {
                                                try {
                                                    unlinkSync(ackFile)
                                                } catch {
                                                    // ignore
                                                }
                                            }
                                            return
                                        }
                                    } catch {
                                        // not yet
                                    }
                                    await sleep(100)
                                }
                                throw new SessionJobError(
                                    'bad_args',
                                    'detach parent did not acknowledge registration; refusing to start workload'
                                )
                            } finally {
                                process.off('SIGINT', onCancel)
                                process.off('SIGTERM', onCancel)
                            }
                        }
                    }
                    : {})
            })
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            writeReadyError(message)
            throw error
        }
        if (exitCode !== 0) {
            process.exitCode = exitCode
        }
        console.log(`run finished exit=${exitCode} job=${parsed.jobKey}`)
        return
    }

    // update
    const body: AttachedJobPatch = {
        ...(parsed.label !== undefined ? { label: parsed.label } : {}),
        ...(parsed.status !== undefined ? { status: parsed.status } : {}),
        ...(parsed.done !== undefined ? { done: parsed.done } : {}),
        ...(parsed.total !== undefined ? { total: parsed.total } : {}),
        ...(parsed.remaining !== undefined ? { remaining: parsed.remaining } : {}),
        ...(parsed.unit !== undefined ? { unit: parsed.unit } : {}),
        ...(parsed.detail !== undefined ? { detail: parsed.detail } : {}),
        ...(parsed.expectedRunId !== undefined ? { expectedRunId: parsed.expectedRunId } : {}),
        ...(parsed.wakeOnTerminal !== undefined ? { wakeOnTerminal: parsed.wakeOnTerminal } : {}),
        ...(parsed.wakePrompt !== undefined ? { wakePrompt: parsed.wakePrompt } : {})
    }
    // Empty body is a heartbeat-only update; hub stamps heartbeatAt.
    let result
    try {
        result = await updateSessionJob({
            sessionIdPrefix: parsed.sessionIdPrefix,
            jobKey: parsed.jobKey,
            body
        })
    } catch (error) {
        if (error instanceof SessionJobError && error.code === 'not_found') {
            throw new SessionJobError('not_found', formatSessionJobNotFoundHint('update'))
        }
        throw error
    }
    console.log(`updated ${formatCliJobLine(result.job)}`)
    if (result.job.status === 'running' && result.job.remaining === 0) {
        console.error(chalk.yellow('hapi job hint:'), SESSION_JOB_REMAINING_ZERO_HINT)
    }
}

export const jobCommand: CommandDefinition = {
    name: 'job',
    requiresRuntimeAssets: false,
    run: async ({ commandArgs }) => {
        try {
            await handleJobCommand(commandArgs)
        } catch (error) {
            if (error instanceof SessionJobError) {
                console.error(chalk.red('hapi job:'), error.message)
                process.exit(exitCodeForSessionJobError(error))
            }
            console.error(
                chalk.red('hapi job:'),
                error instanceof Error ? error.message : 'Unknown error'
            )
            if (process.env.DEBUG) {
                console.error(error)
            }
            process.exit(1)
        }
    }
}
