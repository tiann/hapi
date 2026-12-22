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

    it('starts usage and credits together after models within the shared probe budget', async () => {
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
            expect(spawnTimes).toHaveLength(3)
            expect(spawnTimes[1] - startedAt).toBe(4_000)
            expect(spawnTimes[2] - startedAt).toBe(4_000)

            const settled: { result?: Awaited<ReturnType<typeof probeAgyQuota>>; at?: number } = {}
            void probe.then((value) => {
                settled.result = value
                settled.at = Date.now()
            })
            await vi.advanceTimersByTimeAsync(10_000)
            expect(settled.result).toBeDefined()
            expect(settled.result?.status).toBe('ok')
            expect(settled.at).toBe(startedAt + 14_000)
        } finally {
            vi.useRealTimers()
            killMock.mockReset()
        }
    })

    it('reads quotas from an agy whose usage and credits each take more than 5s', async () => {
        // Timings measured with agy 1.5.25: models ~4s, /usage ~6.2s, /credits ~5.2s.
        vi.useFakeTimers()
        killMock.mockResolvedValue(false)
        const delays: Record<string, number> = { models: 4_000, '/usage': 6_500, '/credits': 5_500 }
        spawnMock.mockImplementation((_command: string, args: string[]) => {
            const child = Object.assign(new EventEmitter(), {
                stdout: new EventEmitter(),
                stderr: new EventEmitter(),
                kill: vi.fn()
            })
            const key = args[0] === 'models' ? 'models' : args[1]
            const output = key === 'models' ? 'gemini-3-pro' : key === '/usage' ? USAGE_JSON : CREDITS_JSON
            setTimeout(() => {
                child.stdout.emit('data', `${output}\n`)
                child.emit('close', 0)
            }, delays[key])
            return child
        })

        try {
            const probe = probeAgyQuota({})
            await vi.advanceTimersByTimeAsync(10_500)
            const result = await probe
            expect(result.status).toBe('ok')
            expect(result.creditsLabel).toBe('10 G1 credits')
        } finally {
            vi.useRealTimers()
            killMock.mockReset()
        }
    })

    it('returns a usage error before a hung credits command settles', async () => {
        vi.useFakeTimers()
        killMock.mockResolvedValue(false)
        const creditsChildren: EventEmitter[] = []
        spawnMock.mockImplementation((_command: string, args: string[]) => {
            const child = Object.assign(new EventEmitter(), {
                stdout: new EventEmitter(),
                stderr: new EventEmitter(),
                kill: vi.fn()
            })
            if (args[0] === 'models') {
                queueMicrotask(() => {
                    child.stdout.emit('data', 'gemini-3-pro\n')
                    child.emit('close', 0)
                })
            } else if (args[1] === '/usage') {
                queueMicrotask(() => {
                    child.stdout.emit('data', 'not quota json\n')
                    child.emit('close', 0)
                })
            } else {
                creditsChildren.push(child)
            }
            return child
        })

        try {
            const startedAt = Date.now()
            const result = await probeAgyQuota({})

            expect(result.status).toBe('error')
            expect(result.note).toBe('Unable to parse Antigravity quota output')
            expect(Date.now() - startedAt).toBe(0)
            expect(creditsChildren).toHaveLength(1)
        } finally {
            vi.useRealTimers()
            killMock.mockReset()
        }
    })
})
