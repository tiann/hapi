/**
 * Match CLI `initializeApiUrl` / `configuration.apiUrl`:
 * HAPI_API_URL → settings.apiUrl → settings.serverUrl → localhost.
 * Do not honor HAPI_HOST — a stale helper env must not send the current CLI
 * access token to another hub when the wrapper left HAPI_API_URL unset.
 * Do not honor HAPI_SETTINGS — CLI reads settings under HAPI_HOME only.
 *
 * Empty-env asymmetry (deliberate — do not "align" these):
 * - Absent/blank CLI_API_TOKEN may fall through to settings: that only changes
 *   *which* credential is used, not *where* it is sent.
 * - Present-but-blank HAPI_API_URL must refuse (not fall through to settings):
 *   blank is not unset — a wrapper tried and produced nothing; silently
 *   retargeting the credential to another hub is the failure to refuse.
 * - HAPI_HOME must not `.trim()`: trailing whitespace is a real path component
 *   the CLI preserves (see resolveDisplayLinksHapiHome).
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

/**
 * Match CLI `resolveHapiHomeDir`: preserve whitespace in HAPI_HOME, expand a
 * leading `~`, and always return an absolute path. Do not `.trim()` — a wrapped
 * session whose home ends in a space must hit the same directory as the CLI.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function resolveDisplayLinksHapiHome(env = process.env) {
    if (env.HAPI_HOME) {
        const absolute = resolve(env.HAPI_HOME.replace(/^~(?=[\\/]|$)/, homedir()))
        if (env === process.env && env.HAPI_HOME !== absolute) {
            env.HAPI_HOME = absolute
        }
        return absolute
    }
    return join(homedir(), '.hapi')
}

function resolveSettingsPath(env = process.env, settingsPath) {
    // Explicit path is for tests / callers that already resolved HAPI_HOME.
    if (typeof settingsPath === 'string' && settingsPath.trim()) {
        return settingsPath.trim()
    }
    return join(resolveDisplayLinksHapiHome(env), 'settings.json')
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
 * Owning operator-chat hub row for display-links self-target.
 * Prefer HAPI_CURSOR_ORIGIN_SESSION_ID (Cursor ACP launcher stamp) when set —
 * never fall through to HAPI_SESSION_ID in that case (remote Cursor worker-row
 * bug). When origin is unset, HAPI_SESSION_ID is the chat (non-Cursor).
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function resolveDisplayLinksOwningSessionId(env = process.env) {
    const origin = typeof env.HAPI_CURSOR_ORIGIN_SESSION_ID === 'string'
        ? env.HAPI_CURSOR_ORIGIN_SESSION_ID.trim()
        : ''
    if (origin) return origin
    return typeof env.HAPI_SESSION_ID === 'string' ? env.HAPI_SESSION_ID.trim() : ''
}

/**
 * Match CLI precedence: a nonempty HAPI_API_URL override wins over settings.
 * Whitespace-only / invalid overrides fail closed — never fall through to a
 * saved settings hub (would POST CLI_API_TOKEN to the wrong origin).
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{ settingsPath?: string }} [options]
 * @returns {string}
 */
export function resolveDisplayLinksHubBase(env = process.env, options = {}) {
    if (typeof env.HAPI_API_URL === 'string') {
        const fromApi = env.HAPI_API_URL.trim()
        if (!fromApi) {
            throw new Error(
                'HAPI_API_URL is set but empty/whitespace; refusing to fall back to settings hub',
            )
        }
        let parsed
        try {
            parsed = new URL(fromApi)
        } catch {
            throw new Error(`HAPI_API_URL is not a valid URL: ${fromApi}`)
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            throw new Error(`HAPI_API_URL must be http(s): ${fromApi}`)
        }
        return fromApi
    }
    const fromSettings = readHubFromSettings(resolveSettingsPath(env, options.settingsPath))
    if (fromSettings) return fromSettings
    return 'http://localhost:3006'
}
