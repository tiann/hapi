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
        vi.spyOn(agentAvailability, 'getAgentAvailability').mockImplementation((agent) => ({ agent, available: true }))
        spawnMock.mockReset().mockImplementation(fakeClaude)
    })

    afterEach(() => {
        vi.useRealTimers()
        vi.restoreAllMocks()
        rmSync(home, { recursive: true, force: true })
    })

    function fakeClaude() {
        const stdout = new EventEmitter()
        const respond = (line: string) => {
            const { request_id, request } = JSON.parse(line)
            if (request.subtype === 'get_usage') usageReads += 1
            const response = {
                initialize: { account: { email: EMAIL, subscriptionType: 'Claude Max' } },
                get_status: { sections: [{ rows: [{ label: 'Email', value: EMAIL }] }] },
                get_usage: { rate_limits: usage }
            }[request.subtype as string]
            stdout.emit('data', `${JSON.stringify({ type: 'control_response', response: { request_id, response } })}\n`)
        }
        const stdin = Object.assign(new EventEmitter(), {
            write: (input: string) => queueMicrotask(() => input.trim().split('\n').forEach(respond))
        })
        return Object.assign(new EventEmitter(), { stdin, stdout, stderr: new EventEmitter() })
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

    /** A running session reports its windows, in percent. */
    function report(used: { five_hour?: number; seven_day: number }, topLevel: Record<string, unknown> = {}) {
        const observed = (percent: number, resetsAt: number) => ({ utilization: percent / 100, resetsAt: resetsAt / 1000 })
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

    it('does not wait for a window the plan lacks', async () => {
        report({ five_hour: 99, seven_day: 39 })
        pass(MINUTE_MS)
        usage = { five_hour: null, seven_day: answer(40, weekReset) }
        expect(await poll()).toEqual({ asked: true, used: { seven_day: 40 } })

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
})
