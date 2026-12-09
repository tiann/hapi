/**
 * Match CLI `initializeApiUrl` / `configuration.apiUrl`:
 * HAPI_API_URL → settings.apiUrl → settings.serverUrl → localhost.
 * Do not honor HAPI_HOST — a stale helper env must not send the current CLI
 * access token to another hub when the wrapper left HAPI_API_URL unset.
 * Do not honor HAPI_SETTINGS — CLI reads settings under HAPI_HOME only.
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

function resolveSettingsPath(env = process.env, settingsPath) {
    // Explicit path is for tests / callers that already resolved HAPI_HOME.
    if (typeof settingsPath === 'string' && settingsPath.trim()) {
        return settingsPath.trim()
    }
    const homeOverride = env.HAPI_HOME?.trim()
    const home = homeOverride
        ? homeOverride.replace(/^~(?=$|[\\/])/, homedir())
        : join(homedir(), '.hapi')
    return join(home, 'settings.json')
}

function readHubFromSettings(settingsPath) {
    try {
        const settings = JSON.parse(readFileSync(settingsPath, 'utf8'))
        if (typeof settings?.apiUrl === 'string' && settings.apiUrl.trim()) {
            return settings.apiUrl.trim()
        }
        if (typeof settings?.serverUrl === 'string' && settings.serverUrl.trim()) {
            return settings.serverUrl.trim()
        }
    } catch {
        // Missing or malformed settings — fall through to default.
    }
    return null
}

function readCliTokenFromSettings(settingsPath) {
    try {
        const settings = JSON.parse(readFileSync(settingsPath, 'utf8'))
        if (typeof settings?.cliApiToken === 'string' && settings.cliApiToken.trim()) {
            return settings.cliApiToken.trim()
        }
    } catch {
        // Missing or malformed settings — no saved token.
    }
    return null
}

/**
 * Match CLI `initializeToken` / `configuration.cliApiToken`:
 * non-empty CLI_API_TOKEN → settings.cliApiToken → null.
 * Empty env must not block the settings fallback (`??` would).
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{ settingsPath?: string }} [options]
 * @returns {string | null}
 */
export function resolveDisplayLinksCliToken(env = process.env, options = {}) {
    const fromEnv = typeof env.CLI_API_TOKEN === 'string' ? env.CLI_API_TOKEN.trim() : ''
    if (fromEnv) return fromEnv
    return readCliTokenFromSettings(resolveSettingsPath(env, options.settingsPath))
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{ settingsPath?: string }} [options]
 */
export function resolveDisplayLinksHubBase(env = process.env, options = {}) {
    const fromApi = env.HAPI_API_URL?.trim()
    if (fromApi) return fromApi
    const fromSettings = readHubFromSettings(resolveSettingsPath(env, options.settingsPath))
    if (fromSettings) return fromSettings
    return 'http://localhost:3006'
}
