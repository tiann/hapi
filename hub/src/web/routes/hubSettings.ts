import { Hono } from 'hono'
import {
    AI_SEARCH_AGENTS,
    UpdateHubSettingsRequestSchema,
    normalizeAiSearchModel,
    normalizeAiSearchModels,
    type AiSearchAgentSetting,
    type HubSettingsResponse
} from '@hapi/protocol'
import { mergePeerSpawnDefaults } from '@hapi/protocol/peerSpawnDefaults'
import {
    agentTitlePolicyFromSettings,
    applyAgentTitlePolicyRuntime,
    normalizeAgentTitlePolicy
} from '../../config/agentTitlePolicy'
import { clearNameOnceTitleLocks } from '../../config/clearNameOnceTitleLocks'
import {
    getSettingsFile,
    readSettingsOrThrowCached,
    updateSettings,
    type Settings
} from '../../config/settings'
import { applyPeerSpawnDefaultsPatch } from '../../config/peerSpawnDefaults'
import { writeAutoBridgeTransientModelErrorsEnabled } from '../../config/autoBridgeTransientModelErrors'
import type { SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'

const OWNER_ONLY_ERROR = 'Hub settings are only available to the hub owner'

function normalizeAiSearchAgentSetting(value: unknown): AiSearchAgentSetting {
    if (value === 'auto') return 'auto'
    if (typeof value === 'string' && (AI_SEARCH_AGENTS as readonly string[]).includes(value)) {
        return value as AiSearchAgentSetting
    }
    return 'auto'
}

/** Pure serializer — no runtime mutations (PUT must not apply policy pre-commit). */
function serializeHubSettings(settings: Settings): HubSettingsResponse {
    return {
        sessionSummaryContract: settings.sessionSummaryContract === true,
        sessionSummaryInChat: settings.sessionSummaryInChat === true,
        autoBridgeTransientModelErrors: settings.autoBridgeTransientModelErrors === true,
        translateInputByDefault: settings.translateInputByDefault === true,
        followUpDefault: settings.followUpDefault === 'queue' ? 'queue' : 'steer',
        agentTitlePolicy: agentTitlePolicyFromSettings(settings),
        aiSearchAgent: normalizeAiSearchAgentSetting(settings.aiSearchAgent),
        aiSearchModels: normalizeAiSearchModels(settings.aiSearchModels),
        aiSearchMachineId: settings.aiSearchMachineId ?? null,
        peerSpawnDefaults: mergePeerSpawnDefaults(settings.peerSpawnDefaults)
    }
}

/** Read path: sync the process-wide flag from committed settings. */
function toHubSettings(settings: Settings): HubSettingsResponse {
    const response = serializeHubSettings(settings)
    applyAgentTitlePolicyRuntime(response.agentTitlePolicy)
    return response
}

export function createHubSettingsRoutes(
    dataDir: string,
    getSyncEngine?: () => SyncEngine | null
): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()

    // Authenticated readers (any namespace) can observe hub-wide display/emit
    // flags. Mutations stay owner-only below.
    app.get('/hub-settings', async (c) => {
        c.header('Cache-Control', 'no-store')
        const settings = await readSettingsOrThrowCached(getSettingsFile(dataDir))
        const { aiSearchMachineId, ...shared } = toHubSettings(settings)
        // Other namespaces cannot use the owner's machine, so do not name it.
        return c.json(c.get('namespace') === 'default' ? { ...shared, aiSearchMachineId } : shared)
    })

    app.put('/hub-settings', async (c) => {
        if (c.get('namespace') !== 'default') {
            return c.json({ error: OWNER_ONLY_ERROR }, 403)
        }
        const json = await c.req.json().catch(() => null)
        const parsed = UpdateHubSettingsRequestSchema.safeParse(json)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body' }, 400)
        }
        const providedFieldCount = [
            parsed.data.sessionSummaryContract,
            parsed.data.sessionSummaryInChat,
            parsed.data.autoBridgeTransientModelErrors,
            parsed.data.translateInputByDefault,
            parsed.data.followUpDefault,
            parsed.data.agentTitlePolicy,
            parsed.data.aiSearchAgent,
            parsed.data.aiSearchModels,
            parsed.data.aiSearchMachineId
        ].filter((value) => value !== undefined).length
        if (providedFieldCount > 1) {
            return c.json({ error: 'Update one hub setting per request' }, 400)
        }
        if (parsed.data.translateInputByDefault === true) {
            const engine = getSyncEngine?.() ?? null
            if (engine && !engine.isInputTranslationAvailable()) {
                return c.json({ error: 'Input translation is not configured on this hub' }, 400)
            }
        }
        // Auto-bridge is not a plain settings write: SyncEngine fans the pref out
        // to live Cursor CLIs and rolls the disk value back if any session refuses.
        // Keep it outside the updateSettings transaction so the engine owns both
        // halves under its own lock; the write still goes through updateSettings
        // underneath, so the settings read cache stays write-through fresh.
        if (parsed.data.autoBridgeTransientModelErrors !== undefined) {
            const enabled = parsed.data.autoBridgeTransientModelErrors
            const engine = getSyncEngine?.() ?? null
            if (engine) {
                try {
                    // Disk write + fanout + rollback share SyncEngine's lock so
                    // concurrent PUTs cannot leave CLI prefs ahead of settings.json.
                    await engine.applyAutoBridgeTransientModelErrorsSetting(dataDir, enabled)
                } catch (error) {
                    const message = error instanceof Error
                        ? error.message
                        : 'Failed to update every active Cursor session'
                    return c.json({ error: message }, 409)
                }
            } else {
                await writeAutoBridgeTransientModelErrorsEnabled(dataDir, enabled)
            }
        }
        const settingsFile = getSettingsFile(dataDir)
        const response = await updateSettings(settingsFile, (current) => {
            const settings: Settings = { ...current }
            if (parsed.data.sessionSummaryContract !== undefined) {
                settings.sessionSummaryContract = parsed.data.sessionSummaryContract
            }
            if (parsed.data.sessionSummaryInChat !== undefined) {
                settings.sessionSummaryInChat = parsed.data.sessionSummaryInChat
            }
            if (parsed.data.translateInputByDefault !== undefined) {
                settings.translateInputByDefault = parsed.data.translateInputByDefault
            }
            if (parsed.data.followUpDefault !== undefined) {
                settings.followUpDefault = parsed.data.followUpDefault
            }
            if (parsed.data.agentTitlePolicy !== undefined) {
                settings.agentTitlePolicy = normalizeAgentTitlePolicy(parsed.data.agentTitlePolicy)
            }
            if (parsed.data.aiSearchAgent !== undefined) {
                settings.aiSearchAgent = normalizeAiSearchAgentSetting(parsed.data.aiSearchAgent)
            }
            if (parsed.data.aiSearchModels !== undefined) {
                const nextModels = { ...normalizeAiSearchModels(current.aiSearchModels) }
                for (const agent of AI_SEARCH_AGENTS) {
                    if (Object.prototype.hasOwnProperty.call(parsed.data.aiSearchModels, agent)) {
                        const raw = parsed.data.aiSearchModels[agent]
                        const normalized = normalizeAiSearchModel(raw)
                        if (normalized) {
                            nextModels[agent] = normalized
                        } else {
                            delete nextModels[agent]
                        }
                    }
                }
                settings.aiSearchModels = nextModels
            }
            if (parsed.data.aiSearchMachineId === null) {
                delete settings.aiSearchMachineId
            } else if (parsed.data.aiSearchMachineId !== undefined) {
                settings.aiSearchMachineId = parsed.data.aiSearchMachineId
            }
            if (parsed.data.peerSpawnDefaults !== undefined) {
                settings.peerSpawnDefaults = applyPeerSpawnDefaultsPatch(
                    current,
                    parsed.data.peerSpawnDefaults
                )
            }
            const result = serializeHubSettings(settings)
            return {
                settings,
                result,
                // Apply only after the settings file write succeeds (#2831).
                afterCommit: () => applyAgentTitlePolicyRuntime(result.agentTitlePolicy)
            }
        })
        // Idempotent: every allow_rename PUT (and startup) clears leftover name_once
        // stamps so a crash between commit and cleanup cannot leave stale padlocks (#2831).
        if (response.agentTitlePolicy === 'allow_rename') {
            const engine = getSyncEngine?.() ?? null
            if (engine && typeof engine.getSessions === 'function' && typeof engine.renameSession === 'function') {
                await clearNameOnceTitleLocks(
                    engine.getSessions(),
                    async (sessionId) => {
                        // Re-check live metadata so a user padlock saved during the
                        // walk is not cleared by a stale snapshot (#2831).
                        const live = engine.getSession?.(sessionId)?.metadata as {
                            titleLocked?: boolean
                            titleLockSource?: string
                        } | null | undefined
                        if (live?.titleLocked === true && live.titleLockSource === 'name_once') {
                            await engine.renameSession(sessionId, undefined, false)
                        }
                    }
                )
            }
        }
        c.header('Cache-Control', 'no-store')
        return c.json(response)
    })

    return app
}
