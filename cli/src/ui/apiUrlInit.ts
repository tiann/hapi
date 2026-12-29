/**
 * API URL initialization module
 *
 * Handles HAPI_API_URL initialization with priority:
 * 1. Environment variable (highest - allows temporary override)
 * 2. Settings file (~/.hapi/settings.json)
 * 3. Default value (http://localhost:3006)
 */

import { configuration } from '@/configuration'
import { readSettings } from '@/persistence'

/** Where the active hub URL came from after initializeApiUrl(). */
export type ApiUrlSource = 'env' | 'settings' | 'default'

/**
 * Initialize API URL
 * Must be called before any API operations
 */
export async function initializeApiUrl(): Promise<ApiUrlSource> {
    // 1. Environment variable has highest priority (allows temporary override)
    if (process.env.HAPI_API_URL) {
        return 'env'
    }

    // 2. Read from settings file (new name first, then legacy)
    const settings = await readSettings()
    if (settings.apiUrl) {
        configuration._setApiUrl(settings.apiUrl)
        return 'settings'
    }
    if (settings.serverUrl) {
        // Migrate from legacy field name
        configuration._setApiUrl(settings.serverUrl)
        return 'settings'
    }

    // 3. Default value already set in configuration constructor
    return 'default'
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1'])

/**
 * True when the hub URL is plain http on a host that is not this machine, so
 * the CLI token would cross the network in the clear.
 */
export function sendsTokenCleartext(rawUrl: string): boolean {
    let url: URL
    try {
        url = new URL(rawUrl)
    } catch {
        return false
    }
    if (url.protocol !== 'http:') return false
    const host = url.hostname.replace(/^\[|\]$/g, '')
    return !(LOOPBACK_HOSTS.has(host) || host.endsWith('.localhost'))
}

const warnedDestinations = new Set<string>()

/**
 * One-line warning before the token leaves this machine over plain http.
 * A warning rather than a refusal: a self-hosted hub on a trusted LAN is a
 * real setup, it just should not be a silent one.
 *
 * Callers sit on request and reconnect paths, so a destination is announced
 * once per process: a hub that fails over to a second http entry still gets
 * its own line, and the connection that keeps retrying does not.
 */
export function warnIfTokenSentCleartext(
    rawUrl: string,
    log: (message: string) => void = console.warn,
    seen: Set<string> = warnedDestinations
): boolean {
    if (!sendsTokenCleartext(rawUrl)) return false
    let host = rawUrl
    try {
        host = new URL(rawUrl).host
    } catch {
        // fall back to the raw value
    }
    if (seen.has(host)) return false
    seen.add(host)
    log(
        'hapi warning: the CLI token is sent over plain http to ' + host
        + '. Anyone on the network path can read it. Use https, or reach a remote hub through a tunnel.'
    )
    return true
}
