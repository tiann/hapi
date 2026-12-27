import { describe, expect, it, mock } from 'bun:test'
import { AI_SEARCH_CLEANUP_TIMEOUT_MS, AI_SEARCH_CLIENT_TIMEOUT_MS, MACHINE_CAPABILITIES } from '@hapi/protocol'
import {
    AiSessionSearchError,
    buildAiSearchCandidates,
    readAiSearchProviderConfig,
    resolveAiSearchAgents,
    runAiSearchViaProvider,
    runAiSessionSearch,
    type AiSearchEngineLike
} from './aiSessionSearch'
import type { Machine, Session } from './syncEngine'

function makeMachine(id: string, active = true, capabilities: string[] = [
    MACHINE_CAPABILITIES.AiSessionSearch,
    MACHINE_CAPABILITIES.AgentAvailability
]): Machine {
    return {
        id,
        namespace: 'default',
        active,
        activeAt: 1000,
        updatedAt: 1000,
        createdAt: 1000,
        metadata: {
            host: id,
            platform: 'linux',
            capabilities
        }
    } as unknown as Machine
}

function makeSession(id: string, name: string, updatedAt: number): Session {
    return {
        id,
        namespace: 'default',
        active: false,
        activeAt: updatedAt,
        updatedAt,
        createdAt: updatedAt,
        metadata: {
            name,
            flavor: 'codex',
            path: '/home/user/hapi'
        }
    } as unknown as Session
}

function singleHitEngine(runAiSearchPrompt: AiSearchEngineLike['runAiSearchPrompt']): AiSearchEngineLike {
    return {
        getMachinesByNamespace: () => [makeMachine('m1')],
        getSessionsByNamespace: () => [makeSession('s-1', 'Timeout work', 1)],
        searchSessionContent: () => [{
            sessionId: 's-1', messageId: 'm-1', role: 'assistant', seq: 1, createdAt: 1,
            snippet: 'timeout elsewhere', truncated: false
        }],
        hasSessionMessage: () => true,
        getAgentAvailability: async () => ({ agents: [{ agent: 'claude', available: true }] }),
        runAiSearchPrompt
    }
}

describe('hub aiSessionSearch', () => {
    it('reads dedicated HAPI_AI_SEARCH_PROVIDER_* config and falls back to HAPI_TITLE_PROVIDER_*', () => {
        expect(readAiSearchProviderConfig({
            HAPI_TITLE_PROVIDER_BASE_URL: 'https://title.example/v1',
            HAPI_TITLE_PROVIDER_API_KEY: 'k1',
            HAPI_TITLE_PROVIDER_MODEL: 'gpt-title'
        })).toMatchObject({
            baseUrl: 'https://title.example/v1',
            apiKey: 'k1',
            model: 'gpt-title'
        })

        expect(readAiSearchProviderConfig({
            HAPI_TITLE_PROVIDER_BASE_URL: 'https://title.example/v1',
            HAPI_TITLE_PROVIDER_API_KEY: 'k1',
            HAPI_TITLE_PROVIDER_MODEL: 'gpt-title',
            HAPI_AI_SEARCH_PROVIDER_BASE_URL: 'https://search.example/v1',
            HAPI_AI_SEARCH_PROVIDER_API_KEY: 'k2',
            HAPI_AI_SEARCH_PROVIDER_MODEL: 'gpt-search',
            HAPI_AI_SEARCH_PROVIDER_REASONING_EFFORT: 'low'
        })).toMatchObject({
            baseUrl: 'https://search.example/v1',
            apiKey: 'k2',
            model: 'gpt-search',
            reasoningEffort: 'low'
        })
    })

    it('prefers the hub provider, then the first available CLI', async () => {
        const engine: AiSearchEngineLike = {
            getMachinesByNamespace: () => [makeMachine('m1')],
            getSessionsByNamespace: () => [],
            searchSessionContent: () => [],
            hasSessionMessage: () => true,
            getAgentAvailability: async () => ({
                agents: [
                    { agent: 'codex', available: true },
                    { agent: 'claude', available: false, reason: 'not_found' },
                    { agent: 'pi', available: true }
                ]
            }),
            runAiSearchPrompt: mock()
        }

        const withoutProvider = await resolveAiSearchAgents(engine, 'default', 'auto', { pi: 'openai/gpt-5-mini' }, {
            providerConfig: null
        })
        expect(withoutProvider.resolvedAgent).toBe('pi')
        expect(withoutProvider.resolvedModel).toBe('openai/gpt-5-mini')
        expect(withoutProvider.agents.map((a) => a.agent)).toEqual(['provider', 'claude', 'pi', 'codex', 'agy'])

        const withProvider = await resolveAiSearchAgents(engine, 'default', 'auto', {}, {
            providerConfig: { baseUrl: 'https://search.example/v1', apiKey: 'k', model: 'gpt-fast' }
        })
        expect(withProvider.resolvedAgent).toBe('provider')
        expect(withProvider.resolvedModel).toBe('gpt-fast')
    })

    it('ranks via the text-only OpenAI-compatible provider without invoking a runner', async () => {
        const sessions = [
            makeSession('s-old', 'Fix AGY timeout race', 100),
            makeSession('s-new', 'Update docs typo', 900)
        ]
        const runAiSearchPrompt = mock(async () => ({ ok: true, text: '{}' }))
        const providerFetch = mock(async (_input: string | URL | Request, init?: RequestInit) => {
            const payload = JSON.parse(String(init?.body)) as { model: string; tools?: unknown }
            expect(payload.model).toBe('gpt-fast')
            expect(payload.tools).toBeUndefined()
            return new Response(JSON.stringify({
                choices: [{
                    message: {
                        content: JSON.stringify({
                            results: [{ sessionId: 's-old', messageId: 'm-99', score: 0.95, reason: 'Matched timeout fix' }]
                        })
                    }
                }]
            }), { status: 200, headers: { 'content-type': 'application/json' } })
        })

        const engine: AiSearchEngineLike = {
            getMachinesByNamespace: () => [],
            getSessionsByNamespace: () => sessions,
            searchSessionContent: (query) => query.toLowerCase().includes('timeout')
                ? [{
                    sessionId: 's-old',
                    messageId: 'm-99',
                    role: 'assistant',
                    seq: 4,
                    createdAt: 100,
                    snippet: 'Resolved AGY timeout race condition',
                    truncated: false
                }]
                : [],
            hasSessionMessage: () => true,
            getAgentAvailability: async () => ({ agents: [] }),
            runAiSearchPrompt
        }

        const outcome = await runAiSessionSearch(engine, {
            namespace: 'default',
            query: 'agy timeout',
            configuredAgent: 'provider',
            providerConfig: { baseUrl: 'https://search.example/v1', apiKey: 'k', model: 'gpt-fast' },
            providerFetch
        })

        expect(runAiSearchPrompt).not.toHaveBeenCalled()
        expect(providerFetch).toHaveBeenCalledTimes(1)
        expect(outcome.agent).toBe('provider')
        expect(outcome.machineId).toBe('hub')
        expect(outcome.results[0]?.session.id).toBe('s-old')
    })

    it('applies the configured provider timeout', async () => {
        const engine: AiSearchEngineLike = {
            getMachinesByNamespace: () => [],
            getSessionsByNamespace: () => [makeSession('s1', 'Fix timeout', 100)],
            searchSessionContent: () => [],
            hasSessionMessage: () => true,
            getAgentAvailability: async () => ({ agents: [] }),
            runAiSearchPrompt: mock()
        }
        const startedAt = Date.now()
        await expect(runAiSessionSearch(engine, {
            namespace: 'default',
            query: 'timeout',
            configuredAgent: 'provider',
            providerConfig: { baseUrl: 'https://search.example/v1', apiKey: 'k', model: 'gpt-fast', timeoutMs: 20 },
            providerFetch: (_input, init) => new Promise((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
            })
        })).rejects.toBeInstanceOf(AiSessionSearchError)
        expect(Date.now() - startedAt).toBeLessThan(2_000)
    })

    it('reports when the hub provider is the reused title provider', async () => {
        const engine: AiSearchEngineLike = {
            getMachinesByNamespace: () => [],
            getSessionsByNamespace: () => [],
            searchSessionContent: () => [],
            hasSessionMessage: () => true,
            getAgentAvailability: async () => ({ agents: [] }),
            runAiSearchPrompt: mock()
        }
        const title = {
            HAPI_TITLE_PROVIDER_BASE_URL: 'https://title.example/v1',
            HAPI_TITLE_PROVIDER_API_KEY: 'k1',
            HAPI_TITLE_PROVIDER_MODEL: 'gpt-title'
        }
        const reused = await resolveAiSearchAgents(engine, 'default', 'auto', {}, {
            providerConfig: readAiSearchProviderConfig(title)
        })
        expect(reused.agents[0]).toMatchObject({ agent: 'provider', usesTitleProvider: true })

        const dedicated = await resolveAiSearchAgents(engine, 'default', 'auto', {}, {
            providerConfig: readAiSearchProviderConfig({
                ...title,
                HAPI_AI_SEARCH_PROVIDER_BASE_URL: 'https://search.example/v1',
                HAPI_AI_SEARCH_PROVIDER_API_KEY: 'k2',
                HAPI_AI_SEARCH_PROVIDER_MODEL: 'gpt-search'
            })
        })
        expect(dedicated.agents[0]).not.toHaveProperty('usesTitleProvider')
    })

    it('ranks a scope larger than one index query with a single model call, in ranker order', async () => {
        const sessions = Array.from({ length: 9_000 }, (_, index) => makeSession(`session-${index}-${'x'.repeat(32)}`, `Work ${index}`, index))
        const scope = sessions.slice(1).map((session) => session.id)
        const first = scope[0]!
        const last = scope.at(-1)!
        const chunkSizes: number[] = []
        const providerFetch = mock(async () => new Response(JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ results: [
                { sessionId: first, score: 0.2 }, { sessionId: last, score: 0.9 }
            ] }) } }]
        })))
        const outcome = await runAiSessionSearch({
            getMachinesByNamespace: () => [],
            getSessionsByNamespace: () => sessions,
            searchSessionContent: (_term, _namespace, _limit, ids) => {
                chunkSizes.push(JSON.stringify(ids).length)
                return (ids ?? []).filter((id) => id === first || id === last).map((sessionId) => ({
                    sessionId, messageId: `m-${sessionId}`, role: 'user' as const, seq: 1, createdAt: 1, snippet: 'needle', truncated: false
                }))
            },
            hasSessionMessage: () => true,
            getAgentAvailability: async () => ({ agents: [] }),
            runAiSearchPrompt: mock()
        }, {
            namespace: 'default',
            query: 'needle',
            sessionIds: scope,
            configuredAgent: 'provider',
            providerConfig: { baseUrl: 'https://search.example/v1', apiKey: 'k', model: 'gpt-fast' },
            providerFetch
        })
        expect(chunkSizes.length).toBeGreaterThan(1)
        expect(Math.max(...chunkSizes)).toBeLessThanOrEqual(256 * 1024)
        expect(providerFetch).toHaveBeenCalledTimes(1)
        expect(outcome.results.map((result) => result.session.id)).toEqual([first, last])
    })

    it('searches every keyword and keeps room for the most selective one', () => {
        const sessions = Array.from({ length: 61 }, (_, index) => makeSession(`s${index}`, 'Untitled', index))
        const hit = (index: number) => ({
            sessionId: `s${index}`, messageId: `m${index}`, role: 'user' as const, seq: 1, createdAt: 1, snippet: 'hit', truncated: false
        })
        const offsets: Record<string, number> = { alpha: 0, bravo: 20, charlie: 40 }
        const candidates = buildAiSearchCandidates({
            searchSessionContent: (term) => term === 'ERR-9041'
                ? [hit(60)]
                : term in offsets
                    ? Array.from({ length: 20 }, (_, index) => hit(offsets[term]! + index))
                    : []
        }, 'default', sessions, 'alpha bravo charlie ERR-9041')
        expect(candidates.contentMatches).toHaveLength(60)
        expect(candidates.contentMatches[0]?.messageId).toBe('m60')
    })

    it('refuses to send history to a ranker other than the disclosed one', async () => {
        const available = new Set(['claude', 'pi'])
        const runAiSearchPrompt = mock(async () => ({ ok: true, text: '{"results":[]}' }))
        const engine: AiSearchEngineLike = {
            getMachinesByNamespace: () => [{ ...makeMachine('m2'), activeAt: 2_000 }, makeMachine('m1')],
            getSessionsByNamespace: () => [makeSession('s1', 'Fix timeout', 100)],
            searchSessionContent: () => [],
            hasSessionMessage: () => true,
            getAgentAvailability: async () => ({ agents: ['claude', 'pi'].map((agent) => ({ agent, available: available.has(agent) })) }),
            runAiSearchPrompt
        }
        const search = () => runAiSessionSearch(engine, {
            namespace: 'default',
            query: 'timeout',
            providerConfig: null,
            expectedRanker: { agent: 'claude', model: null, machineId: 'm1' }
        })
        // The disclosed runner is kept even though another is now more recent.
        await search()
        expect(runAiSearchPrompt.mock.calls[0] as unknown[]).toContain('m1')

        available.delete('claude')
        await expect(search()).rejects.toMatchObject({ code: 'ranker_changed', status: 409 })
        expect(runAiSearchPrompt).toHaveBeenCalledTimes(1)
    })

    it('rejects a stale submission when only the provider URL changed', async () => {
        const providerFetch = mock(async () => new Response(JSON.stringify({
            choices: [{ message: { content: '{"results":[]}' } }]
        })))
        const engine: AiSearchEngineLike = {
            getMachinesByNamespace: () => [],
            getSessionsByNamespace: () => [makeSession('s1', 'Fix timeout', 100)],
            searchSessionContent: () => [],
            hasSessionMessage: () => true,
            getAgentAvailability: async () => ({ agents: [] }),
            runAiSearchPrompt: mock()
        }
        const config = (baseUrl: string) => ({ baseUrl, apiKey: 'secret-key', model: 'gpt-fast' })
        const shown = await resolveAiSearchAgents(engine, 'default', 'auto', {}, {
            providerConfig: config('https://user:pass@one.example/v1')
        })
        const status = shown.agents[0]!
        expect(status.endpointHost).toBe('one.example')
        expect(JSON.stringify(shown)).not.toMatch(/pass|secret-key/)

        const search = (baseUrl: string) => runAiSessionSearch(engine, {
            namespace: 'default',
            query: 'timeout',
            providerConfig: config(baseUrl),
            providerFetch,
            expectedRanker: { agent: 'provider', model: 'gpt-fast', endpointId: status.endpointId }
        })
        await expect(search('https://two.example/v1')).rejects.toMatchObject({ status: 409 })
        expect(providerFetch).not.toHaveBeenCalled()
        await search('https://one.example/v1/')
        expect(providerFetch).toHaveBeenCalledTimes(1)
    })

    it('sends history nowhere when the dedicated provider is only partly configured', async () => {
        const title = {
            HAPI_TITLE_PROVIDER_BASE_URL: 'https://title.example/v1',
            HAPI_TITLE_PROVIDER_API_KEY: 'k1',
            HAPI_TITLE_PROVIDER_MODEL: 'gpt-title'
        }
        const local = { HAPI_AI_SEARCH_PROVIDER_BASE_URL: 'http://localhost:1234/v1', HAPI_AI_SEARCH_PROVIDER_MODEL: 'm' }
        const providerFetch = mock(async () => new Response('{}'))
        const runAiSearchPrompt = mock(async () => ({ ok: true, text: '{"results":[]}' }))
        const engine: AiSearchEngineLike = {
            getMachinesByNamespace: () => [makeMachine('m1')],
            getSessionsByNamespace: () => [makeSession('s1', 'Fix timeout', 100)],
            searchSessionContent: () => [],
            hasSessionMessage: () => true,
            getAgentAvailability: async () => ({ agents: [{ agent: 'claude', available: true }] }),
            runAiSearchPrompt
        }
        const search = (env: Record<string, string>, configuredAgent: 'auto' | 'provider' | 'claude') =>
            runAiSessionSearch(engine, { namespace: 'default', query: 'timeout', env, configuredAgent, providerFetch })

        for (const env of [
            { ...title, ...local },
            { ...title, ...local, HAPI_AI_SEARCH_PROVIDER_API_KEY: 'k', HAPI_AI_SEARCH_PROVIDER_BASE_URL: 'localhost' }
        ]) {
            await expect(search(env, 'auto')).rejects.toThrow('misconfigured')
            await expect(search(env, 'provider')).rejects.toThrow('misconfigured')
        }
        expect(providerFetch).not.toHaveBeenCalled()
        expect(runAiSearchPrompt).not.toHaveBeenCalled()
        expect(await resolveAiSearchAgents(engine, 'default', 'auto', {}, { env: { ...title, ...local }, rankerOnly: true }))
            .toMatchObject({ resolvedAgent: null, agents: [{ agent: 'provider', available: false, reason: 'misconfigured' }] })

        // A CLI the user picked does not depend on the provider.
        await search({ ...title, ...local }, 'claude')
        expect(runAiSearchPrompt).toHaveBeenCalledTimes(1)
    })

    it('does not wait for runners when the hub provider ranks', async () => {
        const getAgentAvailability = mock(() => new Promise<never>(() => {}))
        const engine: AiSearchEngineLike = {
            getMachinesByNamespace: () => [makeMachine('m1')],
            getSessionsByNamespace: () => [makeSession('s1', 'Fix timeout', 100)],
            searchSessionContent: () => [],
            hasSessionMessage: () => true,
            getAgentAvailability,
            runAiSearchPrompt: mock()
        }
        const providerConfig = { baseUrl: 'https://search.example/v1', apiKey: 'k', model: 'gpt-fast' }
        const shown = await resolveAiSearchAgents(engine, 'default', 'auto', {}, { providerConfig, rankerOnly: true })
        expect(shown.agents.map((entry) => entry.agent)).toEqual(['provider'])
        const outcome = await runAiSessionSearch(engine, {
            namespace: 'default',
            query: 'timeout',
            providerConfig,
            providerFetch: async () => new Response(JSON.stringify({
                choices: [{ message: { content: '{"results":[]}' } }]
            }))
        })
        expect(outcome.agent).toBe('provider')
        expect(getAgentAvailability).not.toHaveBeenCalled()
    })

    it('stops probing once the ranker is known, but lists every CLI for settings', async () => {
        const engine: AiSearchEngineLike = {
            getMachinesByNamespace: () => [{ ...makeMachine('m1'), activeAt: 2_000 }, makeMachine('stalled')],
            getSessionsByNamespace: () => [],
            searchSessionContent: () => [],
            hasSessionMessage: () => true,
            getAgentAvailability: (id) => id === 'm1'
                ? Promise.resolve({ agents: [{ agent: 'claude', available: true }] })
                : new Promise((resolve) => setTimeout(() => resolve({ agents: [{ agent: 'pi', available: true }] }), 30)),
            runAiSearchPrompt: mock()
        }
        const resolve = (rankerOnly: boolean) =>
            resolveAiSearchAgents(engine, 'default', 'auto', {}, { providerConfig: null, rankerOnly })
        expect((await resolve(true)).agents).toEqual([{ agent: 'claude', available: true, machineId: 'm1' }])
        expect((await resolve(false)).agents.filter((entry) => entry.available).map((entry) => entry.agent))
            .toEqual(['claude', 'pi'])
    })

    describe('with a chosen machine', () => {
        function twoMachines(online: string[] = ['m1', 'm2']) {
            const runAiSearchPrompt = mock(async (_namespace: string, _machineId: string) => ({ ok: true, text: '{"results":[]}' }))
            const probed: string[] = []
            const engine: AiSearchEngineLike = {
                ...singleHitEngine(runAiSearchPrompt),
                getMachinesByNamespace: () => [
                    { ...makeMachine('m1', online.includes('m1')), activeAt: 2_000 },
                    makeMachine('m2', online.includes('m2'))
                ],
                getAgentAvailability: async (id) => {
                    probed.push(id)
                    return { agents: id === 'm1'
                        ? [{ agent: 'claude', available: true }, { agent: 'codex', available: true }]
                        : [{ agent: 'claude', available: false, reason: 'not_found' }, { agent: 'codex', available: true }] }
                }
            }
            return { engine, probed, runAiSearchPrompt }
        }

        it('ranks there even when another machine was active more recently', async () => {
            const { engine, probed, runAiSearchPrompt } = twoMachines()
            const outcome = await runAiSessionSearch(engine, {
                namespace: 'default', query: 'timeout', providerConfig: null, configuredMachineId: 'm2'
            })
            // m2 has no claude, so Auto uses its codex rather than claude on m1.
            expect([outcome.agent, outcome.machineId]).toEqual(['codex', 'm2'])
            expect(runAiSearchPrompt.mock.calls.map((call) => call[1])).toEqual(['m2'])
            expect(probed).toEqual(['m2'])
        })

        it('sends nothing to another machine while it is offline', async () => {
            const { engine, probed, runAiSearchPrompt } = twoMachines(['m1'])
            for (const configuredAgent of ['auto', 'codex'] as const) {
                await expect(runAiSessionSearch(engine, {
                    namespace: 'default', query: 'timeout', configuredAgent, providerConfig: null, configuredMachineId: 'm2'
                })).rejects.toMatchObject({ code: 'unavailable', message: expect.stringContaining('machine chosen for AI search is offline') })
            }
            expect(probed).toEqual([])
            expect(runAiSearchPrompt).not.toHaveBeenCalled()
        })

        it('refuses a search disclosed for the machine chosen before', async () => {
            const { engine, runAiSearchPrompt } = twoMachines()
            await expect(runAiSessionSearch(engine, {
                namespace: 'default', query: 'timeout', configuredAgent: 'codex', providerConfig: null, configuredMachineId: 'm2',
                expectedRanker: { agent: 'codex', model: null, machineId: 'm1' }
            })).rejects.toMatchObject({ code: 'ranker_changed' })
            expect(runAiSearchPrompt).not.toHaveBeenCalled()
        })

        it('still lists the other machines for settings, but only its own agents', async () => {
            const { engine } = twoMachines()
            const settings = await resolveAiSearchAgents(engine, 'default', 'auto', {}, {
                providerConfig: null, configuredMachineId: 'm2'
            })
            expect(settings.configuredMachineId).toBe('m2')
            expect(settings.machines).toEqual([
                { machineId: 'm1', agents: ['claude', 'codex'] },
                { machineId: 'm2', agents: ['codex'] }
            ])
            expect(settings.agents.filter((entry) => entry.available)).toEqual([
                { agent: 'codex', available: true, machineId: 'm2' }
            ])
        })
    })

    it('caps the provider timeout below the client deadline', () => {
        expect(readAiSearchProviderConfig({
            HAPI_AI_SEARCH_PROVIDER_BASE_URL: 'https://search.example/v1',
            HAPI_AI_SEARCH_PROVIDER_API_KEY: 'k',
            HAPI_AI_SEARCH_PROVIDER_MODEL: 'm',
            HAPI_AI_SEARCH_PROVIDER_TIMEOUT_MS: '900000'
        })).toHaveProperty('timeoutMs', 240_000)
        expect(240_000).toBeLessThan(AI_SEARCH_CLIENT_TIMEOUT_MS)
    })

    it('reports a timeout when the provider stalls after its headers', async () => {
        const provider = Bun.serve({
            port: 0,
            fetch: () => new Response(new ReadableStream({
                start: (stream) => stream.enqueue(new TextEncoder().encode('{'))
            }))
        })
        try {
            expect(await runAiSearchViaProvider(
                { baseUrl: `http://127.0.0.1:${provider.port}/v1`, apiKey: 'k', model: 'gpt-fast' },
                'session history',
                { timeoutMs: 100 }
            )).toMatchObject({ ok: false, code: 'timeout' })
        } finally {
            await provider.stop(true)
        }
    })

    it('does not follow a provider redirect to another host', async () => {
        let leaked = 0
        const other = Bun.serve({ port: 0, fetch: () => { leaked += 1; return new Response('{}') } })
        const provider = Bun.serve({ port: 0, fetch: () => Response.redirect(`http://localhost:${other.port}/v1`, 307) })
        try {
            const result = await runAiSearchViaProvider(
                { baseUrl: `http://127.0.0.1:${provider.port}/v1`, apiKey: 'k', model: 'gpt-fast' },
                'session history'
            )
            expect(result).toMatchObject({ ok: false, code: 'failed' })
            expect(result.error).toContain('redirected')
            expect(leaked).toBe(0)
        } finally {
            await Promise.all([provider.stop(true), other.stop(true)])
        }
    })

    it('does not send history to a runner when canceled during discovery', async () => {
        const controller = new AbortController()
        const runAiSearchPrompt = mock()
        await expect(runAiSessionSearch({
            getMachinesByNamespace: () => [makeMachine('m1')],
            getSessionsByNamespace: () => [makeSession('s1', 'Fix timeout', 100)],
            searchSessionContent: () => [],
            hasSessionMessage: () => true,
            getAgentAvailability: async () => {
                controller.abort()
                return { agents: [{ agent: 'claude', available: true }] }
            },
            runAiSearchPrompt
        }, {
            namespace: 'default',
            query: 'timeout',
            signal: controller.signal,
            providerConfig: null
        })).rejects.toThrow('canceled')
        expect(runAiSearchPrompt).not.toHaveBeenCalled()
    })

    it('shortlists an old session that shares one word with a Russian query', () => {
        const sessions = Array.from({ length: 300 }, (_, index) => makeSession(`s${index}`, 'Untitled', index))
        const candidates = buildAiSearchCandidates({
            searchSessionContent: (term) => term === 'таймаут' ? [{
                sessionId: 's0', messageId: 'm0', role: 'user', seq: 1, createdAt: 1, snippet: 'таймаут', truncated: false
            }] : []
        }, 'default', sessions, 'найди сессию про таймаут')
        expect(candidates.candidateSessions[0]?.id).toBe('s0')
    })

    it('keeps an explicit empty scope empty', async () => {
        const providerFetch = mock(async () => new Response('{}'))
        const outcome = await runAiSessionSearch({
            getMachinesByNamespace: () => [],
            getSessionsByNamespace: () => [makeSession('s1', 'Fix timeout', 100)],
            searchSessionContent: () => [],
            hasSessionMessage: () => true,
            getAgentAvailability: async () => ({ agents: [] }),
            runAiSearchPrompt: mock()
        }, {
            namespace: 'default',
            query: 'timeout',
            sessionIds: [],
            configuredAgent: 'provider',
            providerConfig: { baseUrl: 'https://search.example/v1', apiKey: 'k', model: 'gpt-fast' },
            providerFetch
        })
        expect(outcome.results).toEqual([])
        expect(providerFetch).not.toHaveBeenCalled()
    })

    it('sends nothing when canceled during the last settings check', async () => {
        const providerFetch = mock(async () => new Response('{}'))
        const runAiSearchPrompt = mock(async (_namespace: string, _machineId: string) => ({ ok: true, text: '{"results":[]}' }))
        for (const providerConfig of [{ baseUrl: 'https://search.example/v1', apiKey: 'k', model: 'm' }, null]) {
            const controller = new AbortController()
            await expect(runAiSessionSearch(singleHitEngine(runAiSearchPrompt), {
                namespace: 'default', query: 'timeout', providerConfig, providerFetch, signal: controller.signal,
                settingsUnchanged: async () => {
                    controller.abort()
                    return true
                }
            })).rejects.toMatchObject({ message: 'AI search was canceled' })
        }
        expect(providerFetch).not.toHaveBeenCalled()
        expect(runAiSearchPrompt).not.toHaveBeenCalled()
    })

    it('leaves the model its own temperature and sends an effort only when set', async () => {
        const bodies: Record<string, unknown>[] = []
        const fetchImpl = async (_url: string | URL | Request, init?: RequestInit) => {
            bodies.push(JSON.parse(String(init?.body)))
            return new Response(JSON.stringify({ choices: [{ message: { content: '{"results":[]}' } }] }))
        }
        const config = { baseUrl: 'https://search.example/v1', apiKey: 'k', model: 'm' }
        await runAiSearchViaProvider(config, 'prompt', { fetchImpl })
        await runAiSearchViaProvider({ ...config, reasoningEffort: 'low' }, 'prompt', { fetchImpl })
        expect(bodies.map((body) => Object.keys(body).sort())).toEqual([['messages', 'model'], ['messages', 'model', 'reasoning_effort']])
    })

    it('leaves the runner time to tidy up after ranking', async () => {
        const waits: number[] = []
        const engine: AiSearchEngineLike = {
            ...singleHitEngine(mock(async (_namespace: string, _machineId: string) => ({ ok: true, text: '{"results":[]}' }))),
            getMachinesByNamespace: () => [makeMachine('m1')],
            getAgentAvailability: async () => ({ agents: [{ agent: 'agy', available: true }] }),
            runAiSearchPrompt: async (_namespace, _machineId, request, rpcTimeoutMs) => {
                waits.push(rpcTimeoutMs! - request.timeoutMs!)
                return { ok: true, text: '{"results":[]}' }
            }
        }
        await runAiSessionSearch(engine, { namespace: 'default', query: 'timeout', providerConfig: null })
        expect(waits).toHaveLength(1)
        expect(waits[0]).toBeGreaterThan(AI_SEARCH_CLEANUP_TIMEOUT_MS)
    })

    it('runs single-turn AI search via a runner CLI', async () => {
        const sessions = [
            makeSession('s-old', 'Fix AGY timeout race', 100),
            makeSession('s-new', 'Update docs typo', 900)
        ]
        const runAiSearchPrompt = mock(async () => ({
            ok: true,
            text: JSON.stringify({
                results: [
                    { sessionId: 's-old', messageId: 'm-99', score: 0.94, reason: 'Fixed the timeout race' },
                    { sessionId: 's-hallucinated', score: 0.99, reason: 'Should be dropped' }
                ]
            })
        }))

        const engine: AiSearchEngineLike = {
            getMachinesByNamespace: () => [makeMachine('m1')],
            getSessionsByNamespace: () => sessions,
            searchSessionContent: (query) => query.toLowerCase().includes('timeout')
                ? [{
                    sessionId: 's-old',
                    messageId: 'm-99',
                    role: 'assistant',
                    seq: 4,
                    createdAt: 100,
                    snippet: 'Resolved AGY timeout race condition',
                    truncated: false
                }]
                : [],
            hasSessionMessage: () => true,
            getAgentAvailability: async () => ({
                agents: [{ agent: 'claude', available: true }]
            }),
            runAiSearchPrompt
        }

        const outcome = await runAiSessionSearch(engine, {
            namespace: 'default',
            query: 'agy timeout',
            configuredAgent: 'auto',
            providerConfig: null,
            limit: 5
        })

        expect(runAiSearchPrompt).toHaveBeenCalledTimes(1)
        expect(outcome.agent).toBe('claude')
        expect(outcome.results).toHaveLength(1)
        expect(outcome.results[0]?.session.id).toBe('s-old')
        expect(outcome.results[0]?.reason).toBe('Fixed the timeout race')
        expect(outcome.results[0]?.match?.messageId).toBe('m-99')
    })

    it('drops a session deleted while the ranker was running', async () => {
        let sessions = [makeSession('s-1', 'Timeout work', 1), makeSession('s-2', 'Timeout notes', 2)]
        const engine: AiSearchEngineLike = {
            ...singleHitEngine(async () => {
                sessions = sessions.filter((session) => session.id !== 's-1')
                return { ok: true, text: '{"results":[{"sessionId":"s-1"},{"sessionId":"s-2"}]}' }
            }),
            getSessionsByNamespace: () => sessions
        }
        const response = await runAiSessionSearch(engine, {
            namespace: 'default', query: 'timeout', configuredAgent: 'claude', providerConfig: null
        })
        expect(response.results.map((result) => result.session.id)).toEqual(['s-2'])
    })

    it('drops a citation whose message was removed while the ranker was running', async () => {
        let messageExists = true
        const engine: AiSearchEngineLike = {
            ...singleHitEngine(async () => {
                messageExists = false
                return { ok: true, text: '{"results":[{"sessionId":"s-1","messageId":"m-1"}]}' }
            }),
            hasSessionMessage: () => messageExists
        }
        const response = await runAiSessionSearch(engine, {
            namespace: 'default', query: 'timeout', configuredAgent: 'claude', providerConfig: null
        })
        expect(response.results.map((result) => [result.session.id, result.match])).toEqual([['s-1', null]])
    })

    it('links no message when the ranker cites none', async () => {
        const outcome = await runAiSessionSearch(singleHitEngine(async () => ({
            ok: true, text: '{"results":[{"sessionId":"s-1","reason":"title"}]}'
        })), { namespace: 'default', query: 'timeout', providerConfig: null })

        expect(outcome.results[0]?.session.id).toBe('s-1')
        expect(outcome.results[0]?.match).toBeNull()
    })

    it('throws 503 unavailable when neither provider nor CLI is available', async () => {
        const engine: AiSearchEngineLike = {
            getMachinesByNamespace: () => [makeMachine('m1', true, [MACHINE_CAPABILITIES.AgentAvailability])],
            getSessionsByNamespace: () => [],
            searchSessionContent: () => [],
            hasSessionMessage: () => true,
            getAgentAvailability: async () => ({ agents: [] }),
            runAiSearchPrompt: mock()
        }

        await expect(runAiSessionSearch(engine, {
            namespace: 'default',
            query: 'timeout',
            configuredAgent: 'auto',
            providerConfig: null
        })).rejects.toThrow(AiSessionSearchError)
    })
})
