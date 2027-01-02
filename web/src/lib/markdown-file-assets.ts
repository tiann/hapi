import { classifyScheme } from '@/lib/markdown-uri-policy'
import { hasKnownFileExtension, isKnownSpaHref, isWithinWorkspace } from '@/lib/markdown-href-policy'

export const MAX_MARKDOWN_IMAGE_BYTES = 10 * 1024 * 1024

const IMAGE_MIME_BY_EXTENSION: Record<string, string> = {
    apng: 'image/apng',
    avif: 'image/avif',
    bmp: 'image/bmp',
    gif: 'image/gif',
    heic: 'image/heic',
    heif: 'image/heif',
    ico: 'image/x-icon',
    jpeg: 'image/jpeg',
    jpg: 'image/jpeg',
    png: 'image/png',
    svg: 'image/svg+xml',
    tif: 'image/tiff',
    tiff: 'image/tiff',
    webp: 'image/webp',
}

export type MarkdownAssetTarget =
    | { kind: 'local'; path: string }
    | { kind: 'remote'; href: string }
    | { kind: 'uri'; href: string }
    | { kind: 'anchor'; href: string }
    | { kind: 'inert'; href: string; reason?: 'unsupported-image' | 'blocked' }

export interface MarkdownAssetResolutionOptions {
    workspacePath?: string | null
}

function decodeHref(value: string): string {
    try {
        return decodeURIComponent(value)
    } catch {
        return value
    }
}

function stripHrefMeta(value: string): string {
    const hashIndex = value.indexOf('#')
    const queryIndex = value.indexOf('?')
    const cut = hashIndex < 0
        ? queryIndex
        : queryIndex < 0
            ? hashIndex
            : Math.min(hashIndex, queryIndex)
    return cut < 0 ? value : value.slice(0, cut)
}

function hasScheme(value: string): boolean {
    return /^[A-Za-z][A-Za-z0-9+.-]*:/.test(value)
}

// Browsers treat loopback addresses as potentially trustworthy, so an HTTP image there keeps
// loading over plain HTTP even on an HTTPS page.
export function isLoopbackHostname(hostname: string): boolean {
    const host = hostname.toLowerCase()
    if (host === 'localhost' || host.endsWith('.localhost')) return true
    // `URL` keeps the brackets on an IPv6 hostname.
    if (host === '[::1]') return true
    return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
}

// `URL` serializes an IPv4 literal as a dotted quad and an IPv6 literal inside brackets, so the
// serialized hostname separates a literal from a DNS name such as 127.images.example.
export function isIpLiteralHostname(hostname: string): boolean {
    if (hostname.startsWith('[') && hostname.endsWith(']')) return true
    return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname)
}

// An HTTPS page blocks a plain HTTP image at a non-loopback IP literal instead of upgrading it
// (only hostnames are auto-upgraded), so the browser never requests or caches the upgraded URL.
export function isMixedContentBlockedImage(href: string): boolean {
    if (typeof window === 'undefined' || window.location.protocol !== 'https:') return false
    try {
        const url = new URL(href, window.location.origin)
        if (url.protocol !== 'http:') return false
        const host = url.hostname.toLowerCase()
        return isIpLiteralHostname(host) && !isLoopbackHostname(host)
    } catch {
        return false
    }
}

function isWindowsAbsolutePath(value: string): boolean {
    return /^[A-Za-z]:[\\/]/.test(value) || /^[A-Za-z]:%5[cC]/.test(value)
}

function isAbsolutePath(value: string): boolean {
    return value.startsWith('/') || isWindowsAbsolutePath(value)
}

function normalizeLocalPath(currentFilePath: string, target: string): string | null {
    const current = currentFilePath.replaceAll('\\', '/')
    const rawTarget = target.replaceAll('\\', '/')
    const absolute = rawTarget.startsWith('/') || /^[A-Za-z]:\//.test(rawTarget)
    const currentAbsolute = current.startsWith('/') || /^[A-Za-z]:\//.test(current)
    const baseParts = absolute ? [] : current.split('/').slice(0, -1)
    const targetParts = rawTarget.split('/')
    const parts = absolute ? [] : [...baseParts]
    const rootBoundary = absolute
        ? (/^[A-Za-z]:\//.test(rawTarget) ? 1 : 0)
        : (currentAbsolute ? 1 : 0)

    if (absolute && /^[A-Za-z]:\//.test(rawTarget)) {
        parts.push(rawTarget.slice(0, 2))
        targetParts.shift()
    }

    for (const part of targetParts) {
        if (!part || part === '.') continue
        if (part === '..') {
            if (parts.length <= rootBoundary || (parts.length === 1 && /^[A-Za-z]:$/.test(parts[0]!))) {
                return null
            }
            parts.pop()
            continue
        }
        parts.push(part)
    }

    if (parts.length === 0) return absolute ? '/' : null
    const joined = parts.join('/')
    if (absolute && joined.length === 2 && /^[A-Za-z]:$/.test(joined)) return `${joined}/`
    return absolute && !joined.startsWith('/') && !/^[A-Za-z]:/.test(joined)
        ? `/${joined}`
        : joined
}

function classifyTarget(
    currentFilePath: string,
    href: string,
    options: MarkdownAssetResolutionOptions = {},
    mode: 'link' | 'image' = 'link'
): MarkdownAssetTarget {
    const raw = href.trim()
    if (!raw) return { kind: 'inert', href }
    if (raw.startsWith('#') || raw.startsWith('?')) return { kind: 'anchor', href: raw }
    if (raw.startsWith('//') || /^https?:\/\//i.test(raw)) return { kind: 'remote', href: raw }
    if (hasScheme(raw) && !isWindowsAbsolutePath(raw)) {
        return classifyScheme(raw) === 'deny'
            ? { kind: 'inert', href: raw }
            : { kind: 'uri', href: raw }
    }
    if (isKnownSpaHref(raw)) return { kind: 'anchor', href: raw }

    const decoded = decodeHref(stripHrefMeta(raw))
    if (!decoded || decoded.startsWith('~/')) return { kind: 'inert', href: raw }

    const absoluteTarget = isAbsolutePath(decoded)
    const absoluteCurrent = isAbsolutePath(currentFilePath)
    if (absoluteTarget && (!options.workspacePath || !isWithinWorkspace(decoded, options.workspacePath))) {
        return { kind: 'inert', href: raw }
    }
    if (absoluteCurrent && !options.workspacePath) {
        return { kind: 'inert', href: raw }
    }

    const path = normalizeLocalPath(currentFilePath, decoded)
    if (!path) return { kind: 'inert', href: raw }
    if (options.workspacePath && isAbsolutePath(path) && !isWithinWorkspace(path, options.workspacePath)) {
        return { kind: 'inert', href: raw }
    }

    // Format eligibility is a separate concern from the workspace boundary: an in-workspace
    // path that no allowlist recognizes is an unsupported image, not a blocked path.
    if (!hasKnownFileExtension(decoded) && !getMarkdownImageMimeType(decoded)) {
        return mode === 'image'
            ? { kind: 'inert', href: raw, reason: 'unsupported-image' }
            : { kind: 'inert', href: raw }
    }
    return { kind: 'local', path }
}

export function resolveMarkdownFileLink(currentFilePath: string, href: string, options?: MarkdownAssetResolutionOptions): MarkdownAssetTarget {
    return classifyTarget(currentFilePath, href, options)
}

export function resolveMarkdownFileImage(currentFilePath: string, src: string, options?: MarkdownAssetResolutionOptions): MarkdownAssetTarget {
    const target = classifyTarget(currentFilePath, src, options, 'image')
    if (target.kind === 'remote') {
        // A remote URL the browser cannot even parse (bad port, malformed host) is not a load
        // failure a retry could repair, so it is classified like any other blocked source.
        try {
            new URL(target.href, 'https://localhost/')
        } catch {
            return { kind: 'inert', href: target.href, reason: 'blocked' }
        }
        // Mixed content: the page never requests (or upgrades) this image, so offering a retry
        // would only probe an HTTPS endpoint that was never loaded.
        if (isMixedContentBlockedImage(target.href)) {
            return { kind: 'inert', href: target.href, reason: 'blocked' }
        }
    }
    if (target.kind === 'uri') {
        return { kind: 'inert', href: src, reason: 'blocked' }
    }
    if (target.kind === 'inert') {
        return {
            kind: 'inert',
            href: src,
            reason: target.reason === 'unsupported-image' ? 'unsupported-image' : 'blocked',
        }
    }
    if (target.kind === 'local' && !getMarkdownImageMimeType(target.path)) {
        return { kind: 'inert', href: src, reason: 'unsupported-image' }
    }
    return target
}

export function getMarkdownImageMimeType(path: string): string | null {
    const extension = path.split(/[./\\]/).pop()?.toLowerCase()
    return extension ? IMAGE_MIME_BY_EXTENSION[extension] ?? null : null
}
