/**
 * display_links payload: clickable http(s) URLs constructed outside the model.
 *
 * Stored href bytes must equal the caller-constructed string. Do not canonicalize
 * via `new URL().href` (that can add trailing slashes / lowercase hosts).
 */

/**
 * Validate + normalize a hub base before CLI credential / session fetches.
 * Mirror `scripts/tooling/hapi-display-links-hub.mjs` `assertValidHubUrl`: blank
 * throws, unparseable throws, non-http(s) throws, then strip trailing slashes so
 * `${base}/api/...` never doubles. Two copies are forced — the `.mjs` helpers
 * are standalone scripts with no build step, so they cannot import this
 * TypeScript module. Do not "consolidate" them into one runtime.
 */
export function assertValidDisplayLinksHubUrl(raw: unknown, label: string): string {
    const trimmed = typeof raw === 'string' ? raw.trim() : ''
    if (!trimmed) {
        throw new Error(
            `${label} is set but empty/whitespace; refusing to fall back to another hub`,
        )
    }
    let parsed: URL
    try {
        parsed = new URL(trimmed)
    } catch {
        throw new Error(`${label} is not a valid URL: ${trimmed}`)
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`${label} must be http(s): ${trimmed}`)
    }
    return trimmed.replace(/\/+$/, '')
}

export const DISPLAY_LINKS_PAYLOAD_TYPE = 'display-links' as const

/** Loopback path on the session HappyServer for shell fallback (all flavors). */
export const DISPLAY_LINKS_LOCAL_PATH = '/display-links' as const

export const MAX_DISPLAY_LINKS = 20
export const MAX_DISPLAY_LINK_HREF_LENGTH = 2048
export const MAX_DISPLAY_LINK_TITLE_LENGTH = 255

/**
 * Loopback POST /display-links body cap. Sized for the shared validator ceiling
 * under worst-case JSON escaping (`\uXXXX` = 6 ASCII bytes per BMP code unit)
 * plus titles and framing so a valid MCP batch is not rejected before parse.
 */
export const MAX_DISPLAY_LINKS_REQUEST_BODY_BYTES =
    MAX_DISPLAY_LINKS * (
        MAX_DISPLAY_LINK_HREF_LENGTH * 6
        + MAX_DISPLAY_LINK_TITLE_LENGTH * 6
        + 64
    ) + 4096

const DENY_SCHEMES = new Set(['javascript', 'data', 'vbscript', 'file'])

export type DisplayLink = {
    href: string
    title?: string
}

export type DisplayLinksPayload = {
    type: typeof DISPLAY_LINKS_PAYLOAD_TYPE
    urls: DisplayLink[]
    id: string
}

/**
 * Strip only leading/trailing ASCII whitespace. URL parsing discards that
 * padding, while Unicode spaces such as U+00A0 stay part of the destination
 * (`/report` plus NBSP is `/report%C2%A0`). `String.prototype.trim` would
 * remove those characters and change the stored href.
 */
export function stripDisplayLinkHrefPadding(href: string): string {
    return href.replace(/^[\t\n\x0B\f\r ]+/, '').replace(/[\t\n\x0B\f\r ]+$/, '')
}

/**
 * Extract a scheme the same way markdown-text classifyScheme does: up to two
 * decodeURIComponent passes, then strip ASCII controls/whitespace from the
 * scheme name so `java\nscript:` cannot bypass the deny list.
 */
export function displayLinkScheme(href: string): string | null {
    let value = href.trimStart()
    for (let i = 0; i < 2; i++) {
        try {
            const next = decodeURIComponent(value)
            if (next === value) break
            value = next
        } catch {
            break
        }
    }
    const colonIndex = value.indexOf(':')
    if (colonIndex <= 0) return null
    const boundaryIdx = value.search(/[/?#]/)
    if (boundaryIdx >= 0 && boundaryIdx < colonIndex) return null
    return value.slice(0, colonIndex).replace(/[\x00-\x1F\x7F\s]/g, '').toLowerCase()
}

/**
 * True when `value` has no unpaired UTF-16 surrogates (iOS Foundation-safe).
 * Manual scan only — do not call `String.prototype.isWellFormed` (TS2550 under
 * hub ES2022 libs even behind a runtime feature check).
 */
export function isWellFormedDisplayText(value: string): boolean {
    for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i)
        if (code >= 0xD800 && code <= 0xDBFF) {
            const next = value.charCodeAt(i + 1)
            if (!(next >= 0xDC00 && next <= 0xDFFF)) return false
            i++
            continue
        }
        if (code >= 0xDC00 && code <= 0xDFFF) return false
    }
    return true
}

export function isDisplayableHttpHref(href: string): boolean {
    if (typeof href !== 'string') return false
    if (href.length === 0 || href.length > MAX_DISPLAY_LINK_HREF_LENGTH) return false
    const trimmed = stripDisplayLinkHrefPadding(href)
    // Reject C0 + C1 controls in the stored href. WHATWG strips tabs from ports
    // (so publish would succeed) while java.net.URL rejects them (Android drops
    // the card). C1 NEL (U+0085) survives JS `trim` but Foundation
    // whitespacesAndNewlines removes it on iOS — reject so copy/tap stay aligned.
    if (/[\x00-\x1F\x7F-\x9F]/.test(trimmed)) return false
    // Raw `\` is a path separator on web but percent-encoded on iOS — reject so
    // both clients tap the same destination.
    if (trimmed.includes('\\')) return false
    // Preserve exact href bytes — unpaired surrogates must not reach hub/iOS JSON.
    if (!isWellFormedDisplayText(trimmed)) return false
    // Require a non-empty authority in the *original* href (`https://host/...`).
    // Capture through `/` `?` `#` — do not stop at spaces, or
    // `https://user name@realm@example.com/…` would miss the multi-@ reject
    // while Android's java.net.URL still cannot extract a host.
    // `https:///example.com` and same-scheme relatives like `https:example.com`
    // fail the non-empty authority requirement here.
    const authorityPrefix = trimmed.match(/^https?:\/\/[^/?#]+/i)
    if (!authorityPrefix) return false
    // Multiple raw `@` in the authority: WHATWG picks the last as host while
    // java.net.URL leaves host empty — Android then drops the card. Single
    // userinfo `@` (`user:pass@host`) remains valid.
    const authority = authorityPrefix[0].replace(/^https?:\/\//i, '')
    if (!authority.trim()) return false
    if (authority.split('@').length > 2) return false
    // Unencoded `[` / `]` / `{` / `}` / `|` / `"` / `<` / `>` / `^` / `` ` `` in
    // path/query/hash stay literal on web but Foundation percent-encodes them.
    // IPv6 hosts require brackets in the authority; keep those and let URL
    // parsing validate the literal.
    if (/[[\]{}"<>|^`]/.test(trimmed.slice(authorityPrefix[0].length))) return false
    // Incomplete percent-escapes: WHATWG keeps a stray `%` while Foundation
    // rewrites it to `%25`, so the same published card would open different paths.
    if (/%(?![0-9A-Fa-f]{2})/.test(trimmed)) return false
    const scheme = displayLinkScheme(trimmed)
    if (scheme === null) return false
    if (DENY_SCHEMES.has(scheme)) return false
    if (scheme !== 'http' && scheme !== 'https') return false
    try {
        const parsed = new URL(trimmed)
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
        return parsed.hostname.trim().length > 0
    } catch {
        return false
    }
}

/**
 * Truncate to at most `maxUtf16Units` UTF-16 code units without splitting a
 * surrogate pair (iOS Foundation rejects unpaired surrogates in JSON history).
 */
export function truncateDisplayLinkTitle(value: string, maxUtf16Units = MAX_DISPLAY_LINK_TITLE_LENGTH): string {
    if (value.length <= maxUtf16Units) return value
    let units = 0
    let end = 0
    for (const ch of value) {
        const chUnits = ch.length
        if (units + chUnits > maxUtf16Units) break
        units += chUnits
        end += chUnits
    }
    return value.slice(0, end)
}

function normalizeTitle(title: unknown): string | undefined {
    if (typeof title !== 'string') return undefined
    const trimmed = title.trim()
    if (!trimmed) return undefined
    // Reject lone surrogates before truncation — JS JSON keeps them, Foundation cannot.
    if (!isWellFormedDisplayText(trimmed)) return undefined
    const truncated = truncateDisplayLinkTitle(trimmed)
    return truncated || undefined
}

export function parseDisplayLink(input: unknown): DisplayLink | null {
    if (typeof input === 'string') {
        const href = stripDisplayLinkHrefPadding(input)
        if (!isDisplayableHttpHref(href)) return null
        return { href }
    }
    if (!input || typeof input !== 'object') return null
    const record = input as Record<string, unknown>
    const rawHref = record.href ?? record.url
    if (typeof rawHref !== 'string') return null
    const href = stripDisplayLinkHrefPadding(rawHref)
    if (!isDisplayableHttpHref(href)) return null
    const title = normalizeTitle(record.title)
    return title ? { href, title } : { href }
}

export function parseDisplayLinksToolInput(input: unknown): {
    urls: DisplayLink[]
} {
    const record = input && typeof input === 'object' ? input as Record<string, unknown> : {}
    if (!Array.isArray(record.urls)) {
        throw new Error('display_links requires urls: [{ href, title? }]')
    }
    return { urls: parseDisplayLinksInput(record.urls) }
}

/**
 * Cursor routes duplicate MCP tool names to one server when many `hapi-*`
 * entries share `display_links`. Require the caller session id so a mis-routed
 * call cannot silently paint another chat.
 */
export function assertBoundDisplayLinksSession(boundSessionId: string, callerSessionId: unknown): void {
    const bound = boundSessionId.trim()
    if (!bound) {
        throw new Error('display_links refused: this MCP server has no bound session id')
    }
    if (typeof callerSessionId !== 'string' || callerSessionId.trim() === '') {
        throw new Error(
            'display_links requires sessionId matching this HAPI session (Cursor may route duplicate MCP tool names to the wrong server)',
        )
    }
    if (callerSessionId.trim() !== bound) {
        throw new Error(
            'display_links refused: sessionId does not match this MCP server (wrong-session routing)',
        )
    }
}

export const DISPLAY_LINKS_REDACTED_VALUE = '[omitted]' as const

/**
 * Per-session MCP tool name so concurrent Cursor `hapi-*` overlays do not
 * collide on bare `display_links` (forum 148059). Redaction matchers already
 * accept names ending in `_display_links`.
 */
export function buildDisplayLinksToolName(sessionId: string): string {
    const id = sessionId.trim().replaceAll('-', '_')
    if (!id) {
        throw new Error('display_links tool name requires a non-empty session id')
    }
    return `hapi_${id}_display_links`
}

export function isDisplayLinksToolName(name: unknown): boolean {
    if (typeof name !== 'string') return false
    const normalized = name.trim().toLowerCase().replace(/[\s-]+/g, '_')
    return normalized === 'display_links'
        || normalized.endsWith('_display_links')
        || normalized.endsWith('/display_links')
}

/**
 * True only for HAPI's per-session Cursor tool (`hapi_<uuid>_display_links`).
 * Session id is UUID-shaped (hyphens → underscores). Rejects lookalikes such as
 * `hapi_docs_display_links` so ACP redaction / auto-approval stay publisher-scoped.
 */
export function isHapiDisplayLinksToolName(name: unknown): boolean {
    if (typeof name !== 'string') return false
    const normalized = name.trim().toLowerCase().replace(/[\s-]+/g, '_')
    return /^hapi_[0-9a-f]{8}_[0-9a-f]{4}_[0-9a-f]{4}_[0-9a-f]{4}_[0-9a-f]{12}_display_links$/.test(
        normalized,
    )
}

/**
 * Redact tool-call args only for HAPI's per-session Cursor publisher
 * (`hapi_<sessionId>_display_links`). Bare `display_links` / "Display Links"
 * titles and third-party `*_display_links` tools keep their arguments.
 */
export function shouldRedactDisplayLinksToolInput(name: unknown): boolean {
    return isHapiDisplayLinksToolName(name)
}

/** Whitelist display_links tool-call input fields before hub/export persistence. */
export function redactDisplayLinksToolInput(input: unknown): unknown {
    if (input == null) return input
    if (typeof input !== 'object' || Array.isArray(input)) {
        return DISPLAY_LINKS_REDACTED_VALUE
    }
    const record = input as Record<string, unknown>
    const safe: Record<string, unknown> = {}
    if (Object.prototype.hasOwnProperty.call(record, 'urls')) {
        safe.urls = safeParseDisplayLinksInput(record.urls)
    }
    if (typeof record.sessionId === 'string') {
        safe.sessionId = record.sessionId
    }
    return safe
}

export function parseDisplayLinksInput(input: unknown): DisplayLink[] {
    if (!Array.isArray(input)) {
        throw new Error('display_links requires urls: [{ href, title? }]')
    }
    if (input.length === 0) {
        throw new Error('display_links requires at least one URL')
    }
    if (input.length > MAX_DISPLAY_LINKS) {
        throw new Error(`display_links accepts at most ${MAX_DISPLAY_LINKS} URLs`)
    }
    const urls: DisplayLink[] = []
    for (const item of input) {
        const parsed = parseDisplayLink(item)
        if (!parsed) {
            throw new Error('display_links rejected a URL (http/https only; javascript/data/vbscript/file denied)')
        }
        urls.push(parsed)
    }
    return urls
}

export function safeParseDisplayLinksInput(input: unknown): DisplayLink[] {
    if (!Array.isArray(input)) return []
    const urls: DisplayLink[] = []
    for (const item of input.slice(0, MAX_DISPLAY_LINKS)) {
        const parsed = parseDisplayLink(item)
        if (parsed) urls.push(parsed)
    }
    return urls
}

export function buildDisplayLinksPayload(args: {
    urls: DisplayLink[]
    id: string
}): DisplayLinksPayload {
    return {
        type: DISPLAY_LINKS_PAYLOAD_TYPE,
        urls: args.urls,
        id: args.id,
    }
}
