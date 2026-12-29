import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const spawnMock = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:child_process')>()
    return { ...actual, spawn: spawnMock }
})

import type { SDKMessage } from '@/claude/sdk'
import { SDKToLogConverter } from '@/claude/utils/sdkToLogConverter'
import * as agentAvailability from './agentAvailability'
import { _resetAgentQuotasCacheForTests, probeClaudeQuota, recordClaudeRateLimitEvent } from './agentQuotas'

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const EMAIL = 'user@example.com'

describe('Claude usage reads', () => {
    let env: NodeJS.ProcessEnv
    let home: string
    let usage: Record<string, { utilization: number; resets_at: string | null } | null> | null
    let usageReads: number
    let beforeAnswer: ((claude: EventEmitter) => void) | null
    let fiveHourReset: number
    let weekReset: number

    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date'] })
        _resetAgentQuotasCacheForTests()
        home = mkdtempSync(join(tmpdir(), 'hapi-claude-usage-'))
        env = { HOME: home, HAPI_HOME: home, HAPI_CLAUDE_PATH: '/fake/claude' }
        signIn('org-1')
        fiveHourReset = Date.now() + 4 * HOUR_MS
        weekReset = Date.now() + 72 * HOUR_MS
        usage = { five_hour: answer(12, fiveHourReset), seven_day: answer(40, weekReset) }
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
        const respond = ({ request_id, request }: { request_id: string; request: { subtype: string } }) => {
            const response = {
                initialize: { account: { email: EMAIL, subscriptionType: 'Claude Max' } },
                get_status: { sections: [{ rows: [{ label: 'Email', value: EMAIL }] }] },
                get_usage: { rate_limits: usage }
            }[request.subtype]
            stdout.emit('data', `${JSON.stringify({ type: 'control_response', response: { request_id, response } })}\n`)
        }
        const stdin = Object.assign(new EventEmitter(), {
            write: (input: string) => queueMicrotask(() => {
                const requests = input.trim().split('\n').map((line) => JSON.parse(line))
                if (requests.some(({ request }) => request.subtype === 'get_usage')) usageReads += 1
                beforeAnswer?.(claude)
                requests.forEach(respond)
            })
        })
        const claude = Object.assign(new EventEmitter(), { stdin, stdout, stderr: new EventEmitter() })
        return claude
    }

    function signIn(organizationUuid: string) {
        const oauthAccount = { emailAddress: EMAIL, organizationUuid }
        writeFileSync(join(home, '.claude.json'), JSON.stringify({ oauthAccount }))
    }

    function answer(utilization: number, resetsAt: number) {
        return { utilization, resets_at: new Date(resetsAt).toISOString() }
    }

    function pass(ms: number) {
        vi.setSystemTime(Date.now() + ms)
    }

    /** A running session starts a turn. */
    function startTurn() {
        vi.stubEnv('HOME', home)
        for (const name of ['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY']) {
            vi.stubEnv(name, '')
        }
        const converter = new SDKToLogConverter({ sessionId: 'session', cwd: home })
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
        recordClaudeRateLimitEvent({
            status: 'allowed',
            unifiedWindows: {
                ...(used.five_hour === undefined ? {} : { five_hour: observed(used.five_hour, fiveHourReset) }),
                seven_day: observed(used.seven_day, weekReset)
            },
            ...topLevel
        }, env)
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

    it('does not ask after a runner restart while the events are recent', async () => {
        report({ five_hour: 13, seven_day: 41 })
        _resetAgentQuotasCacheForTests()
        expect(await poll()).toEqual({ asked: false, used: { five_hour: 13, seven_day: 41 } })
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

    it('does not wait for a window the plan lacks', async () => {
        report({ five_hour: 99, seven_day: 39 })
        pass(MINUTE_MS)
        usage = { five_hour: null, seven_day: answer(40, weekReset) }
        expect(await poll(true)).toEqual({ asked: true, used: { seven_day: 40 } })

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

    it('asks again when the login changes during a read', async () => {
        const firstUsage = usage
        beforeAnswer = () => {
            beforeAnswer = null
            signIn('org-2')
            usage = { five_hour: answer(50, fiveHourReset + HOUR_MS), seven_day: answer(60, weekReset + HOUR_MS) }
        }
        expect(await poll()).toEqual({ asked: true, used: { five_hour: 50, seven_day: 60 } })

        signIn('org-1')
        usage = firstUsage
        expect(await poll()).toEqual({ asked: true, used: { five_hour: 12, seven_day: 40 } })
    })

    it('ignores a first response that can be from before a login change', async () => {
        startTurn()
        signIn('org-2')
        report({ five_hour: 82, seven_day: 41 })
        usage = { five_hour: answer(5, fiveHourReset + HOUR_MS), seven_day: answer(60, weekReset + HOUR_MS) }
        expect(await poll()).toEqual({ asked: true, used: { five_hour: 5, seven_day: 60 } })

        pass(9 * MINUTE_MS)
        report({ five_hour: 6, seven_day: 60 }, { resetShift: HOUR_MS })
        expect(await poll()).toEqual({ asked: false, used: { five_hour: 5, seven_day: 60 } })
        // By now Claude has given up on every request from before.
        pass(MINUTE_MS)
        report({ five_hour: 7, seven_day: 61 }, { resetShift: HOUR_MS })
        expect(await poll()).toEqual({ asked: false, used: { five_hour: 7, seven_day: 61 } })
    })

    it('tells the responses of two logins apart by their reset times', async () => {
        report({ five_hour: 82, seven_day: 41 })
        signIn('org-2')
        report({ five_hour: 83, seven_day: 41 })
        usage = { five_hour: answer(5, fiveHourReset + HOUR_MS), seven_day: answer(60, weekReset + HOUR_MS) }
        expect(await poll()).toEqual({ asked: true, used: { five_hour: 5, seven_day: 60 } })
        pass(MINUTE_MS)
        report({ five_hour: 6, seven_day: 60 }, { resetShift: HOUR_MS })
        expect(await poll()).toEqual({ asked: false, used: { five_hour: 6, seven_day: 60 } })

        // Now both earlier logins can still get responses.
        signIn('org-3')
        report({ five_hour: 84, seven_day: 41 })
        usage = { five_hour: answer(20, fiveHourReset + 2 * HOUR_MS), seven_day: answer(30, weekReset + 2 * HOUR_MS) }
        expect(await poll()).toEqual({ asked: true, used: { five_hour: 20, seven_day: 30 } })
    })
})
