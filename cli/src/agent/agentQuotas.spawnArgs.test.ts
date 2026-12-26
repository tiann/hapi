import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const spawnMock = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:child_process')>()
    return { ...actual, spawn: spawnMock }
})

const killMock = vi.hoisted(() => vi.fn())
vi.mock('@/utils/process', () => ({ killProcessByChildProcess: killMock }))

import * as agentAvailability from './agentAvailability'
import { _resetAgentQuotasCacheForTests, getAgentQuotasResponse } from './agentQuotas'

const USAGE_JSON = JSON.stringify({ command: { name: 'usage', data: { groups: [] } } })
const CREDITS_JSON = JSON.stringify({ command: { name: 'credits', data: { remaining_credits: 10 } } })

/** A fake agy whose commands answer after the given delays; a missing delay hangs. */
function mockAgy(delays: { usage?: number; credits?: number }): string[][] {
    const calls: string[][] = []
    spawnMock.mockImplementation((_command: string, args: string[]) => {
        calls.push(args)
        const child = Object.assign(new EventEmitter(), {
            stdout: new EventEmitter(),
            stderr: new EventEmitter(),
            kill: vi.fn()
        })
        const isUsage = args[0] === 'usage'
        const delay = isUsage ? delays.usage : delays.credits
        if (delay !== undefined) {
            setTimeout(() => {
                child.stdout.emit('data', `${isUsage ? USAGE_JSON : CREDITS_JSON}\n`)
                child.emit('close', 0)
            }, delay)
        }
        return child
    })
    return calls
}

describe('agy quota reads', () => {
    beforeEach(() => {
        _resetAgentQuotasCacheForTests()
        spawnMock.mockReset()
        killMock.mockReset().mockResolvedValue(false)
        vi.useFakeTimers()
        vi.spyOn(agentAvailability, 'getAgentAvailability').mockImplementation((agent) => ({
            agent,
            available: agent === 'agy'
        }))
    })
    afterEach(() => {
        vi.useRealTimers()
    })

    const agyAccount = async (refresh = false) => {
        const response = getAgentQuotasResponse({ env: {}, refresh })
        await vi.advanceTimersByTimeAsync(17_000)
        return (await response).accounts.find((account) => account.agent === 'agy')
    }

    it('reads usage before credits', async () => {
        const calls = mockAgy({ usage: 3_000, credits: 3_000 })
        const account = await agyAccount()
        expect(account).toMatchObject({ status: 'ok', creditsLabel: '10 G1 credits' })
        expect(calls).toEqual([['usage', '--json'], ['-p', '/credits', '--output-format', 'json']])
    })

    it('answers within 17s when agy is slower, then serves the finished read', async () => {
        const calls = mockAgy({ usage: 20_000, credits: 5_000 })
        expect(await agyAccount()).toMatchObject({ status: 'error', note: expect.stringContaining('refresh again') })

        // The read finishes in the background and replaces the cached answer. An
        // ordinary poll in between does not take it from the refresh.
        await vi.advanceTimersByTimeAsync(8_000)
        for (const refresh of [false, true]) {
            const finished = await agyAccount(refresh)
            expect(finished).toMatchObject({ status: 'ok', creditsLabel: '10 G1 credits' })
            expect(finished?.note).toBeUndefined()
        }
        expect(calls).toHaveLength(2)

        // The next refresh reads again; too slow, it shows that reading with its age.
        expect(await agyAccount(true)).toMatchObject({ status: 'ok', note: expect.stringContaining('min ago') })
    })

    it('reads again on the refresh after one that joined the late read', async () => {
        const calls = mockAgy({ usage: 20_000, credits: 1_000 })
        await agyAccount()
        expect((await agyAccount(true))?.note).toBeUndefined()
        expect(calls).toHaveLength(2)
        await agyAccount(true)
        expect(calls).toHaveLength(3)
    })

    it('shows a late failure on the next refresh, then tries again', async () => {
        const calls = mockAgy({})
        await agyAccount()
        await vi.advanceTimersByTimeAsync(75_000)
        expect(await agyAccount(true)).toMatchObject({ status: 'error', note: expect.stringContaining('timed out') })
        expect(calls).toHaveLength(1)
        await agyAccount(true)
        expect(calls).toHaveLength(2)
    })

    it('does not show a reading older than 15 minutes', async () => {
        mockAgy({ usage: 1_000, credits: 1_000 })
        expect((await agyAccount())?.status).toBe('ok')
        mockAgy({})
        await vi.advanceTimersByTimeAsync(15 * 60_000)
        expect((await agyAccount())?.status).toBe('error')
    })

    it('does not keep an old reading in the response cache past 15 minutes', async () => {
        mockAgy({ usage: 1_000, credits: 1_000 })
        await agyAccount()
        mockAgy({})
        await vi.advanceTimersByTimeAsync(857_000)
        // 14 min 50 s old when the slow refresh gives up, 15 min 5 s at the next poll.
        expect((await agyAccount(true))?.status).toBe('ok')
        await vi.advanceTimersByTimeAsync(15_000)
        expect((await agyAccount())?.status).toBe('error')
    })
})
