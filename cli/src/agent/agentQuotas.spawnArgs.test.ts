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

    it('returns an error during timed-out cleanup and keeps the guard until close', async () => {
        vi.useFakeTimers()
        let resolveKill!: (killed: boolean) => void
        killMock.mockImplementation(() => new Promise<boolean>((resolve) => {
            resolveKill = resolve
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

            // Cleanup is pending: the refresh must answer now instead of
            // waiting for the kill helper, and must not spawn another child.
            const pendingCleanup = startRefresh()
            await vi.advanceTimersByTimeAsync(0)
            expect.soft(pendingCleanup()).not.toBeNull()
            expect.soft(pendingCleanup()?.status).toBe('error')
            expect.soft(pendingCleanup()?.note).toContain('still stopping')
            expect.soft(children).toHaveLength(1)

            // A kill result of false did not confirm termination, so the
            // guard must survive until the child emits close.
            resolveKill(false)
            await vi.advanceTimersByTimeAsync(0)
            const falseKill = startRefresh()
            await vi.advanceTimersByTimeAsync(0)
            expect.soft(falseKill()).not.toBeNull()
            expect.soft(falseKill()?.status).toBe('error')
            expect.soft(children).toHaveLength(1)

            children[0].emit('close', null)
            await vi.advanceTimersByTimeAsync(0)
            startRefresh()
            expect.soft(children).toHaveLength(2)
        } finally {
            vi.useRealTimers()
            killMock.mockReset()
        }
    })
})
