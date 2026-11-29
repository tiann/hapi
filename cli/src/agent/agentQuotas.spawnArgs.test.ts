import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const spawnMock = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:child_process')>()
    return { ...actual, spawn: spawnMock }
})

const killMock = vi.hoisted(() => vi.fn())
vi.mock('@/utils/process', () => ({ killProcessByChildProcess: killMock }))

import * as agentAvailability from './agentAvailability'
import { _resetAgentQuotasCacheForTests, probeAgyQuota } from './agentQuotas'

const USAGE_JSON = JSON.stringify({ command: { name: 'usage', data: { groups: [] } } })
const CREDITS_JSON = JSON.stringify({ command: { name: 'credits', data: { remaining_credits: 10 } } })

type SpawnCall = { command: string; args: string[] }

function respondingChild(output: string) {
    const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        kill: vi.fn()
    })
    queueMicrotask(() => {
        child.stdout.emit('data', `${output}\n`)
        child.emit('close', 0)
    })
    return child
}

describe('agy quota subprocess arguments', () => {
    beforeEach(() => {
        _resetAgentQuotasCacheForTests()
        spawnMock.mockReset()
        vi.spyOn(agentAvailability, 'getAgentAvailability').mockImplementation((agent) => ({
            agent,
            available: agent === 'agy'
        }))
    })

    it('sends models, usage, and credits as separate calls with their full arguments', async () => {
        const calls: SpawnCall[] = []
        spawnMock.mockImplementation((command: string, args: string[]) => {
            calls.push({ command, args })
            if (args[0] === 'models') return respondingChild('gemini-3-pro')
            if (args[1] === '/usage') return respondingChild(USAGE_JSON)
            if (args[1] === '/credits') return respondingChild(CREDITS_JSON)
            throw new Error(`Unexpected agy arguments: ${args.join(' ')}`)
        })

        const result = await probeAgyQuota({})

        expect(result.status).toBe('ok')
        expect(calls).toEqual([
            { command: 'agy', args: ['models'] },
            { command: 'agy', args: ['-p', '/usage', '--output-format', 'json'] },
            { command: 'agy', args: ['-p', '/credits', '--output-format', 'json'] }
        ])
    })

    it('returns an error during timed-out cleanup and guards until termination is confirmed', async () => {
        vi.useFakeTimers()
        const killResolvers: Array<(killed: boolean) => void> = []
        killMock.mockImplementation(() => new Promise<boolean>((resolve) => {
            killResolvers.push(resolve)
        }))
        const children: Array<EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => void }> = []
        spawnMock.mockImplementation(() => {
            const child = Object.assign(new EventEmitter(), {
                stdout: new EventEmitter(),
                stderr: new EventEmitter(),
                kill: vi.fn()
            })
            children.push(child)
            return child
        })

        const startRefresh = () => {
            let result: Awaited<ReturnType<typeof probeAgyQuota>> | null = null
            void probeAgyQuota({}, { refresh: true }).then((value) => {
                result = value
            })
            return (): Awaited<ReturnType<typeof probeAgyQuota>> | null => result
        }

        try {
            const timedOut = probeAgyQuota({})
            await vi.advanceTimersByTimeAsync(5_000)
            expect((await timedOut).status).toBe('error')
            expect(children).toHaveLength(1)
            // The rejected response reaches the caller before tree cleanup starts.
            expect(killMock).not.toHaveBeenCalled()
            await vi.advanceTimersByTimeAsync(1)
            expect(killResolvers).toHaveLength(1)

            // Cleanup is pending: the refresh must answer now instead of
            // waiting for the kill helper, and must not spawn another child.
            const pendingCleanup = startRefresh()
            await vi.advanceTimersByTimeAsync(0)
            expect(pendingCleanup()).not.toBeNull()
            expect(pendingCleanup()?.status).toBe('error')
            expect(pendingCleanup()?.note).toContain('still stopping')
            expect(children).toHaveLength(1)

            // An unconfirmed kill keeps the guard and is retried while the
            // child is alive.
            killResolvers[0](false)
            await vi.advanceTimersByTimeAsync(1)
            const falseKill = startRefresh()
            await vi.advanceTimersByTimeAsync(1)
            expect(falseKill()?.note).toContain('still stopping')
            expect(children).toHaveLength(1)
            await vi.advanceTimersByTimeAsync(2_000)
            expect(killResolvers).toHaveLength(2)
            killResolvers[1](false)
            await vi.advanceTimersByTimeAsync(1)

            // Child close releases the guard even after unconfirmed kills.
            children[0].emit('close', null)
            await vi.advanceTimersByTimeAsync(1)
            startRefresh()
            await vi.advanceTimersByTimeAsync(1)
            expect(children).toHaveLength(2)

            // A confirmed kill releases the guard on the next timed-out child.
            await vi.advanceTimersByTimeAsync(5_000)
            expect(killResolvers).toHaveLength(3)
            killResolvers[2](true)
            await vi.advanceTimersByTimeAsync(1)
            startRefresh()
            await vi.advanceTimersByTimeAsync(1)
            expect(children).toHaveLength(3)
        } finally {
            vi.useRealTimers()
            killMock.mockReset()
        }
    })

    it('keeps a full credits timeout after slow models and usage within the shared probe budget', async () => {
        vi.useFakeTimers()
        killMock.mockResolvedValue(false)
        const spawnTimes: number[] = []
        spawnMock.mockImplementation((_command: string, args: string[]) => {
            spawnTimes.push(Date.now())
            const child = Object.assign(new EventEmitter(), {
                stdout: new EventEmitter(),
                stderr: new EventEmitter(),
                kill: vi.fn()
            })
            const output = args[0] === 'models' ? 'gemini-3-pro' : args[1] === '/usage' ? USAGE_JSON : null
            if (output) {
                setTimeout(() => {
                    child.stdout.emit('data', `${output}\n`)
                    child.emit('close', 0)
                }, 4_000)
            }
            return child
        })

        try {
            const startedAt = Date.now()
            const probe = probeAgyQuota({})
            await vi.advanceTimersByTimeAsync(4_000)
            expect(spawnTimes).toHaveLength(2)
            await vi.advanceTimersByTimeAsync(4_000)
            expect(spawnTimes).toHaveLength(3)
            expect(spawnTimes[2] - startedAt).toBe(8_000)

            const settled: { result?: Awaited<ReturnType<typeof probeAgyQuota>>; at?: number } = {}
            void probe.then((value) => {
                settled.result = value
                settled.at = Date.now()
            })
            await vi.advanceTimersByTimeAsync(5_000)
            expect(settled.result).toBeDefined()
            expect(settled.result?.status).toBe('ok')
            expect(settled.at).toBe(startedAt + 13_000)
        } finally {
            vi.useRealTimers()
            killMock.mockReset()
        }
    })
})
