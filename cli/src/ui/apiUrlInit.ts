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

const warnedDestinations = new Set<string>()
let warningSink: (message: string) => void = (message) => console.warn(message)

/**
 * Route the warning somewhere other than stderr. The runner child is spawned
 * with its stdio ignored, so its only durable channel is the log file.
 */
export function setCleartextWarningSink(sink: (message: string) => void): void {
    warningSink = sink
}

/**
 * True when the destination is plain http or a plain WebSocket on a host that
 * is not this machine, so the CLI token would cross the network in the clear.
 */
function proxyConfigured(): boolean {
    const env = process.env
    return Boolean(env.HTTP_PROXY || env.http_proxy || env.HTTPS_PROXY || env.https_proxy)
}

/**
 * True when NO_PROXY keeps this host off the proxy, using the transport's own
 * matching rules: `*` bypasses everything, a bare entry is an exact host match
 * (so `localhost` does not cover `hub.localhost`), and a leading dot or a
 * dotted suffix entry covers subdomains.
 */
function proxyBypassed(host: string): boolean {
    const env = process.env
    const noProxy = (env.NO_PROXY ?? env.no_proxy ?? '').trim()
    if (!noProxy) return false
    if (noProxy === '*') return true
    const target = host.toLowerCase()
    return noProxy.split(',')
        .map(entry => entry.trim().toLowerCase())
        .filter(entry => entry.length > 0)
        .some(entry => {
            if (entry === '*') return true
            if (entry.startsWith('.')) {
                const suffix = entry.slice(1)
                return suffix.length > 0 && (target === suffix || target.endsWith(entry))
            }
            // Bare entries are exact matches unless they are themselves dotted,
            // which the transport treats as a subdomain rule.
            if (entry.includes('.')) {
                return target === entry || target.endsWith('.' + entry)
            }
            return target === entry
        })
}

/** True when a CLI token is configured in the environment or settings. Never prompts. */
export async function hasConfiguredCliToken(): Promise<boolean> {
    if ((process.env.CLI_API_TOKEN ?? '').trim()) return true
    const settings = await readSettings()
    return Boolean((settings.cliApiToken ?? '').trim())
}

export function sendsTokenCleartext(rawUrl: string): boolean {
    let url: URL
    try {
        url = new URL(rawUrl)
    } catch {
        return false
    }
    if (url.protocol !== 'http:' && url.protocol !== 'ws:') return false
    const host = url.hostname.replace(/^\[|\]$/g, '')
    if (LOOPBACK_HOSTS.has(host)) return false
    // A *.localhost name only stays on this machine when nothing proxies it:
    // the CLI's loopback bypass covers localhost and the loopback IPs, not
    // arbitrary subdomains.
    if (host.endsWith('.localhost') && (!proxyConfigured() || proxyBypassed(host))) return false
    return true
}

/**
 * One-line warning before the token leaves this machine over a cleartext
 * transport. A warning rather than a refusal: a self-hosted hub on a trusted
 * LAN is a real setup, it just should not be a silent one.
 *
 * Callers sit on request and reconnect paths, so a destination is announced
 * once per process: a hub that fails over to a second cleartext entry still
 * gets its own line, and the connection that keeps retrying does not.
 */
export function warnIfTokenSentCleartext(
    rawUrl: string,
    log: (message: string) => void = warningSink,
    seen: Set<string> = warnedDestinations
): boolean {
    if (!sendsTokenCleartext(rawUrl)) return false
    let host = rawUrl
    let protocol = 'http'
    let secure = 'https'
    try {
        const url = new URL(rawUrl)
        host = url.host
        protocol = url.protocol.slice(0, -1)
        secure = url.protocol === 'ws:' ? 'wss' : 'https'
    } catch {
        // fall back to the raw value
    }
    if (seen.has(host)) return false
    seen.add(host)
    log(
        'hapi warning: the CLI token is sent over plain ' + protocol + ' to ' + host
        + '. Anyone on the network path can read it. Use ' + secure
        + ', or reach a remote hub through a tunnel.'
    )
    return true
}
