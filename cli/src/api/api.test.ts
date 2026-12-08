import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { configuration } from '@/configuration'

const axiosGetMock = vi.hoisted(() => vi.fn())
const axiosPostMock = vi.hoisted(() => vi.fn())

vi.mock('axios', () => ({
    default: {
        get: axiosGetMock,
        post: axiosPostMock,
        isAxiosError: (error: unknown) => Boolean((error as { isAxiosError?: boolean } | null)?.isAxiosError),
    }
}))

vi.mock('@/api/auth', () => ({
    getAuthToken: () => 'cli-token'
}))

import { ApiClient } from './api'
import { HUB_ENTRY_ENV_VAR, HubEntryManager, resetSharedHubEntryManagerForTests } from './hubEntryManager'
import { buildSpawnHubEntryEnv } from '@/runner/run'

const now = 1_710_000_000_000

function makeMachineRow(id = 'machine-1') {
    return {
        id,
        namespace: 'default',
        seq: 1,
        createdAt: now,
        updatedAt: now,
        active: true,
        activeAt: now,
        metadata: { host: 'test-host', platform: 'darwin', happyCliVersion: '1.0.0', homeDir: '/tmp', happyHomeDir: '/tmp/.hapi' },
        metadataVersion: 1,
        runnerState: null,
        runnerStateVersion: 0,
    }
}

function makeSessionRow(id = '11111111-1111-4111-8111-111111111111') {
    return {
        id,
        namespace: 'default',
        seq: 1,
        createdAt: now,
        updatedAt: now,
        active: true,
        activeAt: now,
        metadata: { path: '/tmp/project', host: 'test-host' },
        metadataVersion: 1,
        agentState: null,
        agentStateVersion: 0,
        thinking: false,
        thinkingAt: now,
        todos: [],
        model: null,
        modelReasoningEffort: null,
        effort: null,
        serviceTier: null,
    }
}

describe('ApiClient multi-entry REST failover', () => {
    const originalFallbackEnv = process.env.HAPI_API_FALLBACK_URLS
    const originalHubEntryEnv = process.env[HUB_ENTRY_ENV_VAR]

    beforeEach(() => {
        configuration._setApiUrl('https://primary.example/')
        configuration._setExtraHeaders({})
        delete process.env.HAPI_API_FALLBACK_URLS
        delete process.env[HUB_ENTRY_ENV_VAR]
        resetSharedHubEntryManagerForTests()
        axiosGetMock.mockReset()
        axiosPostMock.mockReset()
    })

    afterEach(() => {
        resetSharedHubEntryManagerForTests()
        if (originalFallbackEnv === undefined) delete process.env.HAPI_API_FALLBACK_URLS
        else process.env.HAPI_API_FALLBACK_URLS = originalFallbackEnv
        if (originalHubEntryEnv === undefined) delete process.env[HUB_ENTRY_ENV_VAR]
        else process.env[HUB_ENTRY_ENV_VAR] = originalHubEntryEnv
    })

    it('fails over getOrCreateMachine from unreachable primary to fallback and updates HubEntryManager', async () => {
        const manager = new HubEntryManager({
            primaryUrl: 'https://primary.example/',
            fallbackUrlsEnv: 'https://fallback-a.example/,https://fallback-b.example/',
            enablePrimaryProbe: false,
        })
        const calledUrls: string[] = []
        axiosPostMock.mockImplementation(async (url: string) => {
            calledUrls.push(url)
            if (url.startsWith('https://primary.example')) {
                throw Object.assign(new Error('connect ECONNREFUSED'), { isAxiosError: true, code: 'ECONNREFUSED' })
            }
            return { data: { machine: makeMachineRow('machine-failover') } }
        })

        const client = await ApiClient.create({ hubEntryManager: manager })
        const machine = await client.getOrCreateMachine({
            machineId: 'machine-failover',
            metadata: { host: 'test-host', platform: 'darwin', happyCliVersion: '1.0.0', homeDir: '/tmp', happyHomeDir: '/tmp/.hapi' },
        })

        expect(machine.id).toBe('machine-failover')
        expect(calledUrls).toEqual([
            'https://primary.example/cli/machines',
            'https://fallback-a.example/cli/machines',
        ])
        expect(manager.getActiveBaseUrl()).toBe('https://fallback-a.example')

        // Subsequent REST calls immediately use the promoted fallback entry.
        axiosGetMock.mockResolvedValueOnce({ data: { session: makeSessionRow() } })
        await client.getSession('11111111-1111-4111-8111-111111111111')
        expect(axiosGetMock).toHaveBeenCalledWith(
            'https://fallback-a.example/cli/sessions/11111111-1111-4111-8111-111111111111',
            expect.any(Object)
        )

        manager.dispose()
    })

    it('fails over getOrCreateSession when primary times out and honors HAPI_HUB_ENTRY as initial active entry', async () => {
        process.env.HAPI_API_FALLBACK_URLS = 'https://fallback-a.example,https://fallback-b.example'
        const calledUrls: string[] = []
        axiosPostMock.mockImplementation(async (url: string) => {
            calledUrls.push(url)
            if (url.startsWith('https://primary.example')) {
                throw Object.assign(new Error('timeout of 60000ms exceeded'), { isAxiosError: true, code: 'ECONNABORTED' })
            }
            return { data: { session: makeSessionRow() } }
        })

        const client = await ApiClient.create()
        const session = await client.getOrCreateSession({
            tag: 'test-session',
            metadata: { path: '/tmp/project', host: 'test-host' },
            state: null,
        })

        expect(session.id).toBe('11111111-1111-4111-8111-111111111111')
        expect(calledUrls).toEqual([
            'https://primary.example/cli/sessions',
            'https://fallback-a.example/cli/sessions',
        ])
        expect(client.getHubEntryManager().getActiveBaseUrl()).toBe('https://fallback-a.example')

        // A freshly spawned child that inherits HAPI_HUB_ENTRY starts straight on fallback-b.
        resetSharedHubEntryManagerForTests()
        process.env[HUB_ENTRY_ENV_VAR] = 'https://fallback-b.example/'
        axiosPostMock.mockReset()
        axiosPostMock.mockResolvedValueOnce({ data: { session: makeSessionRow() } })

        const childClient = await ApiClient.create()
        await childClient.getOrCreateSession({
            tag: 'child-session',
            metadata: { path: '/tmp/project', host: 'test-host' },
            state: null,
        })
        expect(axiosPostMock).toHaveBeenCalledWith(
            'https://fallback-b.example/cli/sessions',
            expect.any(Object),
            expect.any(Object)
        )
    })

    it('does not fail over getOrCreateSession on non-network 4xx responses', async () => {
        process.env.HAPI_API_FALLBACK_URLS = 'https://fallback-a.example'
        axiosPostMock.mockRejectedValueOnce({ isAxiosError: true, response: { status: 401 } })

        const client = await ApiClient.create()
        await expect(
            client.getOrCreateSession({
                tag: 'auth-fail',
                metadata: { path: '/tmp/project', host: 'test-host' },
                state: null,
            })
        ).rejects.toMatchObject({ response: { status: 401 } })
        expect(axiosPostMock).toHaveBeenCalledTimes(1)
    })

    it('buildSpawnHubEntryEnv passes active HAPI_HUB_ENTRY and preserves full HAPI_API_FALLBACK_URLS', () => {
        const manager = new HubEntryManager({
            primaryUrl: 'https://primary.example/',
            fallbackUrlsEnv: 'https://fallback-a.example/,https://fallback-b.example/',
            enablePrimaryProbe: false,
        })
        manager.selectEntry('https://fallback-a.example', 'manual')

        const env = buildSpawnHubEntryEnv(manager.getActiveBaseUrl(), manager, {})
        expect(env).toEqual({
            [HUB_ENTRY_ENV_VAR]: 'https://fallback-a.example',
            HAPI_API_FALLBACK_URLS: 'https://fallback-a.example,https://fallback-b.example',
        })

        manager.dispose()
    })
})
