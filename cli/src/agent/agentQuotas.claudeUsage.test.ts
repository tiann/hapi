import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const spawnMock = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:child_process')>()
    return { ...actual, spawn: spawnMock }
})
const queryMock = vi.hoisted(() => vi.fn())
vi.mock('@/claude/sdk', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/claude/sdk')>()
    return { ...actual, query: queryMock }
})

import type { SDKMessage } from '@/claude/sdk'
import * as agentAvailability from './agentAvailability'
import { _resetAgentQuotasCacheForTests as restartRunner, getAgentQuotasResponse, probeClaudeQuota } from './agentQuotas'

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS

describe('Claude usage reads', () => {
    /** Sessions run in processes of their own, so they share only files with the runner. */
    let session: typeof import('./agentQuotas')
        & typeof import('@/claude/claudeRemote')
        & typeof import('@/claude/utils/sdkToLogConverter')
    let env: NodeJS.ProcessEnv
    let home: string
    /** What the endpoint answers, null when it refuses. */
    let usage: Record<string, { utilization: number; resets_at: string | null } | null> | null
    let storesUsage: boolean
    let isExpired: boolean
    let usageReads: number
    let beforeAnswer: ((claude: EventEmitter) => unknown) | null
    let fiveHourReset: number
    let weekReset: number

    beforeAll(async () => {
        vi.resetModules()
        session = {
            ...await import('./agentQuotas'),
            ...await import('@/claude/claudeRemote'),
            ...await import('@/claude/utils/sdkToLogConverter')
        }
    })

    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date'] })
        restartRunner()
        startSession()
        home = mkdtempSync(join(tmpdir(), 'hapi-claude-usage-'))
        env = { HOME: home, HAPI_HOME: home, HAPI_CLAUDE_PATH: '/fake/claude' }
        for (const name of ['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY']) {
            vi.stubEnv(name, '')
        }
        for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
        writeFileSync(configFile(), '{}')
        signIn('org-1')
        fiveHourReset = Date.now() + 4 * HOUR_MS
        weekReset = Date.now() + 72 * HOUR_MS
        usage = { five_hour: answer(12, fiveHourReset), seven_day: answer(40, weekReset) }
        storesUsage = true
        isExpired = false
        usageReads = 0
        beforeAnswer = null
        vi.spyOn(agentAvailability, 'getAgentAvailability').mockImplementation((agent) => ({ agent, available: true }))
        spawnMock.mockReset().mockImplementation(fakeClaude)
    })

    afterEach(() => {
        vi.useRealTimers()
        vi.unstubAllEnvs()
        vi.restoreAllMocks()
        rmSync(home, { recursive: true, force: true })
    })

    function fakeClaude() {
        const stdout = new EventEmitter()
        const stdin = Object.assign(new EventEmitter(), {
            write: (input: string) => queueMicrotask(async () => {
                const requests = input.trim().split('\n').map((line) => JSON.parse(line))
                const isRead = requests.some(({ request }) => request.subtype === 'get_usage')
                const email = readConfig().oauthAccount.emailAddress
                const rows = [{ label: 'Email', value: email }, ...(isExpired ? [{ label: 'Login', value: 'Expired' }] : [])]
                const answers: Record<string, unknown> = {
                    initialize: { account: { email, subscriptionType: 'Claude Max' } },
                    get_status: { sections: [{ rows }] },
                    get_usage: isRead ? { rate_limits: await readUsage(claude) } : undefined
                }
                for (const { request_id, request } of requests) {
                    const response = { request_id, response: answers[request.subtype] }
                    stdout.emit('data', `${JSON.stringify({ type: 'control_response', response })}\n`)
                }
            })
        })
        const claude = Object.assign(new EventEmitter(), { stdin, stdout, stderr: new EventEmitter() })
        return claude
    }

    /** Like Claude, uses the values it stored for a minute, or for an hour if the endpoint refuses. */
    async function readUsage(claude: EventEmitter) {
        usageReads += 1
        const answered = usage
        const { oauthAccount: { accountUuid }, cachedUsageUtilization: stored } = readConfig()
        await beforeAnswer?.(claude)
        const age = stored?.accountUuid === accountUuid ? Date.now() - stored.fetchedAtMs : Infinity
        if (age < (answered ? MINUTE_MS : HOUR_MS)) return stored.utilization
        if (answered && storesUsage) storeUsage(answered, accountUuid)
        return answered
    }

    function storeUsage(utilization: typeof usage, accountUuid = 'user') {
        writeConfig({ cachedUsageUtilization: { fetchedAtMs: Date.now(), accountUuid, utilization } })
    }

    /** The Claude that is asked runs in the home directory, so a relative path counts from there. */
    function configFile() {
        return join(home, env.CLAUDE_CONFIG_DIR ?? '', '.claude.json')
    }

    function readConfig() {
        return JSON.parse(readFileSync(configFile(), 'utf8'))
    }

    function writeConfig(changes: Record<string, unknown>) {
        writeFileSync(configFile(), JSON.stringify({ ...readConfig(), ...changes }))
    }

    function signIn(organizationUuid: string, accountUuid = 'user') {
        writeConfig({ oauthAccount: { emailAddress: `${accountUuid}@example.com`, accountUuid, organizationUuid } })
    }

    function answer(utilization: number, resetsAt: number) {
        return { utilization, resets_at: new Date(resetsAt).toISOString() }
    }

    function pass(ms: number) {
        vi.setSystemTime(Date.now() + ms)
    }

    function startSession() {
        session._resetAgentQuotasCacheForTests()
    }

    /** The session sends a prompt. */
    async function sendPrompt() {
        queryMock.mockReturnValueOnce((async function* () {})())
        const prompts = [{ message: 'Hello', mode: { permissionMode: 'default' as const } }]
        await session.claudeRemote({
            sessionId: null,
            path: home,
            allowedTools: [],
            hookSettingsPath: join(home, 'settings.json'),
            canCallTool: async () => ({ behavior: 'allow', updatedInput: {} }),
            nextMessage: async () => prompts.shift() ?? null,
            isAborted: () => false,
            onReady: () => {},
            onSessionFound: () => {},
            onMessage: () => {}
        })
    }

    /** Claude reports the start of a turn. */
    function startTurn() {
        const converter = new session.SDKToLogConverter({ sessionId: 'session', cwd: home })
        converter.convert({ type: 'system', subtype: 'init', session_id: 'session' } as SDKMessage)
    }

    /** It reports its windows, in percent. Those of another account reset at another time. */
    function report(
        used: { five_hour?: number; seven_day: number },
        { resetShift = 0, ...topLevel }: { resetShift?: number; [key: string]: unknown } = {}
    ) {
        const observed = (percent: number, resetsAt: number) => ({
            utilization: percent / 100,
            resetsAt: (resetsAt + resetShift) / 1000
        })
        session.recordClaudeRateLimitEvent({
            status: 'allowed',
            unifiedWindows: {
                ...(used.five_hour === undefined ? {} : { five_hour: observed(used.five_hour, fiveHourReset) }),
                seven_day: observed(used.seven_day, weekReset)
            },
            ...topLevel
        }, env)
    }

    /** Start a poll, but hold its answer back until the returned function is called. */
    async function startPoll(refresh = false) {
        let finish!: () => void
        const held = new Promise<void>((resolve) => { finish = resolve })
        let result!: ReturnType<typeof poll>
        await new Promise<void>((resolve) => {
            beforeAnswer = () => {
                beforeAnswer = null
                resolve()
                return held
            }
            result = poll(refresh)
        })
        return async () => {
            finish()
            return (await result).used
        }
    }

    async function poll(refresh = false) {
        const readsBefore = usageReads
        const { buckets } = await probeClaudeQuota(env, { refresh })
        return {
            asked: usageReads > readsBefore,
            used: Object.fromEntries(buckets.map((bucket) => [bucket.id.replace('claude-', ''), bucket.usedPercent]))
        }
    }

    it('asks once, then relies on the events of running sessions', async () => {
        expect(await poll()).toEqual({ asked: true, used: { five_hour: 12, seven_day: 40 } })
        pass(2 * MINUTE_MS)
        expect(await poll()).toEqual({ asked: false, used: { five_hour: 12, seven_day: 40 } })

        for (let used = 13; used <= 20; used += 1) {
            pass(14 * MINUTE_MS)
            report({ five_hour: used, seven_day: 41 })
            expect(await poll()).toEqual({ asked: false, used: { five_hour: used, seven_day: 41 } })
        }

        usage = { five_hour: answer(25, fiveHourReset), seven_day: answer(42, weekReset) }
        expect(await poll(true)).toEqual({ asked: true, used: { five_hour: 25, seven_day: 42 } })
        pass(14 * MINUTE_MS)
        expect((await poll()).asked).toBe(false)
        pass(MINUTE_MS)
        expect((await poll()).asked).toBe(true)
    })

    it('does not ask after a runner restart while the values are recent', async () => {
        await poll()
        restartRunner()
        pass(14 * MINUTE_MS)
        expect(await poll()).toEqual({ asked: false, used: { five_hour: 12, seven_day: 40 } })
        report({ five_hour: 13, seven_day: 41 })
        restartRunner()
        pass(14 * MINUTE_MS)
        expect(await poll()).toEqual({ asked: false, used: { five_hour: 13, seven_day: 41 } })
    })

    it('reuses a response that brought new values', async () => {
        vi.mocked(agentAvailability.getAgentAvailability).mockImplementation((agent) => {
            pass(1)
            return { agent, available: agent === 'claude' }
        })
        await getAgentQuotasResponse({ env })
        pass(MINUTE_MS / 2)
        await getAgentQuotasResponse({ env })
        expect(spawnMock).toHaveBeenCalledTimes(1)
    })

    it('asks right after a window has reset, but not again when that fails', async () => {
        fiveHourReset = Date.now() + 5 * MINUTE_MS
        usage = { five_hour: answer(90, fiveHourReset), seven_day: answer(40, weekReset) }
        await poll()
        pass(6 * MINUTE_MS)
        usage = null
        expect(await poll()).toEqual({ asked: true, used: { seven_day: 40 } })
        pass(14 * MINUTE_MS)
        expect(await poll()).toEqual({ asked: false, used: { seven_day: 40 } })
        pass(MINUTE_MS)
        usage = { five_hour: { utilization: 0, resets_at: null }, seven_day: answer(41, weekReset) }
        expect(await poll()).toEqual({ asked: true, used: { five_hour: 0, seven_day: 41 } })
    })

    it('asks right after a reset that only sessions reported', async () => {
        fiveHourReset = Date.now() + 5 * MINUTE_MS
        report({ five_hour: 90, seven_day: 40 })
        usage = null
        expect(await poll(true)).toEqual({ asked: true, used: { five_hour: 90, seven_day: 40 } })
        pass(6 * MINUTE_MS)
        usage = { five_hour: answer(1, fiveHourReset + 5 * HOUR_MS), seven_day: answer(41, weekReset) }
        expect(await poll()).toEqual({ asked: true, used: { five_hour: 1, seven_day: 41 } })
    })

    it('asks right after the reset of a window that the last answer lacked', async () => {
        usage = { five_hour: null, seven_day: answer(40, weekReset) }
        await poll()
        fiveHourReset = Date.now() + 5 * MINUTE_MS
        report({ five_hour: 90, seven_day: 40 })
        expect(await poll()).toEqual({ asked: false, used: { five_hour: 90, seven_day: 40 } })
        pass(6 * MINUTE_MS)
        usage = { five_hour: answer(1, fiveHourReset + 5 * HOUR_MS), seven_day: answer(41, weekReset) }
        expect(await poll()).toEqual({ asked: true, used: { five_hour: 1, seven_day: 41 } })
    })

    it('does not ask again when the older of two failed reads ends last', async () => {
        fiveHourReset = Date.now() + 5 * MINUTE_MS
        usage = { five_hour: answer(90, fiveHourReset), seven_day: answer(40, weekReset) }
        await poll()
        pass(4 * MINUTE_MS)
        usage = null
        const finishRefresh = await startPoll(true)
        pass(2 * MINUTE_MS)
        expect((await poll()).asked).toBe(true)
        await finishRefresh()
        expect((await poll()).asked).toBe(false)
    })

    it('keeps the later of two overlapping reads', async () => {
        let finishPoll = await startPoll()
        pass(1000)
        usage = { five_hour: answer(25, fiveHourReset), seven_day: answer(42, weekReset) }
        const later = { five_hour: 25, seven_day: 42 }
        expect((await poll(true)).used).toEqual(later)
        expect(await finishPoll()).toEqual(later)
        expect(await poll()).toEqual({ asked: false, used: later })
        restartRunner()
        expect(await poll()).toEqual({ asked: false, used: later })

        // A refresh that fails doesn't void the answer of the poll.
        pass(HOUR_MS)
        expect((await poll()).asked).toBe(true)
        pass(HOUR_MS)
        usage = { five_hour: answer(30, fiveHourReset), seven_day: answer(43, weekReset) }
        finishPoll = await startPoll()
        pass(1000)
        usage = null
        expect((await poll(true)).used).toEqual(later)
        expect(await finishPoll()).toEqual({ five_hour: 30, seven_day: 43 })
    })

    it('keeps newer values that sessions report during a read', async () => {
        beforeAnswer = () => {
            beforeAnswer = null
            pass(1000)
            report({ five_hour: 13, seven_day: 41 })
        }
        expect(await poll()).toEqual({ asked: true, used: { five_hour: 13, seven_day: 41 } })
    })

    it('waits after a failed read as well', async () => {
        await poll()
        pass(15 * MINUTE_MS)
        beforeAnswer = (claude) => claude.emit('close', 1)
        expect(await poll()).toEqual({ asked: true, used: { five_hour: 12, seven_day: 40 } })
        beforeAnswer = null
        pass(14 * MINUTE_MS)
        expect(await poll()).toEqual({ asked: false, used: { five_hour: 12, seven_day: 40 } })
        pass(MINUTE_MS)
        expect((await poll()).asked).toBe(true)
    })

    it('tells how old the values are when a read brings no newer ones', async () => {
        await poll()
        pass(15 * MINUTE_MS)
        expect((await probeClaudeQuota(env)).note).toBeNull()
        usage = null
        pass(14 * MINUTE_MS)
        expect((await probeClaudeQuota(env)).note).toBeNull()
        const refreshed = await probeClaudeQuota(env, { refresh: true })
        expect(refreshed.note).toBe('Read about 14 min ago; Claude gave no newer values')
        pass(4 * HOUR_MS)
        const old = await probeClaudeQuota(env)
        expect(old.buckets.map((bucket) => bucket.id)).toEqual(['claude-seven_day'])
        expect(old.note).toBe('Read about 4 h ago; Claude gave no newer values')

        pass(15 * MINUTE_MS)
        usage = { five_hour: answer(1, fiveHourReset + 5 * HOUR_MS), seven_day: answer(41, weekReset) }
        expect((await probeClaudeQuota(env)).note).toBeNull()
        pass(MINUTE_MS / 2)
        expect((await probeClaudeQuota(env, { refresh: true })).note).toBeNull()
    })

    it('ignores values that Claude stored before the request', async () => {
        await poll()
        pass(10 * MINUTE_MS)
        report({ five_hour: 20, seven_day: 41 })
        pass(MINUTE_MS)
        usage = null
        expect(await poll(true)).toEqual({ asked: true, used: { five_hour: 20, seven_day: 41 } })
        pass(14 * MINUTE_MS)
        expect((await poll()).asked).toBe(false)

        // They can be from another organization, even if a window resets at the same time.
        signIn('org-2')
        startSession()
        session.recordClaudeRateLimitEvent({ status: 'allowed', rateLimitType: 'five_hour', utilization: 0.05, resetsAt: fiveHourReset / 1000 }, env)
        expect(await poll()).toEqual({ asked: true, used: { five_hour: 5 } })
    })

    it('asks again after an answer that Claude reused', async () => {
        await poll()
        signIn('org-2')
        usage = { five_hour: answer(50, fiveHourReset + HOUR_MS), seven_day: answer(60, weekReset + HOUR_MS) }
        pass(MINUTE_MS / 2)
        expect(await poll()).toEqual({ asked: true, used: {} })
        pass(MINUTE_MS)
        expect(await poll()).toEqual({ asked: true, used: { five_hour: 50, seven_day: 60 } })
    })

    it('ignores stored values that an overlapping read has replaced', async () => {
        await poll()
        signIn('org-2')
        pass(2 * MINUTE_MS)
        usage = { five_hour: answer(50, fiveHourReset + HOUR_MS), seven_day: answer(60, weekReset + HOUR_MS) }
        const finishPoll = await startPoll()
        pass(1000)
        usage = null
        const finishRefresh = await startPoll(true)
        expect(await finishPoll()).toEqual({ five_hour: 50, seven_day: 60 })
        expect(await finishRefresh()).toEqual({ five_hour: 50, seven_day: 60 })
    })

    it('counts an answer as new when Claude did not store it', async () => {
        await poll()
        pass(10 * MINUTE_MS)
        report({ five_hour: 20, seven_day: 41 })
        storesUsage = false
        usage = { five_hour: answer(25, fiveHourReset), seven_day: answer(42, weekReset) }
        expect(await poll(true)).toEqual({ asked: true, used: { five_hour: 25, seven_day: 42 } })
    })

    it('does not keep asking while the login is expired', async () => {
        isExpired = true
        usage = null
        expect((await poll()).asked).toBe(true)
        pass(14 * MINUTE_MS)
        expect((await poll()).asked).toBe(false)
        pass(MINUTE_MS)
        expect((await poll()).asked).toBe(true)
    })

    it('does not wait for a window the plan lacks', async () => {
        report({ five_hour: 99, seven_day: 39 })
        pass(MINUTE_MS)
        usage = { five_hour: null, seven_day: answer(40, weekReset) }
        expect(await poll(true)).toEqual({ asked: true, used: { seven_day: 40 } })
        restartRunner()
        expect(await poll()).toEqual({ asked: false, used: { seven_day: 40 } })

        pass(20 * MINUTE_MS)
        // The warning is from an account that has the window, used earlier in the session.
        report({ seven_day: 41 }, { status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.99 })
        expect(await poll()).toEqual({ asked: false, used: { seven_day: 41 } })
    })

    it('keeps the organizations of one login apart', async () => {
        await poll()
        pass(MINUTE_MS)
        report({ five_hour: 13, seven_day: 41 })

        signIn('org-2')
        usage = { five_hour: answer(50, fiveHourReset + HOUR_MS), seven_day: answer(60, weekReset + HOUR_MS) }
        expect(await poll()).toEqual({ asked: true, used: { five_hour: 50, seven_day: 60 } })

        signIn('org-1')
        expect(await poll()).toEqual({ asked: false, used: { five_hour: 13, seven_day: 41 } })
    })

    it('finds the login in a relative config directory', async () => {
        await poll()
        env.CLAUDE_CONFIG_DIR = 'work'
        mkdirSync(join(home, 'work'))
        writeFileSync(configFile(), '{}')
        signIn('org-2')
        usage = { five_hour: answer(50, fiveHourReset + HOUR_MS), seven_day: answer(60, weekReset + HOUR_MS) }
        expect(await poll()).toEqual({ asked: true, used: { five_hour: 50, seven_day: 60 } })

        delete env.CLAUDE_CONFIG_DIR
        expect(await poll()).toEqual({ asked: false, used: { five_hour: 12, seven_day: 40 } })
    })

    it('asks again when the login changes during a read', async () => {
        const firstUsage = usage
        beforeAnswer = () => {
            beforeAnswer = null
            signIn('org-2', 'other')
            usage = { five_hour: answer(50, fiveHourReset + HOUR_MS), seven_day: answer(60, weekReset + HOUR_MS) }
        }
        expect(await poll()).toEqual({ asked: true, used: { five_hour: 50, seven_day: 60 } })

        signIn('org-1')
        usage = firstUsage
        expect(await poll()).toEqual({ asked: true, used: { five_hour: 12, seven_day: 40 } })
    })

    it('ignores the response to a prompt from before a login change', async () => {
        usage = null
        await sendPrompt()
        signIn('org-2')
        startTurn()
        report({ five_hour: 82, seven_day: 41 })
        expect((await poll()).used).toEqual({})
    })

    it('ignores a first response that can be from before a login change', async () => {
        usage = null
        startTurn()
        signIn('org-2')
        startTurn()
        pass(23 * HOUR_MS)
        report({ seven_day: 41 })
        expect((await poll()).used).toEqual({})
        pass(HOUR_MS)
        report({ seven_day: 61 }, { resetShift: HOUR_MS })
        expect((await poll()).used).toEqual({ seven_day: 61 })
    })

    it('tells logins apart even if one window resets at the same time', async () => {
        report({ five_hour: 82, seven_day: 41 })
        signIn('org-2')
        weekReset += HOUR_MS
        report({ five_hour: 5, seven_day: 60 })
        expect(await poll()).toEqual({ asked: false, used: { five_hour: 5, seven_day: 60 } })
    })

    it('skips a response whose reset times fit both logins', async () => {
        const fiveHourOnly = { status: 'allowed', rateLimitType: 'five_hour', utilization: 0.05, resetsAt: fiveHourReset / 1000 }
        signIn('org-2')
        session.recordClaudeRateLimitEvent(fiveHourOnly, env)
        startSession()
        signIn('org-1')
        report({ five_hour: 82, seven_day: 41 })
        signIn('org-2')
        report({ five_hour: 83, seven_day: 41 })
        usage = null
        expect((await poll()).used).toEqual({ five_hour: 5 })
    })

    it('recognizes the current login after the windows of an earlier one have reset', async () => {
        fiveHourReset = weekReset = Date.now() + HOUR_MS
        report({ five_hour: 82, seven_day: 41 })
        signIn('org-2')
        report({ five_hour: 6, seven_day: 60 }, { resetShift: 3 * HOUR_MS })
        pass(2 * HOUR_MS)
        report({ five_hour: 9, seven_day: 61 }, { resetShift: 3 * HOUR_MS })
        expect(await poll()).toEqual({ asked: false, used: { five_hour: 9, seven_day: 61 } })
    })

    it('tells running sessions the reset times it read', async () => {
        startTurn()
        signIn('org-2')
        // Nothing tells whose these are yet.
        report({ five_hour: 49, seven_day: 60 }, { resetShift: HOUR_MS })
        // The endpoint can give the reset times a moment early.
        usage = { five_hour: answer(50, fiveHourReset + HOUR_MS - 200), seven_day: answer(60, weekReset + HOUR_MS - 200) }
        expect(await poll()).toEqual({ asked: true, used: { five_hour: 50, seven_day: 60 } })
        pass(MINUTE_MS)
        report({ five_hour: 51, seven_day: 61 }, { resetShift: HOUR_MS })
        report({ five_hour: 82, seven_day: 41 })
        expect(await poll()).toEqual({ asked: false, used: { five_hour: 51, seven_day: 61 } })
    })

    it('knows the reset times of an earlier login from other sessions', async () => {
        report({ five_hour: 82, seven_day: 41 })
        startSession()
        startTurn()
        signIn('org-2')
        report({ five_hour: 83, seven_day: 41 })
        report({ five_hour: 6, seven_day: 60 }, { resetShift: HOUR_MS })
        // Older CLIs only report the window that decided the status.
        const topLevel = { status: 'allowed_warning', rateLimitType: 'five_hour' }
        session.recordClaudeRateLimitEvent({ ...topLevel, utilization: 0.84, resetsAt: fiveHourReset / 1000 }, env)
        expect(await poll()).toEqual({ asked: false, used: { five_hour: 6, seven_day: 60 } })
        session.recordClaudeRateLimitEvent({ ...topLevel, utilization: 0.8, resetsAt: (fiveHourReset + HOUR_MS) / 1000 }, env)
        expect(await poll()).toEqual({ asked: false, used: { five_hour: 80, seven_day: 60 } })

        // A new window of the earlier account doesn't make it another one.
        pass(4 * HOUR_MS)
        const endedReset = fiveHourReset
        fiveHourReset += 5 * HOUR_MS
        report({ five_hour: 2, seven_day: 42 })
        usage = null
        expect(await poll()).toEqual({ asked: true, used: { five_hour: 80, seven_day: 60 } })

        // Neither does a response that arrives after its window has ended.
        signIn('org-1')
        report({ five_hour: 3, seven_day: 42 })
        signIn('org-2')
        session.recordClaudeRateLimitEvent({ ...topLevel, utilization: 0.99, resetsAt: endedReset / 1000 }, env)
        expect(await poll()).toEqual({ asked: false, used: { five_hour: 80, seven_day: 60 } })
    })

    it('tells the responses of several logins apart by their reset times', async () => {
        report({ five_hour: 82, seven_day: 41 })
        signIn('org-2')
        report({ five_hour: 83, seven_day: 41 })
        usage = { five_hour: answer(5, fiveHourReset + HOUR_MS), seven_day: answer(60, weekReset + HOUR_MS) }
        expect(await poll()).toEqual({ asked: true, used: { five_hour: 5, seven_day: 60 } })
        pass(MINUTE_MS)
        report({ five_hour: 6, seven_day: 60 }, { resetShift: HOUR_MS })
        expect(await poll()).toEqual({ asked: false, used: { five_hour: 6, seven_day: 60 } })

        signIn('org-3')
        report({ five_hour: 84, seven_day: 41 })
        report({ five_hour: 7, seven_day: 60 }, { resetShift: HOUR_MS })
        usage = { five_hour: answer(20, fiveHourReset + 2 * HOUR_MS), seven_day: answer(30, weekReset + 2 * HOUR_MS) }
        expect(await poll()).toEqual({ asked: true, used: { five_hour: 20, seven_day: 30 } })
        pass(MINUTE_MS)
        report({ five_hour: 21, seven_day: 31 }, { resetShift: 2 * HOUR_MS })
        expect(await poll()).toEqual({ asked: false, used: { five_hour: 21, seven_day: 31 } })

        signIn('org-1')
        report({ five_hour: 85, seven_day: 42 })
        report({ five_hour: 22, seven_day: 31 }, { resetShift: 2 * HOUR_MS })
        expect(await poll()).toEqual({ asked: false, used: { five_hour: 85, seven_day: 42 } })
    })
})
