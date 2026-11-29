import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const spawnMock = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:child_process')>()
    return { ...actual, spawn: spawnMock }
})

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
})
