import { describe, expect, it, mock } from 'bun:test'
import { Hono } from 'hono'
import type { Machine, SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { createMachinesRoutes } from './machines'
import { RpcTargetMissingError } from '../../sync/rpcGateway'
import { DEFAULT_USAGE_QUERY_TEMPLATE, MACHINE_CAPABILITIES, RPC_TARGET_MISSING_ERROR_CODE } from '@hapi/protocol'

function createMachine(overrides?: Partial<Machine>): Machine {
    return {
        id: 'machine-1',
        namespace: 'default',
        seq: 1,
        createdAt: 1,
        updatedAt: 1,
        active: true,
        activeAt: 1,
        metadata: {
            host: 'localhost',
            platform: 'darwin',
            happyCliVersion: '1.0.0',
            capabilities: [MACHINE_CAPABILITIES.AgentAvailability]
        },
        metadataVersion: 1,
        runnerState: null,
        runnerStateVersion: 1,
        ...overrides
    }
}

describe('machines routes', () => {
    describe('usage query routes', () => {
        function createUsageApp(engine: Partial<SyncEngine>, namespace = 'default', machineNamespace = namespace) {
            const usageMachine = createMachine({
                namespace: machineNamespace,
                metadata: {
                    ...createMachine().metadata!,
                    capabilities: [MACHINE_CAPABILITIES.AgentAvailability, MACHINE_CAPABILITIES.UsageQuery]
                }
            })
            const usageEngine = { ...engine, getMachine: () => usageMachine }
            const app = new Hono<WebAppEnv>()
            app.use('*', async (c, next) => {
                c.set('namespace', namespace)
                await next()
            })
            app.route('/api', createMachinesRoutes(() => usageEngine as unknown as SyncEngine))
            return app
        }

        it('forwards settings, test, and cached query requests to the machine engine', async () => {
            const machine = createMachine()
            const calls: string[] = []
            const settings = {
                agent: 'claude' as const,
                enabled: true,
                templateId: DEFAULT_USAGE_QUERY_TEMPLATE.id,
                template: DEFAULT_USAGE_QUERY_TEMPLATE,
                credentials: {
                    baseUrl: { configured: true, source: 'config' as const },
                    apiKey: { configured: true, source: 'config' as const }
                }
            }
            const result = {
                agent: 'claude' as const,
                templateId: DEFAULT_USAGE_QUERY_TEMPLATE.id,
                status: 'success' as const,
                fiveHour: { usedPercent: 30, resetsAt: 1_780_000_000_000 },
                sevenDay: { usedPercent: 12, resetsAt: 1_780_100_000_000 },
                queriedAt: 1_780_000_000_000,
                stale: false
            }
            const app = createUsageApp({
                getMachine: () => machine,
                getUsageQuerySettings: async () => { calls.push('settings'); return settings },
                saveUsageQuerySettings: async () => { calls.push('save'); return settings },
                testUsageQueryTemplate: async () => { calls.push('test'); return result },
                queryUsage: async (_machineId: string, _agent: 'claude', force?: boolean) => { calls.push(force ? 'force' : 'query'); return result }
            } as Partial<SyncEngine>)

            const settingsResponse = await app.request('/api/machines/machine-1/usage-query/settings?agent=claude')
            expect(settingsResponse.status).toBe(200)
            expect(await settingsResponse.json()).toEqual(settings)

            const saveResponse = await app.request('/api/machines/machine-1/usage-query/settings', {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ agent: 'claude', enabled: true, templateId: DEFAULT_USAGE_QUERY_TEMPLATE.id, template: DEFAULT_USAGE_QUERY_TEMPLATE })
            })
            expect(saveResponse.status).toBe(200)

            const testResponse = await app.request('/api/machines/machine-1/usage-query/test', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ agent: 'claude', template: DEFAULT_USAGE_QUERY_TEMPLATE })
            })
            expect(testResponse.status).toBe(200)
            expect(await testResponse.json()).toEqual(result)

            const queryResponse = await app.request('/api/machines/machine-1/usage-query/query', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ agent: 'claude', force: true })
            })
            expect(queryResponse.status).toBe(200)
            expect(await queryResponse.json()).toEqual(result)
            expect(calls).toEqual(['settings', 'save', 'test', 'force'])
        })

        it('rejects invalid agents and preserves namespace machine isolation', async () => {
            const machine = createMachine()
            const app = createUsageApp({ getMachine: () => machine } as Partial<SyncEngine>)
            const invalid = await app.request('/api/machines/machine-1/usage-query/settings?agent=gemini')
            expect(invalid.status).toBe(400)

            const deniedApp = createUsageApp({ getMachine: () => machine } as Partial<SyncEngine>, 'other', 'default')
            const denied = await deniedApp.request('/api/machines/machine-1/usage-query/settings?agent=claude')
            expect(denied.status).toBe(403)
        })

        it('rejects mismatched save template IDs at the HTTP boundary', async () => {
            const machine = createMachine()
            let saveCalls = 0
            const app = createUsageApp({
                getMachine: () => machine,
                saveUsageQuerySettings: async () => {
                    saveCalls += 1
                    return null as never
                }
            } as Partial<SyncEngine>)
            const response = await app.request('/api/machines/machine-1/usage-query/settings', {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                    agent: 'claude',
                    enabled: true,
                    templateId: 'different-template',
                    template: DEFAULT_USAGE_QUERY_TEMPLATE
                })
            })
            expect(response.status).toBe(400)
            expect(saveCalls).toBe(0)
        })

        it('returns RPC target missing as a retryable 503', async () => {
            const machine = createMachine()
            const app = createUsageApp({
                getMachine: () => machine,
                getUsageQuerySettings: async () => { throw new RpcTargetMissingError('machine-1:usage-query-get-settings', 'handler-not-registered') }
            } as Partial<SyncEngine>)
            const response = await app.request('/api/machines/machine-1/usage-query/settings?agent=codex')
            expect(response.status).toBe(503)
            expect(await response.json()).toMatchObject({ code: 'rpc_target_missing' })
        })

        it('returns a runner-upgrade response when the usage RPC capability is absent', async () => {
            const machine = createMachine()
            const app = new Hono<WebAppEnv>()
            app.use('*', async (c, next) => { c.set('namespace', 'default'); await next() })
            app.route('/api', createMachinesRoutes(() => ({
                getMachine: () => machine
            } as unknown as SyncEngine)))
            const response = await app.request('/api/machines/machine-1/usage-query/settings?agent=claude')
            expect(response.status).toBe(409)
            expect(await response.json()).toEqual({
                error: 'This runner must be upgraded before querying agent quota',
                code: 'runner_upgrade_required'
            })
        })
    })

    it('blocks spawn and availability inspection when the runner needs an upgrade', async () => {
        const machine = createMachine({
            metadata: {
                host: 'localhost',
                platform: 'darwin',
                happyCliVersion: '0.9.0',
                capabilities: []
            }
        })
        const engine = {
            getMachine: () => machine,
            getMachineByNamespace: () => machine,
            spawnSession: () => { throw new Error('must not spawn') },
            getAgentAvailability: () => { throw new Error('must not inspect') },
        } as unknown as Partial<SyncEngine>
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => { c.set('namespace', 'default'); await next() })
        app.route('/api', createMachinesRoutes(() => engine as SyncEngine))

        const spawn = await app.request('/api/machines/machine-1/spawn', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ directory: '/tmp/project', agent: 'claude' })
        })
        expect(spawn.status).toBe(200)
        expect(await spawn.json()).toEqual({
            type: 'error',
            message: 'This runner must be upgraded before creating sessions',
            code: 'runner_upgrade_required'
        })

        const availability = await app.request('/api/machines/machine-1/agent-availability')
        expect(availability.status).toBe(409)
        expect(await availability.json()).toEqual({
            error: 'This runner must be upgraded before creating sessions',
            code: 'runner_upgrade_required'
        })
    })

    it('returns Agent availability and complete path boundary results', async () => {
        const machine = createMachine()
        const engine = {
            getMachine: () => machine,
            getMachineByNamespace: () => machine,
            getAgentAvailability: async () => ({
                agents: [
                    { agent: 'claude' as const, available: false, reason: 'not_found' as const },
                    { agent: 'codex' as const, available: true }
                ]
            }),
            checkPathsExist: async () => ({
                exists: { '/workspace': true, '/outside': false },
                outsideWorkspaceRoots: ['/outside']
            })
        } as Partial<SyncEngine>
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => { c.set('namespace', 'default'); await next() })
        app.route('/api', createMachinesRoutes(() => engine as SyncEngine))

        const availability = await app.request('/api/machines/machine-1/agent-availability')
        expect(availability.status).toBe(200)
        expect(await availability.json()).toEqual({
            agents: [
                { agent: 'claude', available: false, reason: 'not_found' },
                { agent: 'codex', available: true }
            ]
        })

        const paths = await app.request('/api/machines/machine-1/paths/exists', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ paths: ['/workspace', '/outside'] })
        })
        expect(paths.status).toBe(200)
        expect(await paths.json()).toEqual({
            exists: { '/workspace': true, '/outside': false },
            outsideWorkspaceRoots: ['/outside']
        })
    })

    it('forwards Grok Auto permission mode when spawning', async () => {
        const machine = createMachine()
        let capturedPermissionMode: string | undefined
        const engine = {
            getMachine: () => machine,
            getMachineByNamespace: () => machine,
            spawnSession: async (
                _machineId: string,
                _directory: string,
                _agent?: string,
                _model?: string,
                _modelReasoningEffort?: string,
                _yolo?: boolean,
                _sessionType?: string,
                _worktreeName?: string,
                _resumeSessionId?: string,
                _effort?: string,
                permissionMode?: string
            ) => {
                capturedPermissionMode = permissionMode
                return { type: 'success' as const, sessionId: 'session-1' }
            }
        } as Partial<SyncEngine>

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createMachinesRoutes(() => engine as SyncEngine))

        const response = await app.request('/api/machines/machine-1/spawn', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                directory: '/tmp/project',
                agent: 'grok',
                permissionMode: 'auto'
            })
        })

        expect(response.status).toBe(200)
        expect(capturedPermissionMode).toBe('auto')
    })

    it('applies hub peerSpawnDefaults when agent and permissionMode are omitted', async () => {
        const machine = createMachine()
        let capturedAgent: string | undefined
        let capturedPermissionMode: string | undefined
        let capturedModel: string | undefined
        const engine = {
            getMachine: () => machine,
            getMachineByNamespace: () => machine,
            spawnSession: async (
                _machineId: string,
                _directory: string,
                agent?: string,
                model?: string,
                _modelReasoningEffort?: string,
                _yolo?: boolean,
                _sessionType?: string,
                _worktreeName?: string,
                _resumeSessionId?: string,
                _effort?: string,
                permissionMode?: string
            ) => {
                capturedAgent = agent
                capturedModel = model
                capturedPermissionMode = permissionMode
                return { type: 'success' as const, sessionId: 'session-1' }
            }
        } as Partial<SyncEngine>

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createMachinesRoutes(() => engine as SyncEngine, {
            getPeerSpawnDefaults: () => ({
                agent: 'claude',
                permissionMode: 'yolo',
                models: { claude: 'sonnet[1m]' }
            })
        }))

        const response = await app.request('/api/machines/machine-1/spawn', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ directory: '/tmp/project' })
        })

        expect(response.status).toBe(200)
        expect(capturedAgent).toBe('claude')
        expect(capturedPermissionMode).toBe('bypassPermissions')
        expect(capturedModel).toBe('sonnet[1m]')
    })

    it('keeps explicit spawn overrides over hub peerSpawnDefaults', async () => {
        const machine = createMachine()
        let capturedAgent: string | undefined
        let capturedPermissionMode: string | undefined
        const engine = {
            getMachine: () => machine,
            getMachineByNamespace: () => machine,
            spawnSession: async (
                _machineId: string,
                _directory: string,
                agent?: string,
                _model?: string,
                _modelReasoningEffort?: string,
                _yolo?: boolean,
                _sessionType?: string,
                _worktreeName?: string,
                _resumeSessionId?: string,
                _effort?: string,
                permissionMode?: string
            ) => {
                capturedAgent = agent
                capturedPermissionMode = permissionMode
                return { type: 'success' as const, sessionId: 'session-1' }
            }
        } as Partial<SyncEngine>

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createMachinesRoutes(() => engine as SyncEngine, {
            getPeerSpawnDefaults: () => ({
                agent: 'cursor',
                permissionMode: 'yolo'
            })
        }))

        const response = await app.request('/api/machines/machine-1/spawn', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                directory: '/tmp/project',
                agent: 'claude',
                permissionMode: 'default'
            })
        })

        expect(response.status).toBe(200)
        expect(capturedAgent).toBe('claude')
        expect(capturedPermissionMode).toBe('default')
    })

    it('preserves explicit yolo boolean when permissionMode is omitted', async () => {
        const machine = createMachine()
        let capturedYolo: boolean | undefined
        let capturedPermissionMode: string | undefined
        const engine = {
            getMachine: () => machine,
            getMachineByNamespace: () => machine,
            spawnSession: async (
                _machineId: string,
                _directory: string,
                _agent?: string,
                _model?: string,
                _modelReasoningEffort?: string,
                yolo?: boolean,
                _sessionType?: string,
                _worktreeName?: string,
                _resumeSessionId?: string,
                _effort?: string,
                permissionMode?: string
            ) => {
                capturedYolo = yolo
                capturedPermissionMode = permissionMode
                return { type: 'success' as const, sessionId: 'session-1' }
            }
        } as Partial<SyncEngine>

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createMachinesRoutes(() => engine as SyncEngine, {
            getPeerSpawnDefaults: () => ({
                agent: 'claude',
                permissionMode: 'yolo',
                models: { claude: 'sonnet' }
            })
        }))

        for (const yolo of [false, true] as const) {
            const response = await app.request('/api/machines/machine-1/spawn', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                    directory: '/tmp/project',
                    agent: 'claude',
                    yolo
                })
            })
            expect(response.status).toBe(200)
            expect(capturedYolo).toBe(yolo)
            expect(capturedPermissionMode).toBeUndefined()
        }
    })


    it('accepts explicit DSH spawn-only modes and preserves its omitted-mode boolean path', async () => {
        const machine = createMachine()
        const spawnSession = mock(async (..._args: unknown[]) => ({ type: 'success' as const, sessionId: 'session-1' }))
        const engine = {
            getMachine: () => machine,
            getMachineByNamespace: () => machine,
            spawnSession
        } as unknown as Partial<SyncEngine>
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => { c.set('namespace', 'default'); await next() })
        app.route('/api', createMachinesRoutes(() => engine as SyncEngine, {
            getPeerSpawnDefaults: () => ({ agent: 'dsh', permissionMode: 'read-only' })
        }))

        const spawn = (body: Record<string, unknown>) => app.request('/api/machines/machine-1/spawn', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ directory: '/tmp/project', ...body })
        })

        for (const agent of ['dsh', undefined]) {
            for (const permissionMode of ['read-only', 'default', 'safe-yolo', 'yolo']) {
                expect((await spawn({ agent, permissionMode, yolo: true })).status).toBe(200)
                const args = spawnSession.mock.calls.at(-1)!
                expect(args[2]).toBe('dsh')
                expect(args[10]).toBe(permissionMode)
            }
        }

        const accepted = spawnSession.mock.calls.length
        for (const permissionMode of ['bypassPermissions', 'plan']) {
            const response = await spawn({ permissionMode })
            expect(response.status).toBe(400)
            expect(await response.json()).toMatchObject({ code: 'invalid_permission_mode' })
        }
        expect(spawnSession).toHaveBeenCalledTimes(accepted)

        for (const yolo of [undefined, false, true]) {
            expect((await spawn({ yolo })).status).toBe(200)
            const args = spawnSession.mock.calls.at(-1)!
            expect(args[5]).toBe(yolo)
            expect(args[10]).toBeUndefined()
        }
    })

    it('rejects incompatible explicit permissionMode for the resolved agent', async () => {
        const machine = createMachine()
        const engine = {
            getMachine: () => machine,
            getMachineByNamespace: () => machine,
            spawnSession: () => { throw new Error('must not spawn') }
        } as Partial<SyncEngine>

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createMachinesRoutes(() => engine as SyncEngine, {
            getPeerSpawnDefaults: () => ({
                agent: 'claude',
                permissionMode: 'yolo',
                models: { claude: 'sonnet' }
            })
        }))

        const response = await app.request('/api/machines/machine-1/spawn', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                directory: '/tmp/project',
                agent: 'claude',
                permissionMode: 'read-only'
            })
        })
        expect(response.status).toBe(400)
        expect(await response.json()).toMatchObject({ code: 'invalid_permission_mode' })
    })


    it('does not inject hub model when agent is explicit and model omitted', async () => {
        const machine = createMachine()
        let capturedModel: string | undefined
        const engine = {
            getMachine: () => machine,
            getMachineByNamespace: () => machine,
            spawnSession: async (
                _machineId: string,
                _directory: string,
                _agent?: string,
                model?: string
            ) => {
                capturedModel = model
                return { type: 'success' as const, sessionId: 'session-1' }
            }
        } as Partial<SyncEngine>

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createMachinesRoutes(() => engine as SyncEngine, {
            getPeerSpawnDefaults: () => ({
                agent: 'opencode',
                permissionMode: 'default',
                models: { opencode: 'provider/hub-model' }
            })
        }))

        const response = await app.request('/api/machines/machine-1/spawn', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                directory: '/tmp/project',
                agent: 'opencode'
            })
        })
        expect(response.status).toBe(200)
        expect(capturedModel).toBeUndefined()
    })

    it('returns 500 when hub spawn defaults cannot be loaded', async () => {
        const machine = createMachine()
        const engine = {
            getMachine: () => machine,
            getMachineByNamespace: () => machine,
            spawnSession: () => { throw new Error('must not spawn') }
        } as Partial<SyncEngine>

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createMachinesRoutes(() => engine as SyncEngine, {
            getPeerSpawnDefaults: () => {
                throw new Error('settings unreadable')
            }
        }))

        const response = await app.request('/api/machines/machine-1/spawn', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ directory: '/tmp/project' })
        })
        expect(response.status).toBe(500)
        expect(await response.json()).toMatchObject({
            code: 'hub_spawn_defaults_unavailable'
        })
    })

    it('returns Codex models for an online machine', async () => {
        const machine = createMachine()
        const engine = {
            getMachine: () => machine,
            getMachineByNamespace: () => machine,
            listCodexModelsForMachine: async () => ({
                success: true,
                models: [
                    { id: 'gpt-5.5', displayName: 'GPT-5.5', isDefault: true }
                ]
            })
        } as Partial<SyncEngine>

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createMachinesRoutes(() => engine as SyncEngine))

        const response = await app.request('/api/machines/machine-1/codex-models')

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({
            success: true,
            models: [
                { id: 'gpt-5.5', displayName: 'GPT-5.5', isDefault: true }
            ]
        })
    })

    it('returns Pi models for an online machine', async () => {
        const machine = createMachine()
        const engine = {
            getMachine: () => machine,
            getMachineByNamespace: () => machine,
            listPiModelsForMachine: async () => ({
                success: true,
                availableModels: [
                    { provider: 'openai-codex', modelId: 'gpt-5.6-sol', reasoning: true }
                ],
                currentModelId: null
            })
        } as Partial<SyncEngine>

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createMachinesRoutes(() => engine as SyncEngine))

        const response = await app.request('/api/machines/machine-1/pi-models')

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({
            success: true,
            availableModels: [
                { provider: 'openai-codex', modelId: 'gpt-5.6-sol', reasoning: true }
            ],
            currentModelId: null
        })
    })

    it('returns Claude models for an online machine', async () => {
        const machine = createMachine()
        const engine = {
            getMachine: () => machine,
            getMachineByNamespace: () => machine,
            listClaudeModelsForMachine: async () => ({
                success: true,
                availableModels: [
                    { value: 'opus', displayName: 'Opus 5.5', effortLevels: ['low'] }
                ]
            })
        } as Partial<SyncEngine>

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createMachinesRoutes(() => engine as SyncEngine))

        const response = await app.request('/api/machines/machine-1/claude-models')

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({
            success: true,
            availableModels: [
                { value: 'opus', displayName: 'Opus 5.5', effortLevels: ['low'] }
            ]
        })
    })

    it('returns a stable code when a runner predates Claude model discovery', async () => {
        const machine = createMachine()
        const engine = {
            getMachine: () => machine,
            getMachineByNamespace: () => machine,
            listClaudeModelsForMachine: async () => {
                throw new RpcTargetMissingError('machine-1:listClaudeModels', 'handler-not-registered')
            }
        } as Partial<SyncEngine>

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createMachinesRoutes(() => engine as SyncEngine))

        const response = await app.request('/api/machines/machine-1/claude-models')

        expect(response.status).toBe(503)
        expect(await response.json()).toMatchObject({ success: false, code: RPC_TARGET_MISSING_ERROR_CODE })
    })

    it('returns a stable code when the Codex machine RPC target is absent', async () => {
        const machine = createMachine()
        const engine = {
            getMachine: () => machine,
            getMachineByNamespace: () => machine,
            listCodexModelsForMachine: async () => {
                throw new RpcTargetMissingError(
                    'machine-1:listCodexModels',
                    'handler-not-registered'
                )
            }
        } as Partial<SyncEngine>

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createMachinesRoutes(() => engine as SyncEngine))

        const response = await app.request('/api/machines/machine-1/codex-models')

        expect(response.status).toBe(503)
        expect(await response.json()).toEqual({
            success: false,
            error: 'RPC handler not registered: machine-1:listCodexModels',
            code: 'rpc_target_missing'
        })
    })

    it('returns OpenCode model variants for an online machine', async () => {
        const machine = createMachine()
        const engine = {
            getMachine: () => machine,
            getMachineByNamespace: () => machine,
            listOpencodeModelVariantsForMachine: async () => ({
                success: true,
                variants: {
                    'opencode-go/ox-alpha-free': ['low', 'high', 'max']
                }
            })
        } as Partial<SyncEngine>

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createMachinesRoutes(() => engine as SyncEngine))

        const response = await app.request('/api/machines/machine-1/opencode-model-variants')

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({
            success: true,
            variants: {
                'opencode-go/ox-alpha-free': ['low', 'high', 'max']
            }
        })
    })

    it('forwards the cwd query parameter to the machine RPC', async () => {
        let receivedCwd: string | null | undefined = 'unset'
        const machine = createMachine()
        const engine = {
            getMachine: () => machine,
            getMachineByNamespace: () => machine,
            listOpencodeModelVariantsForMachine: async (machineId: string, cwd?: string | null) => {
                void machineId
                receivedCwd = cwd
                return { success: true as const, variants: {} }
            }
        } as Partial<SyncEngine>

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createMachinesRoutes(() => engine as SyncEngine))

        const response = await app.request('/api/machines/machine-1/opencode-model-variants?cwd=%2Ftmp')
        expect(response.status).toBe(200)
        expect(receivedCwd).toBe('/tmp')
    })

    it('returns a stable code when the OpenCode variants machine RPC target is absent', async () => {
        const machine = createMachine()
        const engine = {
            getMachine: () => machine,
            getMachineByNamespace: () => machine,
            listOpencodeModelVariantsForMachine: async () => {
                throw new RpcTargetMissingError(
                    'machine-1:listOpencodeModelVariants',
                    'handler-not-registered'
                )
            }
        } as Partial<SyncEngine>

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createMachinesRoutes(() => engine as SyncEngine))

        const response = await app.request('/api/machines/machine-1/opencode-model-variants')

        expect(response.status).toBe(503)
        expect(await response.json()).toEqual({
            success: false,
            error: 'RPC handler not registered: machine-1:listOpencodeModelVariants',
            code: 'rpc_target_missing'
        })
    })

    it('forwards startingMode "pty" to SyncEngine.spawnSession in the startingMode slot', async () => {
        const machine = createMachine()
        let captured: unknown[] | null = null
        const engine = {
            getMachine: () => machine,
            getMachineByNamespace: () => machine,
            spawnSession: async (...args: unknown[]) => {
                captured = args
                return { type: 'success', sessionId: 's-1' }
            }
        } as unknown as Partial<SyncEngine>

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createMachinesRoutes(() => engine as SyncEngine))

        const response = await app.request('/api/machines/machine-1/spawn', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ directory: '/tmp/x', startingMode: 'pty' })
        })

        expect(response.status).toBe(200)
        expect(captured).not.toBeNull()
        // startingMode is the last positional argument, after collaborationMode
        // and copilotAgentMode.
        expect(captured![15]).toBe('pty')
        expect(captured![12]).toBeUndefined()
    })

    describe('spawn group leader', () => {
        async function spawnWithParent(
            sessions: Record<string, { namespace: string; groupLeaderId?: string }>,
            parentSessionId?: string
        ): Promise<unknown> {
            const machine = createMachine()
            let captured: unknown[] | null = null
            const engine = {
                getMachine: () => machine,
                getMachineByNamespace: () => machine,
                getSessionByNamespace: (id: string, namespace: string) => {
                    const row = sessions[id]
                    return row && row.namespace === namespace
                        ? { id, namespace, metadata: { groupLeaderId: row.groupLeaderId } }
                        : undefined
                },
                resolveSpawnGroupLeader: (parentId: string, namespace: string) => {
                    const row = sessions[parentId]
                    if (!row || row.namespace !== namespace) return undefined
                    const leader = row.groupLeaderId
                    if (leader && sessions[leader]?.namespace === namespace) return leader
                    return parentId
                },
                spawnSession: async (...args: unknown[]) => {
                    captured = args
                    return { type: 'success', sessionId: 's-1' }
                }
            } as unknown as Partial<SyncEngine>
            const app = new Hono<WebAppEnv>()
            app.use('*', async (c, next) => { c.set('namespace', 'default'); await next() })
            app.route('/api', createMachinesRoutes(() => engine as SyncEngine))

            const response = await app.request('/api/machines/machine-1/spawn', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ directory: '/tmp/x', ...(parentSessionId ? { parentSessionId } : {}) })
            })
            expect(response.status).toBe(200)
            // groupLeaderId is the last positional argument, after resumeSessionAt.
            return captured![18]
        }

        it('makes an ungrouped parent the leader', async () => {
            expect(await spawnWithParent({ leader: { namespace: 'default' } }, 'leader')).toBe('leader')
        })

        it('keeps groups two levels: a member spawn joins the member\'s group', async () => {
            expect(await spawnWithParent({
                leader: { namespace: 'default' },
                member: { namespace: 'default', groupLeaderId: 'leader' }
            }, 'member')).toBe('leader')
        })

        it('leaves the session ungrouped when the parent is missing or in another namespace', async () => {
            expect(await spawnWithParent({}, 'gone')).toBeUndefined()
            expect(await spawnWithParent({ other: { namespace: 'elsewhere' } }, 'other')).toBeUndefined()
            expect(await spawnWithParent({ leader: { namespace: 'default' } })).toBeUndefined()
        })
    })

    it('forwards AGY spawns without forcing a starting mode', async () => {
        const machine = createMachine()
        let captured: unknown[] | null = null
        const engine = {
            getMachine: () => machine,
            getMachineByNamespace: () => machine,
            spawnSession: async (...args: unknown[]) => {
                captured = args
                return { type: 'success', sessionId: 's-agy' }
            }
        } as unknown as Partial<SyncEngine>
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => { c.set('namespace', 'default'); await next() })
        app.route('/api', createMachinesRoutes(() => engine as SyncEngine))

        const response = await app.request('/api/machines/machine-1/spawn', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ directory: '/tmp/x', agent: 'agy' })
        })

        expect(response.status).toBe(200)
        // agy is headless-only now: no hub-side forcing, the CLI defaults to remote.
        expect(captured![15]).toBeUndefined()
    })

    it('rejects spawn bodies that include message/prompt/text instead of silently stripping', async () => {
        const machine = createMachine()
        const spawnSession = () => { throw new Error('must not spawn') }
        const engine = {
            getMachine: () => machine,
            getMachineByNamespace: () => machine,
            spawnSession,
        } as unknown as Partial<SyncEngine>
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => { c.set('namespace', 'default'); await next() })
        app.route('/api', createMachinesRoutes(() => engine as SyncEngine))

        for (const key of ['message', 'prompt', 'text'] as const) {
            const response = await app.request('/api/machines/machine-1/spawn', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ directory: '/tmp/x', [key]: 'do the work' })
            })
            expect(response.status).toBe(400)
            const body = await response.json() as { error?: string; code?: string }
            expect(body.code).toBe('spawn_remit_not_supported')
            expect(body.error).toMatch(/spawn-peer|messages/i)
        }
    })

    it('accepts an explicit remote AGY machine spawn', async () => {
        const machine = createMachine()
        let captured: unknown[] | null = null
        const engine = {
            getMachine: () => machine,
            getMachineByNamespace: () => machine,
            spawnSession: async (...args: unknown[]) => {
                captured = args
                return { type: 'success', sessionId: 's-agy' }
            }
        } as unknown as Partial<SyncEngine>
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => { c.set('namespace', 'default'); await next() })
        app.route('/api', createMachinesRoutes(() => engine as SyncEngine))

        const response = await app.request('/api/machines/machine-1/spawn', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ directory: '/tmp/x', agent: 'agy', startingMode: 'remote' })
        })

        expect(response.status).toBe(200)
        expect(captured![15]).toBe('remote')
    })

    it('rejects a non-remote headless-agent machine spawn', async () => {
        const machine = createMachine()
        const spawnSession = () => { throw new Error('must not spawn') }
        const engine = {
            getMachine: () => machine,
            getMachineByNamespace: () => machine,
            spawnSession,
        } as unknown as Partial<SyncEngine>
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => { c.set('namespace', 'default'); await next() })
        app.route('/api', createMachinesRoutes(() => engine as SyncEngine))

        for (const agent of ['agy', 'dsh']) {
            for (const startingMode of ['local', 'pty']) {
                const response = await app.request('/api/machines/machine-1/spawn', {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ directory: '/tmp/x', agent, startingMode })
                })
                expect(response.status).toBe(400)
            }
        }
    })

    it('rejects non-remote startingMode when hub default agent is AGY and request omits agent', async () => {
        const machine = createMachine()
        const spawnSession = mock(async () => ({ type: 'success' as const, sessionId: 'session-1' }))
        const engine = {
            getMachine: () => machine,
            getMachineByNamespace: () => machine,
            spawnSession,
        } as unknown as Partial<SyncEngine>
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => { c.set('namespace', 'default'); await next() })
        app.route('/api', createMachinesRoutes(() => engine as SyncEngine, {
            getPeerSpawnDefaults: () => ({
                agent: 'agy',
                permissionMode: 'default',
                models: {}
            })
        }))

        const response = await app.request('/api/machines/machine-1/spawn', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ directory: '/tmp/x', startingMode: 'pty' })
        })
        expect(response.status).toBe(400)
        expect(await response.json()).toEqual({
            error: 'AGY only supports remote mode'
        })
        expect(spawnSession).not.toHaveBeenCalled()
    })

    it('returns 400 when /opencode-models is called without cwd', async () => {
        const machine = createMachine()
        const engine = {
            getMachine: () => machine,
            getMachineByNamespace: () => machine,
            listOpencodeModelsForCwd: async () => ({ success: true, availableModels: [] })
        } as Partial<SyncEngine>

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createMachinesRoutes(() => engine as SyncEngine))

        const response = await app.request('/api/machines/machine-1/opencode-models')

        expect(response.status).toBe(400)
        expect(await response.json()).toEqual({
            success: false,
            error: 'cwd query parameter is required'
        })
    })

    it('forwards cwd to listOpencodeModelsForCwd and returns availableModels', async () => {
        const machine = createMachine()
        const calls: Array<{ machineId: string; cwd: string }> = []
        const engine = {
            getMachine: () => machine,
            getMachineByNamespace: () => machine,
            listOpencodeModelsForCwd: async (machineId: string, cwd: string) => {
                calls.push({ machineId, cwd })
                return {
                    success: true,
                    availableModels: [
                        { modelId: 'ollama/exaone:4.5-33b-q8', name: 'Ollama/EXAONE 4.5 33B Q8' }
                    ],
                    currentModelId: 'ollama/exaone:4.5-33b-q8'
                }
            }
        } as Partial<SyncEngine>

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createMachinesRoutes(() => engine as SyncEngine))

        const response = await app.request(
            '/api/machines/machine-1/opencode-models?cwd=' + encodeURIComponent('/home/user/proj')
        )

        expect(response.status).toBe(200)
        expect(calls).toEqual([{ machineId: 'machine-1', cwd: '/home/user/proj' }])
        expect(await response.json()).toEqual({
            success: true,
            availableModels: [
                { modelId: 'ollama/exaone:4.5-33b-q8', name: 'Ollama/EXAONE 4.5 33B Q8' }
            ],
            currentModelId: 'ollama/exaone:4.5-33b-q8'
        })
    })

    it('forwards cwd to listGrokModelsForCwd for Create-session discovery', async () => {
        const machine = createMachine()
        const calls: Array<{ machineId: string; cwd: string }> = []
        const engine = {
            getMachine: () => machine,
            getMachineByNamespace: () => machine,
            listGrokModelsForCwd: async (machineId: string, cwd: string) => {
                calls.push({ machineId, cwd })
                return {
                    success: true,
                    availableModels: [{ modelId: 'grok-4.5' }],
                    currentModelId: 'grok-4.5'
                }
            }
        } as Partial<SyncEngine>

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createMachinesRoutes(() => engine as SyncEngine))

        const response = await app.request(
            '/api/machines/machine-1/grok-models?cwd=' + encodeURIComponent('/home/user/proj')
        )

        expect(response.status).toBe(200)
        expect(calls).toEqual([{ machineId: 'machine-1', cwd: '/home/user/proj' }])
        expect(await response.json()).toEqual({
            success: true,
            availableModels: [{ modelId: 'grok-4.5' }],
            currentModelId: 'grok-4.5'
        })
    })

    it('returns 503 when cursor-models is requested without a sync engine', async () => {
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createMachinesRoutes(() => null))

        const response = await app.request('/api/machines/machine-1/cursor-models')

        expect(response.status).toBe(503)
        expect(await response.json()).toEqual({
            success: false,
            error: 'Not connected'
        })
    })

    it('returns 500 when listing Cursor models fails', async () => {
        const machine = createMachine()
        const engine = {
            getMachine: () => machine,
            getMachineByNamespace: () => machine,
            listCursorModelsForMachine: async () => {
                throw new Error('rpc offline')
            }
        } as Partial<SyncEngine>

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createMachinesRoutes(() => engine as SyncEngine))

        const response = await app.request('/api/machines/machine-1/cursor-models')

        expect(response.status).toBe(500)
        expect(await response.json()).toEqual({
            success: false,
            error: 'rpc offline'
        })
    })

    it('returns Cursor models for an online machine', async () => {
        const machine = createMachine()
        const engine = {
            getMachine: () => machine,
            getMachineByNamespace: () => machine,
            listCursorModelsForMachine: async () => ({
                success: true,
                availableModels: [
                    { modelId: 'composer-2.5', name: 'Composer 2.5' },
                    { modelId: 'gpt-5.5-high-fast', name: 'GPT-5.5 High Fast' }
                ],
                currentModelId: 'composer-2.5'
            })
        } as Partial<SyncEngine>

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createMachinesRoutes(() => engine as SyncEngine))

        const response = await app.request('/api/machines/machine-1/cursor-models')

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({
            success: true,
            availableModels: [
                { modelId: 'composer-2.5', name: 'Composer 2.5' },
                { modelId: 'gpt-5.5-high-fast', name: 'GPT-5.5 High Fast' }
            ],
            currentModelId: 'composer-2.5'
        })
    })

    it('returns ACP wire ids from the machine RPC for New Session model pickers', async () => {
        const machine = createMachine()
        const engine = {
            getMachine: () => machine,
            getMachineByNamespace: () => machine,
            listCursorModelsForMachine: async () => ({
                success: true,
                availableModels: [
                    { modelId: 'composer-2.5[fast=true]', name: 'composer-2.5' },
                    { modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' }
                ],
                currentModelId: 'composer-2.5[fast=true]'
            })
        } as Partial<SyncEngine>

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createMachinesRoutes(() => engine as SyncEngine))

        const response = await app.request('/api/machines/machine-1/cursor-models')

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({
            success: true,
            availableModels: [
                { modelId: 'composer-2.5[fast=true]', name: 'composer-2.5' },
                { modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' }
            ],
            currentModelId: 'composer-2.5[fast=true]'
        })
    })

    describe('PATCH /machines/:id', () => {
        function createApp(engine: Partial<SyncEngine>) {
            const app = new Hono<WebAppEnv>()
            app.use('*', async (c, next) => {
                c.set('namespace', 'default')
                await next()
            })
            app.route('/api', createMachinesRoutes(() => engine as SyncEngine))
            return app
        }

        function patch(app: Hono<WebAppEnv>, body: unknown, machineId = 'machine-1') {
            return app.request(`/api/machines/${machineId}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body)
            })
        }

        it('renames a machine', async () => {
            const machine = createMachine()
            let captured: { id: string; displayName: string } | undefined
            const app = createApp({
                getMachine: () => machine,
                renameMachine: async (id: string, displayName: string) => {
                    captured = { id, displayName }
                }
            } as Partial<SyncEngine>)

            const response = await patch(app, { displayName: 'Workstation' })

            expect(response.status).toBe(200)
            expect(captured).toEqual({ id: 'machine-1', displayName: 'Workstation' })
        })

        it('trims the name before storing it', async () => {
            const machine = createMachine()
            let captured: string | undefined
            const app = createApp({
                getMachine: () => machine,
                renameMachine: async (_id: string, displayName: string) => {
                    captured = displayName
                }
            } as Partial<SyncEngine>)

            await patch(app, { displayName: '  Workstation  ' })

            expect(captured).toBe('Workstation')
        })

        it('clears the name when given an empty string', async () => {
            const machine = createMachine()
            let captured: string | undefined
            const app = createApp({
                getMachine: () => machine,
                renameMachine: async (_id: string, displayName: string) => {
                    captured = displayName
                }
            } as Partial<SyncEngine>)

            const response = await patch(app, { displayName: '   ' })

            expect(response.status).toBe(200)
            expect(captured).toBe('')
        })

        it('rejects a name longer than 64 characters', async () => {
            const machine = createMachine()
            let called = false
            const app = createApp({
                getMachine: () => machine,
                renameMachine: async () => {
                    called = true
                }
            } as Partial<SyncEngine>)

            const response = await patch(app, { displayName: 'x'.repeat(65) })

            expect(response.status).toBe(400)
            expect(called).toBe(false)
        })

        it('rejects a body without displayName', async () => {
            const machine = createMachine()
            const app = createApp({
                getMachine: () => machine,
                renameMachine: async () => {}
            } as Partial<SyncEngine>)

            expect((await patch(app, {})).status).toBe(400)
        })

        it('returns 404 for an unknown machine', async () => {
            const app = createApp({
                getMachine: () => undefined,
                renameMachine: async () => {}
            } as Partial<SyncEngine>)

            expect((await patch(app, { displayName: 'Nope' }, 'missing')).status).toBe(404)
        })

        it('returns 403 for a machine in another namespace', async () => {
            const machine = createMachine({ namespace: 'other' })
            const app = createApp({
                getMachine: () => machine,
                renameMachine: async () => {}
            } as Partial<SyncEngine>)

            expect((await patch(app, { displayName: 'Nope' })).status).toBe(403)
        })

        it('maps a concurrency failure to 409', async () => {
            const machine = createMachine()
            const app = createApp({
                getMachine: () => machine,
                renameMachine: async () => {
                    throw new Error('Machine was modified concurrently. Please try again.')
                }
            } as Partial<SyncEngine>)

            expect((await patch(app, { displayName: 'Workstation' })).status).toBe(409)
        })

        it('maps an unexpected failure to 500', async () => {
            const machine = createMachine()
            const app = createApp({
                getMachine: () => machine,
                renameMachine: async () => {
                    throw new Error('disk on fire')
                }
            } as Partial<SyncEngine>)

            expect((await patch(app, { displayName: 'Workstation' })).status).toBe(500)
        })
    })

    it('forwards an explicit agy model refresh to the machine and defaults to the cached catalog', async () => {
        const machine = createMachine()
        const calls: Array<{ refresh?: boolean } | undefined> = []
        const engine = {
            getMachine: () => machine,
            getMachineByNamespace: () => machine,
            listAgyModelsForMachine: (_machineId: string, options?: { refresh?: boolean }) => {
                calls.push(options)
                return Promise.resolve({ success: true, availableModels: [] })
            },
        } as unknown as Partial<SyncEngine>
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => { c.set('namespace', 'default'); await next() })
        app.route('/api', createMachinesRoutes(() => engine as SyncEngine))

        expect((await app.request('/api/machines/machine-1/agy-models')).status).toBe(200)
        expect((await app.request('/api/machines/machine-1/agy-models?refresh=true')).status).toBe(200)

        expect(calls).toEqual([{ refresh: false }, { refresh: true }])
    })

    it('returns a stable code when the DSH machine RPC target is absent', async () => {
        const machine = createMachine()
        const engine = {
            getMachine: () => machine,
            getMachineByNamespace: () => machine,
            listDshModelsForMachine: async () => {
                throw new RpcTargetMissingError('machine-1:listDshModels', 'handler-not-registered')
            }
        } as Partial<SyncEngine>
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => { c.set('namespace', 'default'); await next() })
        app.route('/api', createMachinesRoutes(() => engine as SyncEngine))

        const response = await app.request('/api/machines/machine-1/dsh-models')

        expect(response.status).toBe(503)
        expect(await response.json()).toMatchObject({ success: false, code: RPC_TARGET_MISSING_ERROR_CODE })
    })

    it('returns a stable code when the agy machine RPC target is absent', async () => {
        const machine = createMachine()
        const engine = {
            getMachine: () => machine,
            getMachineByNamespace: () => machine,
            listAgyModelsForMachine: async () => {
                throw new RpcTargetMissingError('machine-1:listAgyModels', 'handler-not-registered')
            }
        } as Partial<SyncEngine>
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => { c.set('namespace', 'default'); await next() })
        app.route('/api', createMachinesRoutes(() => engine as SyncEngine))

        const response = await app.request('/api/machines/machine-1/agy-models')

        expect(response.status).toBe(503)
        expect(await response.json()).toMatchObject({ success: false, code: RPC_TARGET_MISSING_ERROR_CODE })
    })

    it('forwards agent-quotas requests and refresh flag to SyncEngine.getAgentQuotas and rejects older runners with 409', async () => {
        const legacyMachine = createMachine()
        const capableMachine = createMachine({
            id: 'machine-2',
            metadata: {
                host: 'localhost',
                platform: 'darwin',
                happyCliVersion: '1.0.0',
                capabilities: [MACHINE_CAPABILITIES.AgentAvailability, MACHINE_CAPABILITIES.AgentQuotas]
            }
        })
        const calls: Array<{ refresh?: boolean } | undefined> = []
        const engine = {
            getMachine: (id: string) => id === 'machine-2' ? capableMachine : legacyMachine,
            getMachineByNamespace: (id: string) => id === 'machine-2' ? capableMachine : legacyMachine,
            getAgentQuotas: async (_machineId: string, options?: { refresh?: boolean }) => {
                calls.push(options)
                return {
                    accounts: [],
                    fetchedAt: 1700000000000
                }
            }
        } as unknown as Partial<SyncEngine>
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => { c.set('namespace', 'default'); await next() })
        app.route('/api', createMachinesRoutes(() => engine as SyncEngine))

        expect((await app.request('/api/machines/machine-1/agent-quotas')).status).toBe(409)
        expect((await app.request('/api/machines/machine-2/agent-quotas')).status).toBe(200)
        expect((await app.request('/api/machines/machine-2/agent-quotas?refresh=1')).status).toBe(200)
        expect(calls).toEqual([{ refresh: false }, { refresh: true }])
    })
})

describe('spawn group leader resolution', () => {
    it('uses parent as leader when parent leader was deleted', async () => {
        const machine = createMachine()
        let capturedGroupLeaderId: string | undefined
        const parent = { id: 'parent-1', namespace: 'default', metadata: { groupLeaderId: 'deleted-leader' } }
        const engine = {
            getMachine: () => machine,
            getSessionByNamespace: (id: string) => id === 'parent-1' ? parent : undefined,
            resolveSpawnGroupLeader: (parentId: string, namespace: string) => {
                if (parentId === 'parent-1' && namespace === 'default') return 'parent-1'
                return undefined
            },
            spawnSession: async (...args: unknown[]) => {
                capturedGroupLeaderId = args[18] as string | undefined
                return { type: 'success' as const, sessionId: 'child-1' }
            }
        } as Partial<SyncEngine>

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createMachinesRoutes(() => engine as SyncEngine))

        const response = await app.request('/api/machines/machine-1/spawn', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ directory: '/tmp/project', parentSessionId: 'parent-1' })
        })

        expect(response.status).toBe(200)
        expect(capturedGroupLeaderId).toBe('parent-1')
    })
})
