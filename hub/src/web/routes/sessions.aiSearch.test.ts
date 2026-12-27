import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { MACHINE_CAPABILITIES, type AiSearchAgentsResponse } from '@hapi/protocol'
import { createConfiguration, resetConfigurationForTests } from '../../configuration'
import { __resetSettingsReadCacheForTests, getSettingsFile, readSettingsOrThrowCached } from '../../config/settings'
import { RpcTargetMissingError } from '../../sync/rpcGateway'
import type { SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { createSessionsRoutes } from './sessions'

let homeDir = ''
const savedEnv = { ...process.env }

beforeAll(async () => {
    homeDir = mkdtempSync(join(tmpdir(), 'hapi-ai-search-routes-'))
    process.env.HAPI_HOME = homeDir
    resetConfigurationForTests()
    await createConfiguration()
})

afterAll(() => {
    if (savedEnv.HAPI_HOME === undefined) delete process.env.HAPI_HOME
    else process.env.HAPI_HOME = savedEnv.HAPI_HOME
    resetConfigurationForTests(homeDir)
    rmSync(homeDir, { recursive: true, force: true })
})

describe('AI session search routes', () => {
    it('accepts a large AI-search scope, bounds the request size, and lifts the idle timeout', async () => {
        const engine = {
            getSessionsByNamespace: () => [],
            getMachinesByNamespace: () => [],
            searchSessionContent: () => [],
            getAgentAvailability: async () => ({ agents: [] }),
            getFutureScheduledMessageCounts: () => new Map(),
            getNextScheduledAtBySessionIds: () => new Map(),
            getPrimaryAttachedJobsBySessionIds: () => new Map(),
            allocateAttachedJobVersion: () => Date.now()
        } as unknown as Partial<SyncEngine>
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createSessionsRoutes(() => engine as SyncEngine))
        const lifted: Request[] = []
        const search = (count: number) => app.request('/api/sessions/ai-search', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                query: 'needle',
                expectedRanker: { agent: 'pi', model: null },
                sessionIds: Array.from({ length: count }, (_, index) => `session-${index}`)
            })
        }, { disableRequestIdleTimeout: (request: Request) => { lifted.push(request) } })

        // Past validation: no ranker is connected in this fixture.
        expect((await search(20_000)).status).toBe(503)
        expect(lifted).toHaveLength(1)
        expect((await search(300_000)).status).toBe(413)
        expect(lifted).toHaveLength(1)
    })

    describe('settings', () => {
        const PROVIDER_ENV = {
            HAPI_AI_SEARCH_PROVIDER_BASE_URL: 'https://provider.example/v1',
            HAPI_AI_SEARCH_PROVIDER_API_KEY: 'key',
            HAPI_AI_SEARCH_PROVIDER_MODEL: 'model'
        }
        const realFetch = globalThis.fetch
        let providerRequests = 0
        let runnerCalls = 0

        beforeEach(() => {
            Object.assign(process.env, PROVIDER_ENV)
            providerRequests = 0
            runnerCalls = 0
            globalThis.fetch = (async () => {
                providerRequests += 1
                return Response.json({ choices: [{ message: { content: '{"results":[]}' } }] })
            }) as unknown as typeof fetch
        })

        afterEach(() => {
            for (const key of Object.keys(PROVIDER_ENV)) {
                if (savedEnv[key] === undefined) delete process.env[key]
                else process.env[key] = savedEnv[key]
            }
            globalThis.fetch = realFetch
            rmSync(getSettingsFile(homeDir), { force: true })
            __resetSettingsReadCacheForTests()
        })

        function createApp(overrides: Partial<SyncEngine> = {}, namespace = 'default') {
            const session = {
                id: 'session-1', namespace: 'default', seq: 1, createdAt: 1, updatedAt: 1,
                active: false, activeAt: 1, metadata: { path: '/tmp/needle', host: 'localhost' }, metadataVersion: 1,
                agentState: null, agentStateVersion: 1, thinking: false, thinkingAt: 1
            }
            const engine = {
                getSessionsByNamespace: () => [session],
                getMachinesByNamespace: () => [{
                    id: 'machine-1', active: true,
                    metadata: {
                        host: 'localhost',
                        capabilities: [MACHINE_CAPABILITIES.AiSessionSearch, MACHINE_CAPABILITIES.AgentAvailability]
                    }
                }],
                searchSessionContent: () => [],
                getAgentAvailability: async () => {
                    runnerCalls += 1
                    return { agents: [{ agent: 'pi', available: true }] }
                },
                runAiSearchPrompt: async () => {
                    runnerCalls += 1
                    return { ok: true, text: '{"results":[]}' }
                },
                getFutureScheduledMessageCounts: () => new Map(),
                getNextScheduledAtBySessionIds: () => new Map(),
                getPrimaryAttachedJobsBySessionIds: () => new Map(),
                allocateAttachedJobVersion: () => 1,
                ...overrides
            } as unknown as SyncEngine
            const app = new Hono<WebAppEnv>()
            app.use('*', async (c, next) => {
                c.set('namespace', namespace)
                await next()
            })
            app.route('/api', createSessionsRoutes(() => engine))
            return app
        }

        function writeSettings(text: string) {
            writeFileSync(getSettingsFile(homeDir), text)
        }

        // Submits like the web app: with the recipient the hub disclosed.
        const search = async (body: object, overrides?: Partial<SyncEngine>) => {
            const app = createApp(overrides)
            const calls = runnerCalls
            const data = await (await app.request('/api/sessions/ai-search/agents?rankerOnly=1')).json() as Partial<AiSearchAgentsResponse>
            runnerCalls = calls
            const { machineId, endpointId, usesTitleProvider } = data.agents?.find((entry) => entry.agent === data.resolvedAgent) ?? {}
            const expectedRanker = {
                agent: data.resolvedAgent ?? 'pi', model: data.resolvedModel ?? null, machineId, endpointId, usesTitleProvider
            }
            return app.request('/api/sessions/ai-search', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ query: 'needle', expectedRanker, ...body })
            })
        }

        it('sends to the provider under Auto when settings are readable', async () => {
            writeSettings('{}')
            expect((await search({})).status).toBe(200)
            expect(providerRequests).toBe(1)
        })

        it('sends nothing when the request does not say who should get it', async () => {
            for (const agent of ['provider', 'pi']) {
                writeSettings(JSON.stringify({ aiSearchAgent: agent }))
                expect((await search({ expectedRanker: undefined })).status).toBe(400)
            }
            expect([providerRequests, runnerCalls]).toEqual([0, 0])
        })

        it('ranks with the saved ranker and refuses a request that names another', async () => {
            writeSettings('{"aiSearchAgent":"pi"}')

            expect((await search({ agent: 'provider' })).status).toBe(400)
            expect((await search({ model: 'expensive' })).status).toBe(400)
            expect(runnerCalls).toBe(0)

            const response = await search({})
            expect(response.status).toBe(200)
            expect((await response.json() as { agent: string }).agent).toBe('pi')
            expect(providerRequests).toBe(0)
        })

        it('sends nothing when another machine is saved while the runner is being checked', async () => {
            writeSettings('{"aiSearchAgent":"pi"}')
            let checks = 0
            const response = await search({}, {
                getAgentAvailability: async () => {
                    // The first check is the disclosure, the second the search.
                    if (++checks === 2) writeSettings('{"aiSearchAgent":"pi","aiSearchMachineId":"machine-2"}')
                    return { agents: [{ agent: 'pi', available: true }] }
                }
            } as Partial<SyncEngine>)
            expect(checks).toBe(2)
            expect(response.status).toBe(409)
            expect(await response.json()).toMatchObject({ code: 'ranker_changed' })
            expect(runnerCalls).toBe(0)
        })

        it('limits only the owner to the chosen machine', async () => {
            writeSettings('{"aiSearchAgent":"pi","aiSearchMachineId":"machine-elsewhere"}')
            expect((await search({})).status).toBe(503)
            expect(runnerCalls).toBe(0)

            // The owner's machine means nothing to a namespace that cannot use it.
            const response = await createApp({}, 'team').request('/api/sessions/ai-search/agents?rankerOnly=1')
            expect(await response.json()).toMatchObject({ resolvedAgent: 'pi', configuredMachineId: null })
        })

        it('reports a runner that disconnects before dispatch as unavailable', async () => {
            writeSettings('{"aiSearchAgent":"pi"}')
            const response = await search({}, {
                runAiSearchPrompt: async () => {
                    throw new RpcTargetMissingError('machine-1:runAiSearchPrompt', 'socket-disconnected')
                }
            })
            expect(response.status).toBe(503)
            expect((await response.json() as { code: string }).code).toBe('unavailable')
            expect(runnerCalls).toBe(1)
        })

        it('contacts no ranker while settings cannot be read', async () => {
            // Warm every reader first: a cached snapshot must not authorize a search.
            writeSettings('{}')
            await readSettingsOrThrowCached(getSettingsFile(homeDir))
            expect((await createApp().request('/api/sessions/ai-search/agents')).status).toBe(200)
            expect(runnerCalls).toBeGreaterThan(0)
            runnerCalls = 0
            writeSettings('{"aiSearchAgent":"pi",')

            for (const response of [
                await createApp().request('/api/sessions/ai-search/agents'),
                await createApp().request('/api/sessions/ai-search/agents?rankerOnly=1'),
                await search({})
            ]) {
                expect(response.status).toBe(503)
                const body = await response.json() as { code: string; error: string }
                expect(body.code).toBe('settings_unreadable')
                expect(body.error).not.toContain(homeDir)
            }
            expect(providerRequests).toBe(0)
            expect(runnerCalls).toBe(0)
        })
    })
})
