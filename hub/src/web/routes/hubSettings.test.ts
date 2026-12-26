import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { STOCK_PEER_SPAWN_DEFAULTS } from '@hapi/protocol/peerSpawnDefaults'
import type { WebAppEnv } from '../middleware/auth'
import { createHubSettingsRoutes } from './hubSettings'
import { writeAutoBridgeTransientModelErrorsEnabled } from '../../config/autoBridgeTransientModelErrors'
import { writeSessionSummaryContractEnabled } from '../../config/sessionSummaryContract'
import { writeSessionSummaryInChatEnabled } from '../../config/sessionSummaryInChat'
import { isNameOnceTitlePolicyEnabled, setNameOnceTitlePolicyEnabled } from '../../store/sessionTitleLock'

const directories: string[] = []
const stockPeerSpawnDefaults = {
    ...STOCK_PEER_SPAWN_DEFAULTS,
    permissionMode: 'bypassPermissions' as const
}

afterEach(async () => {
    setNameOnceTitlePolicyEnabled(false)
    await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

describe('GET/PUT /api/hub-settings', () => {
    async function createApp(namespace = 'default') {
        const dataDir = await mkdtemp(join(tmpdir(), 'hapi-hub-settings-'))
        directories.push(dataDir)
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', namespace)
            await next()
        })
        app.route('/api', createHubSettingsRoutes(dataDir))
        return { app, dataDir }
    }

    it('returns default off for emit, chat display, auto-bridge, and stock peer spawn defaults', async () => {
        const { app } = await createApp()
        const response = await app.request('/api/hub-settings')
        expect(response.status).toBe(200)
        expect(response.headers.get('cache-control')).toBe('no-store')
        expect(await response.json()).toEqual({
            sessionSummaryContract: false,
            sessionSummaryInChat: false,
            autoBridgeTransientModelErrors: false,
            translateInputByDefault: false,
            followUpDefault: 'steer',
            agentTitlePolicy: 'allow_rename',
            aiSearchAgent: 'auto',
            aiSearchModels: {},
            aiSearchMachineId: null,
            peerSpawnDefaults: stockPeerSpawnDefaults
        })
    })

    it('persists emit toggle for owner without changing display or auto-bridge', async () => {
        const { app } = await createApp()
        const put = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionSummaryContract: true })
        })
        expect(put.status).toBe(200)
        expect(await put.json()).toEqual({
            sessionSummaryContract: true,
            sessionSummaryInChat: false,
            autoBridgeTransientModelErrors: false,
            translateInputByDefault: false,
            followUpDefault: 'steer',
            agentTitlePolicy: 'allow_rename',
            aiSearchAgent: 'auto',
            aiSearchModels: {},
            aiSearchMachineId: null,
            peerSpawnDefaults: stockPeerSpawnDefaults
        })

        const get = await app.request('/api/hub-settings')
        expect(await get.json()).toEqual({
            sessionSummaryContract: true,
            sessionSummaryInChat: false,
            autoBridgeTransientModelErrors: false,
            translateInputByDefault: false,
            followUpDefault: 'steer',
            agentTitlePolicy: 'allow_rename',
            aiSearchAgent: 'auto',
            aiSearchModels: {},
            aiSearchMachineId: null,
            peerSpawnDefaults: stockPeerSpawnDefaults
        })
    })

    it('persists chat display toggle for owner without changing emit', async () => {
        const { app, dataDir } = await createApp()
        await writeSessionSummaryContractEnabled(dataDir, true)

        const put = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionSummaryInChat: true })
        })
        expect(put.status).toBe(200)
        expect(await put.json()).toEqual({
            sessionSummaryContract: true,
            sessionSummaryInChat: true,
            autoBridgeTransientModelErrors: false,
            translateInputByDefault: false,
            followUpDefault: 'steer',
            agentTitlePolicy: 'allow_rename',
            aiSearchAgent: 'auto',
            aiSearchModels: {},
            aiSearchMachineId: null,
            peerSpawnDefaults: stockPeerSpawnDefaults
        })
    })

    it('persists autoBridgeTransientModelErrors toggle for owner', async () => {
        const { app } = await createApp()
        const put = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ autoBridgeTransientModelErrors: true })
        })
        expect(put.status).toBe(200)
        expect(await put.json()).toEqual({
            sessionSummaryContract: false,
            sessionSummaryInChat: false,
            autoBridgeTransientModelErrors: true,
            translateInputByDefault: false,
            followUpDefault: 'steer',
            agentTitlePolicy: 'allow_rename',
            aiSearchAgent: 'auto',
            aiSearchModels: {},
            aiSearchMachineId: null,
            peerSpawnDefaults: stockPeerSpawnDefaults
        })
    })

    it('persists the follow-up default for owner', async () => {
        const { app } = await createApp()
        const put = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ followUpDefault: 'queue' })
        })
        expect(put.status).toBe(200)
        expect(((await (await app.request('/api/hub-settings')).json()) as { followUpDefault?: string }).followUpDefault).toBe('queue')
    })

    it('persists aiSearchAgent for owner and rejects unsupported agents', async () => {
        const { app } = await createApp()
        const bad = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ aiSearchAgent: 'unknown-agent' })
        })
        expect(bad.status).toBe(400)

        const putPi = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ aiSearchAgent: 'pi' })
        })
        expect(putPi.status).toBe(200)
        expect(((await putPi.json()) as { aiSearchAgent?: string }).aiSearchAgent).toBe('pi')
        const get = await app.request('/api/hub-settings')
        expect(((await get.json()) as { aiSearchAgent?: string }).aiSearchAgent).toBe('pi')
    })

    it('chooses and clears the AI search machine for owner', async () => {
        const { app } = await createApp()
        const put = async (body: object) => {
            const response = await app.request('/api/hub-settings', {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(body)
            })
            return { status: response.status, body: await response.json() as { aiSearchMachineId?: string | null } }
        }
        expect(await put({ aiSearchMachineId: 'machine-1' })).toMatchObject({ status: 200, body: { aiSearchMachineId: 'machine-1' } })
        // Another setting leaves the choice alone.
        expect(await put({ aiSearchAgent: 'codex' })).toMatchObject({ status: 200, body: { aiSearchMachineId: 'machine-1' } })
        expect((await put({ aiSearchMachineId: ' ' })).status).toBe(400)
        expect((await put({ aiSearchMachineId: 'machine-2', aiSearchAgent: 'pi' })).status).toBe(400)
        expect(await put({ aiSearchMachineId: null })).toMatchObject({ status: 200, body: { aiSearchMachineId: null } })
    })

    it('tells only the owner which machine AI search uses', async () => {
        const { app, dataDir } = await createApp()
        await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ aiSearchMachineId: 'machine-1' })
        })
        const read = async (namespace: string) => {
            const reader = new Hono<WebAppEnv>()
            reader.use('*', async (c, next) => {
                c.set('namespace', namespace)
                await next()
            })
            reader.route('/api', createHubSettingsRoutes(dataDir))
            return await (await reader.request('/api/hub-settings')).json()
        }
        expect(await read('default')).toHaveProperty('aiSearchMachineId', 'machine-1')
        const other = await read('team')
        expect(other).toHaveProperty('aiSearchAgent')
        expect(other).not.toHaveProperty('aiSearchMachineId')
    })

    it('merges and clears per-agent aiSearchModels for owner', async () => {
        const { app } = await createApp()
        const putClaude = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ aiSearchModels: { claude: 'haiku' } })
        })
        expect(putClaude.status).toBe(200)
        expect(((await putClaude.json()) as { aiSearchModels?: Record<string, string> }).aiSearchModels).toEqual({
            claude: 'haiku'
        })

        const putPi = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ aiSearchModels: { pi: 'openai/gpt-5-mini' } })
        })
        expect(putPi.status).toBe(200)
        expect(((await putPi.json()) as { aiSearchModels?: Record<string, string> }).aiSearchModels).toEqual({
            claude: 'haiku',
            pi: 'openai/gpt-5-mini'
        })

        const clearClaude = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ aiSearchModels: { claude: '' } })
        })
        expect(clearClaude.status).toBe(200)
        expect(((await clearClaude.json()) as { aiSearchModels?: Record<string, string> }).aiSearchModels).toEqual({
            pi: 'openai/gpt-5-mini'
        })
    })

    it('persists agentTitlePolicy name_once for owner', async () => {
        const { app } = await createApp()
        expect(isNameOnceTitlePolicyEnabled()).toBe(false)
        const put = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ agentTitlePolicy: 'name_once' })
        })
        expect(put.status).toBe(200)
        expect(await put.json()).toEqual({
            sessionSummaryContract: false,
            sessionSummaryInChat: false,
            autoBridgeTransientModelErrors: false,
            translateInputByDefault: false,
            followUpDefault: 'steer',
            agentTitlePolicy: 'name_once',
            aiSearchAgent: 'auto',
            aiSearchModels: {},
            aiSearchMachineId: null,
            peerSpawnDefaults: stockPeerSpawnDefaults
        })
        // Runtime flag applies only after a successful settings commit (#2831).
        expect(isNameOnceTitlePolicyEnabled()).toBe(true)
        const get = await app.request('/api/hub-settings')
        expect(await get.json()).toMatchObject({ agentTitlePolicy: 'name_once' })
    })

    it('persists peer spawn defaults', async () => {
        const { app } = await createApp()
        const put = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                peerSpawnDefaults: {
                    agent: 'cursor',
                    permissionMode: 'yolo',
                    models: { cursor: 'auto' }
                }
            })
        })
        expect(put.status).toBe(200)
        expect(await put.json()).toEqual({
            sessionSummaryContract: false,
            sessionSummaryInChat: false,
            autoBridgeTransientModelErrors: false,
            translateInputByDefault: false,
            followUpDefault: 'steer',
            agentTitlePolicy: 'allow_rename',
            aiSearchAgent: 'auto',
            aiSearchModels: {},
            aiSearchMachineId: null,
            peerSpawnDefaults: {
                agent: 'cursor',
                permissionMode: 'yolo',
                models: {
                    claude: 'sonnet',
                    cursor: 'auto'
                }
            }
        })
    })

    it('clears a saved peer spawn model override with an empty string', async () => {
        const { app } = await createApp()
        await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                peerSpawnDefaults: {
                    agent: 'codex',
                    permissionMode: 'default',
                    models: { codex: 'gpt-5' }
                }
            })
        })

        const clear = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                peerSpawnDefaults: {
                    agent: 'codex',
                    permissionMode: 'default',
                    models: { codex: '' }
                }
            })
        })
        expect(clear.status).toBe(200)
        expect(await clear.json()).toEqual({
            sessionSummaryContract: false,
            sessionSummaryInChat: false,
            autoBridgeTransientModelErrors: false,
            translateInputByDefault: false,
            followUpDefault: 'steer',
            agentTitlePolicy: 'allow_rename',
            aiSearchAgent: 'auto',
            aiSearchModels: {},
            aiSearchMachineId: null,
            peerSpawnDefaults: {
                agent: 'codex',
                permissionMode: 'default',
                models: {
                    claude: 'sonnet'
                }
            }
        })
    })

    it('rejects invalid body', async () => {
        const { app } = await createApp()
        const response = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionSummaryContract: 'yes' })
        })
        expect(response.status).toBe(400)
    })

    it('rejects combined two-field updates', async () => {
        const { app } = await createApp()
        const response = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                sessionSummaryContract: true,
                autoBridgeTransientModelErrors: true
            })
        })
        expect(response.status).toBe(400)
        expect(await response.json()).toEqual({ error: 'Update one hub setting per request' })
    })

    it('rejects retired gemini as peer spawn default agent', async () => {
        const { app } = await createApp()
        const response = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                peerSpawnDefaults: { agent: 'gemini' }
            })
        })
        expect(response.status).toBe(400)
    })

    it('rejects empty body', async () => {
        const { app } = await createApp()
        const response = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({})
        })
        expect(response.status).toBe(400)
    })

    it('rejects non-default namespaces for PUT but allows GET', async () => {
        const { app, dataDir } = await createApp('default')
        await writeSessionSummaryInChatEnabled(dataDir, true)

        const tenantApp = new Hono<WebAppEnv>()
        tenantApp.use('*', async (c, next) => {
            c.set('namespace', 'tenant')
            await next()
        })
        tenantApp.route('/api', createHubSettingsRoutes(dataDir))

        const get = await tenantApp.request('/api/hub-settings')
        expect(get.status).toBe(200)
        expect(await get.json()).toEqual({
            sessionSummaryContract: false,
            sessionSummaryInChat: true,
            autoBridgeTransientModelErrors: false,
            translateInputByDefault: false,
            followUpDefault: 'steer',
            agentTitlePolicy: 'allow_rename',
            aiSearchAgent: 'auto',
            aiSearchModels: {},
            peerSpawnDefaults: stockPeerSpawnDefaults
        })

        const put = await tenantApp.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionSummaryContract: true })
        })
        expect(put.status).toBe(403)
    })

    it('survives a prior write via settings helpers', async () => {
        const { app, dataDir } = await createApp()
        await writeSessionSummaryContractEnabled(dataDir, true)
        await writeSessionSummaryInChatEnabled(dataDir, true)
        await writeAutoBridgeTransientModelErrorsEnabled(dataDir, true)
        const response = await app.request('/api/hub-settings')
        expect(await response.json()).toEqual({
            sessionSummaryContract: true,
            sessionSummaryInChat: true,
            autoBridgeTransientModelErrors: true,
            translateInputByDefault: false,
            followUpDefault: 'steer',
            agentTitlePolicy: 'allow_rename',
            aiSearchAgent: 'auto',
            aiSearchModels: {},
            aiSearchMachineId: null,
            peerSpawnDefaults: stockPeerSpawnDefaults
        })
    })

    it('persists the translation default for the owner', async () => {
        const { app } = await createApp()
        const put = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ translateInputByDefault: true })
        })
        expect(put.status).toBe(200)
        expect(((await put.json()) as { translateInputByDefault: boolean }).translateInputByDefault).toBe(true)
        const get = await app.request('/api/hub-settings')
        expect(((await get.json()) as { translateInputByDefault: boolean }).translateInputByDefault).toBe(true)
    })

    it('refuses to turn the translation default on without a provider', async () => {
        const dataDir = await mkdtemp(join(tmpdir(), 'hapi-hub-settings-'))
        directories.push(dataDir)
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        const engine = { isInputTranslationAvailable: () => false }
        app.route('/api', createHubSettingsRoutes(dataDir, () => engine as never))
        const on = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ translateInputByDefault: true })
        })
        expect(on.status).toBe(400)
        const off = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ translateInputByDefault: false })
        })
        expect(off.status).toBe(200)
    })
})
