import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const spawnMock = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:child_process')>()
    return { ...actual, spawn: spawnMock }
})

const home = vi.hoisted(() => ({ path: '/nonexistent' }))
vi.mock('node:os', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:os')>()
    return { ...actual, homedir: () => home.path }
})

const killMock = vi.hoisted(() => vi.fn())
vi.mock('@/utils/process', () => ({ killProcessByChildProcess: killMock }))

import { buildAgyAcpEnv } from '@/agy/utils/agyAcpBackend'
import * as agentAvailability from './agentAvailability'
import { _resetAgentQuotasCacheForTests, getAgentQuotasResponse, probeAgyQuota } from './agentQuotas'

const USAGE_JSON = JSON.stringify({ command: { name: 'usage', data: { groups: [] } } })
const CREDITS_JSON = JSON.stringify({ command: { name: 'credits', data: { remaining_credits: 10 } } })
const SIGNED_OUT_ERR = 'Error: Please sign in to view account usage.'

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
        home.path = mkdtempSync(join(tmpdir(), 'hapi-agy-quotas-home-'))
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
        rmSync(home.path, { recursive: true, force: true })
    })

    function writeUnifiedTokenFile() {
        const directory = join(home.path, '.gemini', 'antigravity-cli')
        mkdirSync(directory, { recursive: true })
        writeFileSync(join(directory, 'antigravity-oauth-token-unified'), '{}')
    }

    const agyAccount = async (refresh = false, env: NodeJS.ProcessEnv = {}) => {
        const response = getAgentQuotasResponse({ env, refresh })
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

    describe('agy 1.6 token-file storage fallback', () => {
        type SpawnRecord = { args: string[]; forceFile: string | undefined }

        function mockStorageAgy(options: {
            signedIn: ReadonlyArray<'default' | 'file'>
            usageDelayMs?: Partial<Record<'default' | 'file', number>>
            creditsDelayMs?: number
            fileUsageOutcome?: 'normal' | 'inconclusive' | 'hang'
        }): SpawnRecord[] {
            const calls: SpawnRecord[] = []
            spawnMock.mockImplementation((_command: string, args: string[], spawnOpts: { env: NodeJS.ProcessEnv }) => {
                const storage: 'default' | 'file' = spawnOpts.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE ? 'file' : 'default'
                calls.push({ args, forceFile: spawnOpts.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE })
                const child = Object.assign(new EventEmitter(), {
                    stdout: new EventEmitter(),
                    stderr: new EventEmitter(),
                    kill: vi.fn()
                })
                if (args[0] === 'usage') {
                    if (storage === 'file' && options.fileUsageOutcome === 'hang') {
                        return child
                    }
                    const delay = options.usageDelayMs?.[storage] ?? 100
                    setTimeout(() => {
                        if (storage === 'file' && options.fileUsageOutcome === 'inconclusive') {
                            child.stderr.emit('data', 'unexpected failure\n')
                            child.emit('close', 2)
                            return
                        }
                        if (options.signedIn.includes(storage)) {
                            child.stdout.emit('data', `${USAGE_JSON}\n`)
                            child.emit('close', 0)
                        } else {
                            child.stderr.emit('data', `${SIGNED_OUT_ERR}\n`)
                            child.emit('close', 1)
                        }
                    }, delay)
                } else {
                    const delay = options.creditsDelayMs ?? 100
                    setTimeout(() => {
                        if (options.signedIn.includes(storage)) {
                            child.stdout.emit('data', `${CREDITS_JSON}\n`)
                            child.emit('close', 0)
                        } else {
                            child.stderr.emit('data', `${SIGNED_OUT_ERR}\n`)
                            child.emit('close', 1)
                        }
                    }, delay)
                }
                return child
            })
            return calls
        }

        it('falls back to AGY_CLI_FORCE_FILE_TOKEN_STORAGE when default storage is signed out and a unified token file exists', async () => {
            writeUnifiedTokenFile()
            const calls = mockStorageAgy({ signedIn: ['file'] })

            const account = await agyAccount()
            expect(account).toMatchObject({ status: 'ok', creditsLabel: '10 G1 credits' })
            expect(calls).toEqual([
                { args: ['usage', '--json'], forceFile: undefined },
                { args: ['usage', '--json'], forceFile: 'true' },
                { args: ['-p', '/credits', '--output-format', 'json'], forceFile: 'true' }
            ])
            expect(buildAgyAcpEnv({}).AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('true')
        })

        it('prefers default keyring storage even when a unified token file exists', async () => {
            writeUnifiedTokenFile()
            const calls = mockStorageAgy({ signedIn: ['default', 'file'] })

            const account = await agyAccount()
            expect(account).toMatchObject({ status: 'ok', creditsLabel: '10 G1 credits' })
            expect(calls).toEqual([
                { args: ['usage', '--json'], forceFile: undefined },
                { args: ['-p', '/credits', '--output-format', 'json'], forceFile: undefined }
            ])
            expect(buildAgyAcpEnv({}).AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBeUndefined()
        })

        it('reports unauthenticated without running credits when both storages are signed out', async () => {
            writeUnifiedTokenFile()
            const calls = mockStorageAgy({ signedIn: [] })

            const account = await agyAccount()
            expect(account).toMatchObject({ status: 'unauthenticated' })
            expect(calls).toEqual([
                { args: ['usage', '--json'], forceFile: undefined },
                { args: ['usage', '--json'], forceFile: 'true' }
            ])
            expect(buildAgyAcpEnv({}).AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBeUndefined()
        })

        it('does not report signed out when the token-file usage check is inconclusive', async () => {
            writeUnifiedTokenFile()
            const calls = mockStorageAgy({ signedIn: [], fileUsageOutcome: 'inconclusive' })

            const account = await agyAccount()
            expect(account).toMatchObject({ status: 'error', note: 'Unable to parse Antigravity quota output' })
            expect(calls).toEqual([
                { args: ['usage', '--json'], forceFile: undefined },
                { args: ['usage', '--json'], forceFile: 'true' }
            ])
            expect(buildAgyAcpEnv({}).AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('true')
        })

        it('respects an explicit AGY_CLI_FORCE_FILE_TOKEN_STORAGE override without retrying', async () => {
            writeUnifiedTokenFile()
            const calls = mockStorageAgy({ signedIn: ['default'] })

            const account = await agyAccount(false, { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true' })
            expect(account).toMatchObject({ status: 'unauthenticated' })
            expect(calls).toEqual([
                { args: ['usage', '--json'], forceFile: 'true' }
            ])
        })

        it('completes a slow token-file fallback in the background and delivers it on refresh', async () => {
            writeUnifiedTokenFile()
            const calls = mockStorageAgy({
                signedIn: ['file'],
                usageDelayMs: { default: 10_000, file: 12_000 },
                creditsDelayMs: 2_000
            })

            expect(await agyAccount()).toMatchObject({ status: 'error', note: expect.stringContaining('refresh again') })
            await vi.advanceTimersByTimeAsync(10_000)

            const finished = await agyAccount(true)
            expect(finished).toMatchObject({ status: 'ok', creditsLabel: '10 G1 credits' })
            expect(finished?.note).toBeUndefined()
            expect(calls).toEqual([
                { args: ['usage', '--json'], forceFile: undefined },
                { args: ['usage', '--json'], forceFile: 'true' },
                { args: ['-p', '/credits', '--output-format', 'json'], forceFile: 'true' }
            ])
        })

        it('shares the 90s usage timeout budget across default and token-file checks', async () => {
            writeUnifiedTokenFile()
            const calls = mockStorageAgy({
                signedIn: [],
                usageDelayMs: { default: 50_000 },
                fileUsageOutcome: 'hang'
            })

            const readPromise = probeAgyQuota({})
            await vi.advanceTimersByTimeAsync(17_000)
            expect(await readPromise).toMatchObject({ status: 'error', note: expect.stringContaining('refresh again') })

            // Total elapsed reaches 90s (50s default + 40s remaining for file), not 140s.
            await vi.advanceTimersByTimeAsync(73_000)
            expect(await probeAgyQuota({}, { refresh: true })).toMatchObject({ status: 'error', note: expect.stringContaining('timed out') })
            expect(calls).toEqual([
                { args: ['usage', '--json'], forceFile: undefined },
                { args: ['usage', '--json'], forceFile: 'true' }
            ])
        })
    })
})
