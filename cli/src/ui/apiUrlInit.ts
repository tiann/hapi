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

/** True when a CLI token is configured in the environment or settings. Never prompts. */
export async function hasConfiguredCliToken(): Promise<boolean> {
    if ((process.env.CLI_API_TOKEN ?? '').trim()) return true
    const settings = await readSettings()
    return Boolean((settings.cliApiToken ?? '').trim())
}

/**
 * True when a proxy variable applies to this request's scheme. Axios and Bun
 * pick the proxy by scheme, so an HTTPS-only proxy says nothing about an http
 * request; ALL_PROXY covers every scheme.
 */
function proxyAppliesTo(protocol: string, env: NodeJS.ProcessEnv): boolean {
    if (env.ALL_PROXY || env.all_proxy) return true
    if (protocol === 'http:' || protocol === 'ws:') {
        return Boolean(env.HTTP_PROXY || env.http_proxy)
    }
    return Boolean(env.HTTPS_PROXY || env.https_proxy)
}

/**
 * True when the bypass the transport actually reads keeps this loopback host
 * off the proxy. The first nonempty raw value wins (a whitespace-only list is
 * nonempty and matches nothing), and only an exact host entry or a wildcard
 * counts.
 */
function loopbackBypassesProxy(host: string, env: NodeJS.ProcessEnv): boolean {
    const raw = (env.no_proxy ?? '') !== '' ? env.no_proxy as string : (env.NO_PROXY ?? '')
    const effective = raw.trim()
    if (!effective) return false
    return effective.split(',')
        .map((entry) => entry.trim().toLowerCase())
        .some((entry) => entry === '*' || entry === host.toLowerCase())
}

export function sendsTokenCleartext(
    rawUrl: string,
    env: NodeJS.ProcessEnv = process.env
): boolean {
    let url: URL
    try {
        url = new URL(rawUrl)
    } catch {
        return false
    }
    if (url.protocol !== 'http:' && url.protocol !== 'ws:') return false
    const host = url.hostname.replace(/^\[|\]$/g, '')
    if (LOOPBACK_HOSTS.has(host)) {
        // Startup normally keeps loopback off the proxy; when it did not, the
        // request can leave the machine and the warning is warranted.
        return proxyAppliesTo(url.protocol, env) && !loopbackBypassesProxy(host, env)
    }
    // A *.localhost subdomain warns: whether a proxy takes it depends on the
    // transport's own rules, and a missing warning hides a real exposure.
    return true
}

/**
 * Redirect guard for a request whose body carries the token: Axios replays a
 * 307/308 against the new location, so the destination is checked again there.
 */
export function cleartextRedirectGuard(
    log: (message: string) => void = warningSink
): (options: {
    href?: string
    protocol?: string
    host?: string
    path?: string
    method?: string
}) => void {
    return (options) => {
        // A 301/302/303 turns the POST into a bodyless GET, so the token never
        // reaches the new destination; only a method-preserving redirect does.
        if (typeof options.method === 'string' && options.method.toUpperCase() !== 'POST') {
            return
        }
        const target = options.href
            ?? (options.protocol && options.host ? `${options.protocol}//${options.host}${options.path ?? ''}` : '')
        if (target) {
            warnIfTokenSentCleartext(target, log)
        }
    }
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
