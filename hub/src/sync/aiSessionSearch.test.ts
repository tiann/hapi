import { describe, expect, it, mock } from 'bun:test'
import { MACHINE_CAPABILITIES } from '@hapi/protocol'
import {
    AiSessionSearchError,
    readAiSearchProviderConfig,
    resolveAiSearchAgents,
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

    it('prefers the text-only hub provider, then zero-tool CLI agents (claude, pi)', async () => {
        const engine: AiSearchEngineLike = {
            getMachinesByNamespace: () => [makeMachine('m1')],
            getSessionsByNamespace: () => [],
            searchSessionContent: () => [],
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
        expect(withoutProvider.agents.map((a) => a.agent)).toEqual(['provider', 'claude', 'pi'])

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

    it('keeps an explicit empty scope empty', async () => {
        const providerFetch = mock(async () => new Response('{}'))
        const outcome = await runAiSessionSearch({
            getMachinesByNamespace: () => [],
            getSessionsByNamespace: () => [makeSession('s1', 'Fix timeout', 100)],
            searchSessionContent: () => [],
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

    it('runs single-turn AI search via zero-tool CLI when configured', async () => {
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

    it('throws 503 unavailable when neither provider nor zero-tool CLI is available', async () => {
        const engine: AiSearchEngineLike = {
            getMachinesByNamespace: () => [makeMachine('m1', true, [MACHINE_CAPABILITIES.AgentAvailability])],
            getSessionsByNamespace: () => [],
            searchSessionContent: () => [],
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
