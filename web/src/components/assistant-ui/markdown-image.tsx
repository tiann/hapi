import { useEffect, useLayoutEffect, useRef, useState, type ComponentPropsWithoutRef, type MouseEvent, type Ref } from 'react'
import type { FileReadFailureReason } from '@hapi/protocol/apiTypes'
import { ApiError } from '@/api/client'
import { useOptionalHappyChatContext } from '@/components/AssistantChat/context'
import { ImagePreview } from '@/components/ImagePreview'
import { formatFileSize } from '@/lib/file-metadata'
import { useTranslation } from '@/lib/use-translation'
import { cn } from '@/lib/utils'
import {
    getMarkdownImageMimeType,
    isIpLiteralHostname,
    isLoopbackHostname,
    MAX_MARKDOWN_IMAGE_BYTES,
    resolveMarkdownFileImage,
    type MarkdownAssetTarget,
} from '@/lib/markdown-file-assets'

type ChatMarkdownImageTarget = Extract<MarkdownAssetTarget, { kind: 'local' | 'remote' | 'inert' }>

type MarkdownImageFailureReason =
    | FileReadFailureReason
    | 'unsupported-format'
    | 'decode-failed'
    | 'remote-load-failed'
    | 'invalid-source'

type MarkdownImageState = {
    key: string
    attempt: number
    dataUrl: string | null
    fileSize?: number
    failure?: MarkdownImageFailureReason
    loaded: boolean
    retrying: boolean
}

const FILE_READ_FAILURE_REASONS = new Set<FileReadFailureReason>([
    'not-found',
    'too-large',
    'not-regular-file',
    'file-changed',
    'access-denied',
    'outside-workspace',
    'session-unavailable',
    'read-failed',
])

function normalizeFileReadFailureReason(reason: FileReadFailureReason | undefined): FileReadFailureReason {
    return reason && FILE_READ_FAILURE_REASONS.has(reason) ? reason : 'read-failed'
}

function resolveChatMarkdownImage(src: string, workspacePath: string | null | undefined): ChatMarkdownImageTarget {
    const target = resolveMarkdownFileImage('.hapi-chat-message.md', src, { workspacePath })
    if (target.kind === 'local' || target.kind === 'remote') return target
    return { kind: 'inert', href: src, reason: target.kind === 'inert' ? target.reason ?? 'blocked' : 'blocked' }
}

// A `Vary: Accept` response is cached per request header value, so a reload has to repeat the value
// the browser's own <img> request used. That value is engine- and version-specific and not readable
// from JS (documented lists drift: Chromium still sends `image/svg+xml` although MDN omits it), so
// every plausible value of the running engine is refreshed instead of guessing one.
const CHROMIUM_IMAGE_ACCEPT = 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8'
const CHROMIUM_IMAGE_ACCEPT_WITHOUT_SVG = 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8'
const WEBKIT_IMAGE_ACCEPT = 'image/webp,image/png,image/svg+xml,image/*;q=0.8,video/*;q=0.8,*/*;q=0.5'
const GECKO_IMAGE_ACCEPT = 'image/avif,image/jxl,image/webp,image/png,image/svg+xml,image/*;q=0.8,*/*;q=0.5'
const GECKO_IMAGE_ACCEPT_PRE_JXL = 'image/avif,image/webp,image/png,image/svg+xml,image/*;q=0.8,*/*;q=0.5'

function imageAcceptCandidates(): string[] {
    if (typeof navigator === 'undefined') {
        return [CHROMIUM_IMAGE_ACCEPT, CHROMIUM_IMAGE_ACCEPT_WITHOUT_SVG]
    }
    const userAgent = navigator.userAgent
    if (/\bFirefox\//.test(userAgent)) {
        return [GECKO_IMAGE_ACCEPT, GECKO_IMAGE_ACCEPT_PRE_JXL]
    }
    // Safari's user agent carries Safari/ without any Chromium product token; an installed iOS PWA
    // can drop the Safari/ token entirely, so Apple mobile platforms are matched by device too.
    const isAppleMobile = /iPhone|iPad|iPod/.test(userAgent)
        && !/Chrome\/|Chromium\/|Edg\/|OPR\/|CriOS|FxiOS/.test(userAgent)
    if (isAppleMobile || (!/Chrome\/|Chromium\/|Edg\/|OPR\//.test(userAgent) && /Safari\//.test(userAgent))) {
        return [WEBKIT_IMAGE_ACCEPT]
    }
    return [CHROMIUM_IMAGE_ACCEPT, CHROMIUM_IMAGE_ACCEPT_WITHOUT_SVG]
}

function imageDataUrl(bytes: Uint8Array, contentType: string): string | undefined {
    if (bytes.byteLength === 0 || typeof btoa !== 'function') return undefined
    let encoded = ''
    // String.fromCharCode has an argument limit, so encode in bounded chunks.
    for (let index = 0; index < bytes.length; index += 0x8000) {
        encoded += String.fromCharCode(...bytes.subarray(index, index + 0x8000))
    }
    return `data:${contentType.split(';')[0]};base64,${btoa(encoded)}`
}

// A retry has to replace the cached response, not merely remount the same URL: a still-fresh
// body that failed to decode would otherwise be served again. Query-free URLs get a unique
// cache-buster per retry; parameterized (signed) sources keep their exact identity, so the
// cache entry itself is refreshed. Readable bytes are rendered directly, which sidesteps cache
// variants entirely; an opaque origin falls back to reloading the variant the <img> will read.
const MAX_READABLE_RETRY_BYTES = 8 * 1024 * 1024
// A refresh that stalls (headers or body) must not keep Retry unavailable forever.
const RETRY_REFRESH_TIMEOUT_MS = 15_000
// The native request a retry mounts can stall without emitting load or error either, so one
// budget covers the whole attempt: the refresh first, then the thumbnail it falls back to.
const RETRY_NATIVE_TIMEOUT_MS = 10_000
const RETRY_TOTAL_TIMEOUT_MS = RETRY_REFRESH_TIMEOUT_MS + RETRY_NATIVE_TIMEOUT_MS
// The Hub allows its file RPC 30s and the response still has to be transferred and parsed, so a
// shorter local deadline would discard a read that is about to succeed.
const RETRY_LOCAL_READ_TIMEOUT_MS = 40_000
// Only advertise formats every supported engine decodes, so negotiated bytes can always render.
const READABLE_RETRY_ACCEPT = 'image/png,image/webp,image/svg+xml,*/*;q=0.5'

async function fetchReadableRetry(href: string, signal: AbortSignal): Promise<Response | undefined> {
    try {
        // Credentials follow the browser policy, exactly like the thumbnail request. An origin that
        // only allows `Access-Control-Allow-Origin: *` rejects this, and retry then stays on the
        // credentialed opaque path instead of rendering an anonymous variant.
        return await fetch(href, {
            cache: 'reload',
            mode: 'cors',
            credentials: 'include',
            referrerPolicy: 'no-referrer',
            headers: { Accept: READABLE_RETRY_ACCEPT },
            signal,
        })
    } catch {
        return undefined
    }
}

// Read the body with a running byte count: `content-length` may be absent (chunked) or measure the
// compressed size, so the declared value cannot bound what actually lands in memory.
async function readBoundedBytes(response: Response, signal: AbortSignal): Promise<Uint8Array | undefined> {
    const reader = response.body?.getReader()
    if (!reader) return undefined
    const chunks: Uint8Array[] = []
    let total = 0
    // A stream that stops mid-body may never settle `read()`, so race it against the deadline.
    const abortPromise = new Promise<undefined>((resolve) => {
        if (signal.aborted) resolve(undefined)
        else signal.addEventListener('abort', () => resolve(undefined), { once: true })
    })
    try {
        for (;;) {
            const result = await Promise.race([reader.read(), abortPromise])
            if (!result || signal.aborted) {
                await reader.cancel().catch(() => undefined)
                return undefined
            }
            const { done, value } = result
            if (done) break
            if (!value) continue
            total += value.byteLength
            if (total > MAX_READABLE_RETRY_BYTES) {
                await reader.cancel().catch(() => undefined)
                return undefined
            }
            chunks.push(value)
        }
    } catch {
        // A connection that drops mid-body must not leave the retry stuck.
        await reader.cancel().catch(() => undefined)
        return undefined
    }
    const bytes = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
        bytes.set(chunk, offset)
        offset += chunk.byteLength
    }
    return bytes
}

// A fetch resolves when the headers arrive, but the cache entry the thumbnail reads is only
// replaced once the whole body has been transferred. Draining (and discarding) the body keeps the
// remount from reading the undecodable response it is supposed to replace. An opaque cross-origin
// response exposes no body at all, so that probe stays best effort and the remount falls back to
// its own cache-busting request.
async function drainNativeResponseBody(body: ReadableStream<Uint8Array> | null, signal: AbortSignal): Promise<void> {
    if (!body) return
    const reader = body.getReader()
    // A transfer that stops mid-body may never settle `read()`, so race it against the deadline.
    const aborted = new Promise<undefined>((resolve) => {
        if (signal.aborted) resolve(undefined)
        else signal.addEventListener('abort', () => resolve(undefined), { once: true })
    })
    try {
        for (;;) {
            const result = await Promise.race([reader.read(), aborted])
            // Bytes are discarded: this only has to let the transfer finish.
            if (!result || result.done) break
        }
    } catch {
        // A connection that breaks mid-body must not leave the retry waiting for it.
    }
    await reader.cancel().catch(() => undefined)
}

async function refreshNativeVariants(href: string, signal: AbortSignal, external?: AbortSignal): Promise<void> {
    // One of these is the cache entry the thumbnail reads, and cookies follow the browser policy
    // exactly as they do for the thumbnail request.
    const candidates = imageAcceptCandidates()
    // A candidate that stalls on its headers must not starve the rest of the list: each one gets a
    // share of the refresh budget, and the entry the browser actually reads may be any of them.
    const perCandidate = Math.max(1, Math.floor(RETRY_NATIVE_TIMEOUT_MS / candidates.length))
    for (const accept of candidates) {
        if (signal.aborted) return
        // The budget covers the whole candidate, body included: an opaque cross-origin response
        // exposes no body to cancel, so the request itself stays bound to the phase signal, the
        // source signal and its own deadline for its whole lifetime.
        const controller = new AbortController()
        let body: ReadableStream<Uint8Array> | null = null
        // An opaque response exposes no body, so its transfer keeps running behind the request:
        // the abort wiring has to stay armed for a supersede or the per-candidate deadline.
        let transferSettled = false
        const abortRequest = () => {
            controller.abort()
            void body?.cancel().catch(() => undefined)
        }
        const deadline = setTimeout(abortRequest, perCandidate)
        signal.addEventListener('abort', abortRequest, { once: true })
        external?.addEventListener('abort', abortRequest, { once: true })
        try {
            const response = await fetch(href, {
                cache: 'reload',
                mode: 'no-cors',
                credentials: 'include',
                referrerPolicy: 'no-referrer',
                headers: { Accept: accept },
                signal: controller.signal,
            })
            body = response.body
            // A body that is still streaming must stop when the retry or source already ended;
            // otherwise wait for the replacement to land before the thumbnail reads it back.
            if (controller.signal.aborted) {
                abortRequest()
                transferSettled = true
            } else if (body) {
                await drainNativeResponseBody(body, controller.signal)
                transferSettled = true
            }
        } catch {
            // A failed or aborted reload just falls back to remounting the original URL.
            transferSettled = true
        } finally {
            if (transferSettled) {
                clearTimeout(deadline)
                signal.removeEventListener('abort', abortRequest)
                external?.removeEventListener('abort', abortRequest)
            }
        }
    }
}

// Each phase of a refresh gets its own budget: a readable response that stalls after its headers
// must not consume the native refresh, whose cache entry is what the remounted thumbnail reads.
async function withBudget<T>(budgetMs: number, external: AbortSignal | undefined, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController()
    const deadline = setTimeout(() => controller.abort(), budgetMs)
    // A retry that expired or was replaced stops waiting for this phase.
    const forwardAbort = () => controller.abort()
    if (external) {
        if (external.aborted) controller.abort()
        else external.addEventListener('abort', forwardAbort, { once: true })
    }
    try {
        return await run(controller.signal)
    } finally {
        clearTimeout(deadline)
        external?.removeEventListener('abort', forwardAbort)
    }
}

async function revalidateRemoteSource(href: string, readable = true, external?: AbortSignal): Promise<string | undefined> {
    if (typeof fetch !== 'function') return undefined
    if (readable) {
        const dataUrl = await withBudget(RETRY_REFRESH_TIMEOUT_MS, external, async (signal) => {
            const response = await fetchReadableRetry(href, signal)
            if (!response) return undefined
            const contentType = response.headers.get('content-type') ?? ''
            const declaredLength = Number(response.headers.get('content-length') ?? '0')
            // A retry must not stall the chat: larger bodies stay on the native thumbnail path.
            if (!response.ok || !contentType.startsWith('image/') || declaredLength > MAX_READABLE_RETRY_BYTES) {
                // Release the response instead of leaving an unwanted body downloading behind the
                // native refresh, which keeps running after this phase's budget is cleared.
                await response.body?.cancel().catch(() => undefined)
                return undefined
            }
            const bytes = await readBoundedBytes(response, signal)
            const value = bytes ? imageDataUrl(bytes, contentType) : undefined
            if (!value) return undefined
            // Keep a fragment that selected a view at the original URL (SVG `#detail`).
            const hashIndex = href.indexOf('#')
            return hashIndex < 0 ? value : `${value}${href.slice(hashIndex)}`
        })
        if (dataUrl) return dataUrl
    }
    await withBudget(RETRY_NATIVE_TIMEOUT_MS, external, (signal) => refreshNativeVariants(href, signal, external))
    return undefined
}

function hasQueryString(href: string): boolean {
    const hashIndex = href.indexOf('#')
    return (hashIndex < 0 ? href : href.slice(0, hashIndex)).includes('?')
}

// Query-free URLs get a unique per-retry source so neither a remount nor a later attempt can
// reuse a cached body. Parameterized (signed) URLs must keep their exact identity.
function remoteRetrySource(href: string, retryToken?: string): string {
    if (!retryToken) return href
    const hashIndex = href.indexOf('#')
    const base = hashIndex < 0 ? href : href.slice(0, hashIndex)
    const fragment = hashIndex < 0 ? '' : href.slice(hashIndex)
    if (base.includes('?')) return href
    return `${base}?hapi-retry=${encodeURIComponent(retryToken)}${fragment}`
}

// An HTTPS page upgrades an http image to https before loading it, so the cache entry the
// thumbnail reads lives under the upgraded URL; fetching the plain http URL would be blocked as
// mixed content and the stale response would survive the retry.
function retryRefreshHref(href: string): string {
    if (typeof window === 'undefined' || window.location.protocol !== 'https:') return href
    try {
        const url = new URL(href, window.location.origin)
        if (url.protocol !== 'http:') return href
        // Loopback hosts are potentially trustworthy, so the browser keeps loading them over plain
        // HTTP and upgrading the refresh would target a URL the server does not serve. Only real
        // loopback addresses qualify: a DNS host such as 127.images.example is upgraded normally.
        const host = url.hostname.toLowerCase()
        if (isLoopbackHostname(host)) return href
        // A non-loopback IP literal is blocked as mixed content instead of being upgraded, so there
        // is no upgraded response to refresh. The resolver already refuses to offer a retry for it;
        // never fabricate an HTTPS target here either.
        if (isIpLiteralHostname(host)) return href
        url.protocol = 'https:'
        return url.href
    } catch {
        return href
    }
}

// Markdown also renders inside interactive controls (question options are buttons, linked
// images are anchors). A nested Retry button there would be invalid markup and its click would
// activate the surrounding control, so those contexts keep the non-interactive row.
const INTERACTIVE_ANCESTOR_SELECTOR = 'button, a, label, [role="button"], [role="link"], [role="radio"], [role="checkbox"], [role="switch"]'

function hasInteractiveAncestor(element: HTMLElement | null): boolean {
    return Boolean(element?.closest(INTERACTIVE_ANCESTOR_SELECTOR))
}

// Whether the image sits in running prose: climb through inline-level wrappers (emphasis,
// links, spans) until the enclosing block and look for content next to the image there. Tag
// names are used instead of computed display so the decision does not depend on the CSS engine.
const BLOCK_ANCESTOR_TAGS = new Set([
    'P', 'LI', 'DIV', 'TD', 'TH', 'BLOCKQUOTE', 'PRE', 'FIGURE', 'FIGCAPTION',
    'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'TABLE', 'BUTTON', 'LABEL',
    'SECTION', 'ARTICLE', 'MAIN', 'HEADER', 'FOOTER', 'ASIDE', 'NAV', 'BODY', 'HTML',
])

const BLOCK_ANCESTOR_SELECTOR = Array.from(BLOCK_ANCESTOR_TAGS)
    .map((tag) => tag.toLowerCase())
    .join(',')

function hasSurroundingContent(element: HTMLElement): boolean {
    let current: HTMLElement = element
    while (current.parentElement) {
        const parent: HTMLElement = current.parentElement
        const siblings: Node[] = Array.from(parent.childNodes)
        const hasSibling = siblings.some((node: Node) => {
            if (node === current) return false
            // The retry announcement region is a sibling by construction, not surrounding prose.
            if (node.nodeType === Node.ELEMENT_NODE
                && (node as Element).hasAttribute('data-hapi-markdown-image-announce')) return false
            return node.nodeType === Node.TEXT_NODE
                ? Boolean(node.textContent?.trim())
                : node.nodeType === Node.ELEMENT_NODE
        })
        if (hasSibling) return true
        if (BLOCK_ANCESTOR_TAGS.has(parent.tagName)) return false
        current = parent
    }
    return false
}

function isRetryableFailure(reason: MarkdownImageFailureReason): boolean {
    return reason !== 'invalid-source' && reason !== 'outside-workspace' && reason !== 'unsupported-format'
}

function failureMessageKey(reason: MarkdownImageFailureReason): string {
    switch (reason) {
        case 'not-found': return 'markdownImage.failure.notFound'
        case 'too-large': return 'markdownImage.failure.tooLarge'
        case 'not-regular-file': return 'markdownImage.failure.notRegularFile'
        case 'file-changed': return 'markdownImage.failure.fileChanged'
        case 'access-denied': return 'markdownImage.failure.accessDenied'
        case 'outside-workspace':
        case 'invalid-source': return 'markdownImage.failure.pathNotAllowed'
        case 'session-unavailable': return 'markdownImage.failure.sessionUnavailable'
        case 'unsupported-format': return 'markdownImage.failure.unsupportedFormat'
        case 'decode-failed': return 'markdownImage.failure.decodeFailed'
        case 'remote-load-failed': return 'markdownImage.failure.remoteLoadFailed'
        case 'read-failed': return 'markdownImage.failure.readFailed'
    }
}

function decodeBasename(value: string): string {
    const withoutMeta = value.split(/[?#]/, 1)[0] ?? value
    let decoded = withoutMeta
    try {
        decoded = decodeURIComponent(withoutMeta)
    } catch {
        decoded = withoutMeta
    }
    // Decode before taking the basename so a percent-encoded separator (either flavour) cannot
    // smuggle a whole directory chain into the label.
    const normalized = decoded.replaceAll('\\', '/')
    return normalized.slice(normalized.lastIndexOf('/') + 1).trim()
}

// Scheme-relative sources only parse with a base URL; parsing also drops any userinfo so a
// failure label can never echo credentials. Unparseable sources fall back to the alt text.
function remotePathname(href: string): string | null {
    try {
        return new URL(href, window.location.origin).pathname
    } catch {
        return null
    }
}

function markdownImageFileName(source: ChatMarkdownImageTarget, alt: string | undefined, fallbackName: string): string {
    const fallback = alt?.trim() || fallbackName
    if (source.kind === 'inert') return fallback
    if (source.kind === 'remote') {
        const pathname = remotePathname(source.href)
        return pathname ? decodeBasename(pathname) || fallback : fallback
    }
    // Local paths arrive already decoded and normalized by the asset resolver.
    return source.path.slice(source.path.lastIndexOf('/') + 1).trim() || fallback
}

function MarkdownImageLoading(props: { label: string; retrying: boolean; placeholder?: boolean; minHeight?: number; compact?: boolean }) {
    const { t } = useTranslation()
    const text = props.retrying ? t('markdownImage.retrying') : t('markdownImage.loading')
    if (props.placeholder) {
        return (
            <span
                role="status"
                aria-live="polite"
                aria-label={`${props.label}: ${text}`}
                data-hapi-markdown-image-loading="true"
                data-hapi-markdown-image-retrying={props.retrying ? 'true' : undefined}
                data-hapi-markdown-image-loading-layout={props.compact ? 'compact' : 'placeholder'}
                style={props.minHeight ? { minHeight: props.minHeight } : undefined}
                className={cn(
                    'aui-md-img-loading my-3 items-center justify-center rounded-xl border border-dashed border-[var(--app-border)] bg-[var(--app-subtle-bg)] text-sm text-[var(--app-hint)]',
                    props.compact
                        ? 'inline-flex px-3 py-2 text-xs'
                        : 'flex w-full min-h-44 px-4 py-5 text-center',
                )}
            >
                {text}
            </span>
        )
    }
    return (
        <span
            role="status"
            aria-live="polite"
            aria-label={`${props.label}: ${text}`}
            data-hapi-markdown-image-loading="true"
            data-hapi-markdown-image-retrying={props.retrying ? 'true' : undefined}
            className="aui-md-img-loading my-3 inline-block text-sm text-[var(--app-hint)]"
        >
            {text}
        </span>
    )
}
function MarkdownImageFailure(props: {
    label: string
    fileName: string
    reason: MarkdownImageFailureReason
    fileSize?: number
    onRetry?: (event: MouseEvent<HTMLButtonElement>) => void
    cardRef?: Ref<HTMLSpanElement>
    retryButtonRef?: Ref<HTMLButtonElement>
    compact?: boolean
}) {
    const { t } = useTranslation()
    const size = formatFileSize(props.fileSize)
    const limit = formatFileSize(MAX_MARKDOWN_IMAGE_BYTES) ?? '10 MB'
    // Rounding hides a one-byte overshoot (10 MiB + 1 renders as "10 MB"), so fall back to the
    // exact byte count whenever the displayed size would equal the displayed limit. The unit is the
    // locale-neutral symbol so the translated messages never mix in an English word.
    const displaySize = size && size === limit && props.fileSize !== undefined
        ? `${props.fileSize} B`
        : size
    const message = props.reason === 'too-large'
        ? t(displaySize ? 'markdownImage.failure.tooLargeWithSize' : 'markdownImage.failure.tooLargeLimit', { size: displaySize ?? '', limit })
        : t(failureMessageKey(props.reason))

    // The full card needs its own line; failures without a retry action and failures embedded
    // in running prose use the inline row so a paragraph keeps flowing.
    const compact = props.compact || !props.onRetry

    if (!compact) {
        return (
            <span
                ref={props.cardRef}
                role="group"
                aria-label={props.label}
                title={props.fileName}
                data-hapi-markdown-image-fallback="true"
                data-hapi-markdown-image-failure={props.reason}
                data-hapi-markdown-image-failure-layout="placeholder"
                className="aui-md-img-fallback my-3 flex w-full min-h-44 flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-[var(--app-border)] bg-[var(--app-subtle-bg)] px-4 py-5 text-center text-sm text-[var(--app-hint)]"
            >
                <span
                    aria-hidden="true"
                    className="grid h-10 w-10 place-items-center rounded-xl bg-[var(--app-secondary-bg)] text-base font-medium text-[var(--app-hint)]"
                >
                    !
                </span>
                <span className="font-medium text-[var(--app-fg)]">{t('markdownImage.unavailable')}</span>
                <span className="max-w-full break-words text-xs font-medium text-[var(--app-fg)]">{props.label}</span>
                <span role="status" aria-live="polite" className="max-w-md text-xs">{message}</span>
                <button
                    ref={props.retryButtonRef}
                    type="button"
                    onClick={props.onRetry}
                    aria-label={t('markdownImage.retryImage', { fileName: props.label })}
                    data-hapi-markdown-image-retry="true"
                    className="mt-1 inline-flex min-h-11 items-center justify-center rounded-lg bg-[var(--app-button)] px-4 text-xs font-medium text-[var(--app-button-text)] transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--app-bg)]"
                >
                    {t('button.retry')}
                </button>
            </span>
        )
    }

    return (
        <span
            ref={props.cardRef}
            role="group"
            aria-label={props.label}
            title={props.fileName}
            data-hapi-markdown-image-fallback="true"
            data-hapi-markdown-image-failure={props.reason}
            data-hapi-markdown-image-failure-layout="compact"
            className={cn(
                'aui-md-img-fallback my-3 items-center gap-3 rounded-xl border border-[var(--app-border)] bg-[var(--app-subtle-bg)] px-3 py-2 text-sm text-[var(--app-hint)]',
                props.compact ? 'inline-flex' : 'flex w-full',
            )}
        >
            <span
                aria-hidden="true"
                className="grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-[var(--app-secondary-bg)] text-xs font-medium text-[var(--app-hint)]"
            >
                !
            </span>
            <span className="min-w-0 flex-1">
                <span className="block truncate font-medium text-[var(--app-fg)]">{props.label}</span>
                <span role="status" aria-live="polite" className="block text-xs">{message}</span>
            </span>
            {props.onRetry ? (
                <button
                    ref={props.retryButtonRef}
                    type="button"
                    onClick={props.onRetry}
                    aria-label={t('markdownImage.retryImage', { fileName: props.label })}
                    data-hapi-markdown-image-retry="true"
                    className="shrink-0 rounded-lg bg-[var(--app-button)] px-3 py-1 text-xs font-medium text-[var(--app-button-text)] transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--app-bg)]"
                >
                    {t('button.retry')}
                </button>
            ) : null}
        </span>
    )
}
export function ChatMarkdownImage(props: ComponentPropsWithoutRef<'img'>) {
    const { src, alt, onLoad, onError, className, ...imageProps } = props
    const { t } = useTranslation()
    const chat = useOptionalHappyChatContext()
    const workspacePath = chat?.metadata?.path ?? null
    const source: ChatMarkdownImageTarget = typeof src === 'string'
        ? resolveChatMarkdownImage(src, workspacePath)
        : { kind: 'inert', href: '', reason: 'blocked' }
    const localPath = source.kind === 'local' ? source.path : null
    const mimeType = localPath ? getMarkdownImageMimeType(localPath) : null
    const sourceKey = source.kind === 'local' ? source.path : source.href
    const api = chat?.api
    const sessionId = chat?.sessionId
    const fileName = markdownImageFileName(source, alt, t('markdownImage.untitled'))
    const label = alt?.trim() || fileName
    const intrinsicFailure: MarkdownImageFailureReason | undefined = source.kind === 'inert'
        ? source.reason === 'unsupported-image' ? 'unsupported-format' : 'invalid-source'
        : source.kind === 'local' && (!api || !sessionId)
            ? 'session-unavailable'
            : source.kind === 'local' && !mimeType
                ? 'unsupported-format'
                : undefined
    const [attemptState, setAttemptState] = useState({ key: sourceKey, activation: 0, value: 0 })
    const retryInFlightRef = useRef(false)
    // When the current retry started, so one deadline can cover both its refresh and its native load.
    const retryStartedAtRef = useRef<number | null>(null)
    // Each Retry click owns an identity: its refresh and the thumbnail it mounts may only update
    // state while that identity is current, so an expired attempt cannot overwrite a newer one.
    const retryIdRef = useRef(0)
    const refreshAbortRef = useRef<AbortController | null>(null)
    // When the current retry phase (refresh or thumbnail load) started, so each phase gets its own
    // bounded window instead of sharing one budget that a late fallback could exhaust.
    const phaseStartRef = useRef<number | null>(null)
    // When the retried thumbnail itself mounted, so a slow cache refresh cannot eat its load window.
    const [thumbnailMountKey, setThumbnailMountKey] = useState<string | null>(null)
    const thumbnailMountedAtRef = useRef<number | null>(null)
    // A cache-busted retry that the origin rejects (unknown query parameter) falls back once to
    // the original URL instead of failing every attempt.
    const retryFallbackRef = useRef(false)
    const failureCardRef = useRef<HTMLSpanElement | null>(null)
    const anchorRef = useRef<HTMLSpanElement | null>(null)
    const retryButtonRef = useRef<HTMLButtonElement | null>(null)
    const [pendingFocus, setPendingFocus] = useState(false)
    // Focus restoration belongs to the activation whose Retry the user pressed.
    const pendingFocusActivationRef = useRef<number | null>(null)
    // The measured card height only makes sense for the layout it was taken in, so it is dropped
    // once streamed prose turns the pending retry into the inline row.
    const [preservedHeight, setPreservedHeight] = useState<{ height: number; inline: boolean } | undefined>(undefined)
    const [inlineLayout, setInlineLayout] = useState(false)
    const pendingHeight = preservedHeight && preservedHeight.inline === inlineLayout ? preservedHeight.height : undefined
    const [interactiveContext, setInteractiveContext] = useState<boolean | null>(null)
    const [retryToken, setRetryToken] = useState<string | undefined>(undefined)
    const [reloading, setReloading] = useState<{ key: string; activation: number } | null>(null)
    const [remoteDataUrl, setRemoteDataUrl] = useState<{ key: string; activation: number; attempt: number; value: string } | null>(null)
    // Each activation of a source gets a fresh identity, so a retry started before an A → B → A
    // round trip cannot be revived by the same URL coming back.
    const activationRef = useRef({ key: sourceKey, id: 0 })
    if (activationRef.current.key !== sourceKey) {
        activationRef.current = { key: sourceKey, id: activationRef.current.id + 1 }
    }
    const activation = activationRef.current.id
    const attempt = attemptState.key === sourceKey && attemptState.activation === activation
        ? attemptState.value
        : 0
    const [state, setState] = useState<MarkdownImageState>(() => ({
        key: sourceKey,
        attempt: 0,
        dataUrl: null,
        failure: intrinsicFailure,
        loaded: false,
        retrying: false,
    }))

    useEffect(() => {
        let active = true
        retryInFlightRef.current = false

        if (source.kind === 'remote') {
            // Only a new source or attempt initializes the remote render; a metadata update that
            // re-runs this effect must not send an already loaded thumbnail back to "Retrying…".
            setState((current) => (current.key === sourceKey && current.attempt === attempt
                ? current
                : {
                    key: sourceKey,
                    attempt,
                    dataUrl: null,
                    failure: undefined,
                    loaded: false,
                    retrying: attempt > 0,
                }))
            return () => {
                active = false
            }
        }

        if (!localPath || !api || !sessionId) {
            setState({
                key: sourceKey,
                attempt,
                dataUrl: null,
                failure: source.kind === 'inert' ? 'invalid-source' : 'session-unavailable',
                loaded: false,
                retrying: false,
            })
            return () => {
                active = false
            }
        }

        if (!mimeType) {
            setState({
                key: sourceKey,
                attempt,
                dataUrl: null,
                failure: 'unsupported-format',
                loaded: false,
                retrying: false,
            })
            return () => {
                active = false
            }
        }

        setState({
            key: sourceKey,
            attempt,
            dataUrl: null,
            failure: undefined,
            loaded: false,
            retrying: attempt > 0,
        })
        // Only an explicit retry gets a deadline: the Hub RPC timeout cannot rescue an HTTP
        // response that never reaches the browser, and the card would stay on "Retrying" forever.
        const readController = new AbortController()
        let readExpired = false
        const readDeadline = attempt > 0
            ? setTimeout(() => {
                if (!active) return
                readExpired = true
                // Abort the stalled request so a new attempt does not stack on top of it.
                readController.abort()
                setState((current) => (current.key === sourceKey && current.attempt === attempt
                    && !current.failure && !current.loaded
                    ? {
                        key: sourceKey,
                        attempt,
                        dataUrl: null,
                        failure: 'read-failed',
                        loaded: false,
                        retrying: false,
                    }
                    : current))
            }, RETRY_LOCAL_READ_TIMEOUT_MS)
            : undefined
        void api.readSessionFile(sessionId, localPath, MAX_MARKDOWN_IMAGE_BYTES, readController.signal).then((result) => {
            if (readDeadline !== undefined) clearTimeout(readDeadline)
            if (!active || readExpired) return
            const tooLarge = result.size !== undefined && result.size > MAX_MARKDOWN_IMAGE_BYTES
            if (tooLarge) {
                setState({
                    key: sourceKey,
                    attempt,
                    dataUrl: null,
                    fileSize: result.size,
                    failure: 'too-large',
                    loaded: false,
                    retrying: false,
                })
                return
            }
            if (!result.success || result.content === undefined) {
                setState({
                    key: sourceKey,
                    attempt,
                    dataUrl: null,
                    fileSize: result.size,
                    failure: normalizeFileReadFailureReason(result.reason),
                    loaded: false,
                    retrying: false,
                })
                return
            }
            if (result.content.length === 0) {
                // The read succeeded on a zero-byte file: nothing can decode, so report the
                // retryable decode failure rather than a generic read error.
                setState({
                    key: sourceKey,
                    attempt,
                    dataUrl: null,
                    fileSize: result.size ?? 0,
                    failure: 'decode-failed',
                    loaded: false,
                    retrying: false,
                })
                return
            }
            setState({
                key: sourceKey,
                attempt,
                dataUrl: `data:${mimeType};base64,${result.content}`,
                fileSize: result.size,
                failure: undefined,
                loaded: false,
                retrying: attempt > 0,
            })
        }).catch((error: unknown) => {
            if (readDeadline !== undefined) clearTimeout(readDeadline)
            if (!active || readExpired) return
            setState({
                key: sourceKey,
                attempt,
                dataUrl: null,
                // The Hub session guard answers 403 when this reader lost access; that is a
                // permission problem, not an unavailable session.
                failure: error instanceof ApiError && error.status === 403 ? 'access-denied' : 'session-unavailable',
                loaded: false,
                retrying: false,
            })
        })

        return () => {
            active = false
            readController.abort()
            if (readDeadline !== undefined) clearTimeout(readDeadline)
        }
    }, [api, attempt, localPath, mimeType, sessionId, source.kind, sourceKey, workspacePath])

    const resolvedSrc = localPath
        ? state.dataUrl
        : source.kind === 'remote'
            // Bytes fetched by a retry are rendered directly so no cache variant can interfere.
            ? remoteDataUrl && remoteDataUrl.key === sourceKey
                && remoteDataUrl.activation === activation && remoteDataUrl.attempt === attempt
                ? remoteDataUrl.value
                : remoteRetrySource(source.href, attempt > 0 ? retryToken : undefined)
            : null

    // A failure inside a Markdown paragraph should stay inline with the prose instead of forcing the
    // sentence apart. Whether the failure row may carry a Retry button is a property of the card
    // itself, so it is measured from the card whenever one is on screen.
    useLayoutEffect(() => {
        const element = failureCardRef.current
        if (!element) return
        const nextInteractiveContext = hasInteractiveAncestor(element)
        setInteractiveContext((previous) => (previous === nextInteractiveContext ? previous : nextInteractiveContext))
    }, [state.failure, state.dataUrl, intrinsicFailure, sourceKey])

    // The layout verdict belongs to the image, not to whichever element it renders at the moment: a
    // retry unmounts the failure card, and the observer has to survive that so prose streaming in
    // during the retry still collapses the placeholder. Measured before paint to avoid a reflow.
    useLayoutEffect(() => {
        const anchor = anchorRef.current
        if (!anchor) return
        const measure = () => {
            const content = anchor.nextElementSibling
            if (!(content instanceof HTMLElement)) return
            // Streamed prose mutates the block on every token, so keep the state identity stable
            // instead of re-rendering (and re-notifying the observer) for an unchanged decision.
            const nextInlineLayout = hasSurroundingContent(content)
            setInlineLayout((previous) => (previous === nextInlineLayout ? previous : nextInlineLayout))
        }
        measure()
        // A streamed reply can append prose around the image, so the decision has to follow the
        // containing block instead of only re-running when the image itself changes.
        const block = anchor.closest(BLOCK_ANCESTOR_SELECTOR)
        // Observing the document itself would turn every unrelated page update into a measurement.
        if (!block || block === document.body || block === document.documentElement
            || typeof MutationObserver !== 'function') return
        const observer = new MutationObserver(measure)
        observer.observe(block, { childList: true, characterData: true, subtree: true })
        return () => observer.disconnect()
    }, [sourceKey])

    // If focus leaves the image while a retry is pending the user moved on to another control;
    // never pull focus back when the request settles.
    useEffect(() => {
        if (!pendingFocus) return
        const handleFocusIn = (event: FocusEvent) => {
            const target = event.target
            if (target instanceof Node && failureCardRef.current?.contains(target)) return
            setPendingFocus(false)
        }
        document.addEventListener('focusin', handleFocusIn)
        return () => document.removeEventListener('focusin', handleFocusIn)
    }, [pendingFocus])

    // Retry unmounts the focused button and renders a loading placeholder. Once the request
    // settles, move focus to whatever control the retry produced so keyboard users stay in
    // the image UI instead of being dropped back to the document body.
    useEffect(() => {
        if (!pendingFocus) return
        if (pendingFocusActivationRef.current !== activation) {
            setPendingFocus(false)
            return
        }
        if (state.failure) {
            // preventScroll keeps a reader who scrolled away from being yanked back to the image.
            retryButtonRef.current?.focus({ preventScroll: true })
            setPendingFocus(false)
            return
        }
        if (state.loaded) {
            setPendingFocus(false)
        }
    }, [pendingFocus, state.failure, state.loaded, activation])

    // The remounted thumbnail gets its own load window from the moment it appears, so a slow cache
    // refresh cannot leave it with no time to load before the retry is declared failed.
    useEffect(() => {
        if (source.kind !== 'remote' || !state.retrying || state.loaded || state.failure) return
        if (state.key !== sourceKey || !resolvedSrc) return
        if (reloading && reloading.key === sourceKey && reloading.activation === activation) return
        const mountKey = `${sourceKey}:${activation}:${attempt}`
        if (thumbnailMountKey === mountKey) return
        thumbnailMountedAtRef.current = Date.now()
        phaseStartRef.current = thumbnailMountedAtRef.current
        setThumbnailMountKey(mountKey)
    }, [activation, attempt, reloading, resolvedSrc, source.kind, sourceKey, state.failure, state.loaded, state.retrying, thumbnailMountKey])

    // A refresh for a source the component no longer shows must stop fetching instead of
    // downloading the old image and refreshing its cache variants. The activation check still
    // guards completions that race with this cleanup.
    useEffect(() => () => {
        refreshAbortRef.current?.abort()
    }, [sourceKey])

    // A retry must always end in an outcome the user can act on. One budget covers the cache
    // refresh and the native request it mounts, because a stalled origin emits neither load nor
    // error and would otherwise pin the placeholder on "Retrying…" for good.
    useEffect(() => {
        if (source.kind !== 'remote' || !state.retrying || state.failure || state.loaded) return
        if (state.key !== sourceKey) return
        const startedAt = retryStartedAtRef.current
        if (startedAt === null) return
        const deadlineActivation = activation
        const deadlineRetryId = retryIdRef.current
        const inRefresh = Boolean(reloading && reloading.key === sourceKey
            && reloading.activation === activation)
        const phaseStart = phaseStartRef.current ?? startedAt
        // The thumbnail keeps a full load window of its own once it is on screen, and a fallback
        // refresh that starts late gets its own window too, without shortening the overall budget.
        const until = Math.max(
            startedAt + RETRY_TOTAL_TIMEOUT_MS,
            phaseStart + (inRefresh ? RETRY_TOTAL_TIMEOUT_MS : RETRY_NATIVE_TIMEOUT_MS),
        )
        const remaining = Math.max(0, until - Date.now())
        const timer = setTimeout(() => {
            const current = activationRef.current
            // A retry that belongs to a superseded activation must not fail the image now shown.
            if (current.key !== sourceKey || current.id !== deadlineActivation) return
            if (retryIdRef.current !== deadlineRetryId) return
            // A cache-busted attempt that never answers gets the same one-time original-URL
            // fallback a rejected one does, instead of failing a source that has recovered.
            if (source.kind === 'remote' && attempt > 0 && retryToken
                && !hasQueryString(source.href) && !retryFallbackRef.current) {
                retryFallbackRef.current = true
                setRetryToken(undefined)
                thumbnailMountedAtRef.current = null
                setThumbnailMountKey(null)
                setState({
                    key: sourceKey,
                    attempt,
                    dataUrl: null,
                    failure: undefined,
                    loaded: false,
                    retrying: true,
                })
                refreshThenStart(attempt + 1, true)
                return
            }
            // Expiring this attempt ends its identity: a refresh still in flight cannot land on a
            // later retry that the user already started with the same source.
            retryIdRef.current += 1
            refreshAbortRef.current?.abort()
            retryInFlightRef.current = false
            setReloading((existing) => (existing && existing.key === sourceKey
                && existing.activation === deadlineActivation ? null : existing))
            setState((existing) => (existing.key === sourceKey && existing.retrying
                && !existing.failure && !existing.loaded
                ? {
                    key: sourceKey,
                    attempt: existing.attempt,
                    dataUrl: null,
                    failure: 'remote-load-failed',
                    loaded: false,
                    retrying: false,
                }
                : existing))
        }, remaining)
        return () => clearTimeout(timer)
    }, [activation, attempt, reloading, retryToken, source.kind, sourceKey, state.failure, state.loaded, state.retrying, thumbnailMountKey])

    const startAttempt = (nextAttempt: number, retriedDataUrl?: string) => {
        retryInFlightRef.current = false
        setState({
            key: sourceKey,
            attempt: nextAttempt,
            dataUrl: null,
            failure: undefined,
            loaded: false,
            retrying: true,
        })
        setAttemptState({ key: sourceKey, activation, value: nextAttempt })
        // Bytes fetched by the retry live outside `state`, which the load effect resets.
        setRemoteDataUrl(retriedDataUrl
            ? { key: sourceKey, activation, attempt: nextAttempt, value: retriedDataUrl }
            : null)
    }

    const refreshThenStart = (nextAttempt: number, readable: boolean) => {
        if (source.kind !== 'remote') return
        const startActivation = activation
        const retryId = retryIdRef.current
        // A fallback refresh is a new phase: it gets its own window instead of inheriting what is
        // left of the previous one.
        phaseStartRef.current = Date.now()
        // Only one refresh per retry: a newer attempt or an expired one stops the previous work.
        refreshAbortRef.current?.abort()
        const controller = new AbortController()
        refreshAbortRef.current = controller
        setReloading({ key: sourceKey, activation: startActivation })
        void revalidateRemoteSource(retryRefreshHref(source.href), readable, controller.signal)
            .then((retriedDataUrl) => {
                // A refresh whose retry expired or was replaced must not touch the current render.
                if (retryIdRef.current !== retryId) return
                const current = activationRef.current
                const superseded = current.key !== sourceKey || current.id !== startActivation
                // Only clear the placeholder of the activation this refresh belongs to.
                setReloading((existing) => (existing && existing.key === sourceKey
                    && existing.activation === startActivation ? null : existing))
                if (superseded) return
                startAttempt(nextAttempt, retriedDataUrl)
            })
            .catch(() => {
                if (retryIdRef.current !== retryId) return
                // A rejected refresh must never leave the placeholder up: restore a retryable failure.
                setReloading((existing) => (existing && existing.key === sourceKey
                    && existing.activation === startActivation ? null : existing))
                const current = activationRef.current
                if (current.key !== sourceKey || current.id !== startActivation) return
                setState((existing) => (existing.key === sourceKey
                    ? {
                        key: sourceKey,
                        attempt: existing.attempt,
                        dataUrl: null,
                        failure: 'remote-load-failed',
                        loaded: false,
                        retrying: false,
                    }
                    : existing))
            })
    }

    const retryImage = (event: MouseEvent<HTMLButtonElement>) => {
        if (!state.failure || !isRetryableFailure(state.failure) || retryInFlightRef.current) return
        retryInFlightRef.current = true
        retryStartedAtRef.current = Date.now()
        phaseStartRef.current = retryStartedAtRef.current
        retryIdRef.current += 1
        thumbnailMountedAtRef.current = null
        setThumbnailMountKey(null)
        setPendingFocus(document.activeElement === event.currentTarget)
        pendingFocusActivationRef.current = activation
        const cardHeight = failureCardRef.current?.offsetHeight ?? 0
        setPreservedHeight(cardHeight > 0 ? { height: cardHeight, inline: inlineLayout } : undefined)
        const nextAttempt = attempt + 1
        const retryActivation = activation
        retryFallbackRef.current = false

        if (source.kind === 'remote') {
            // Unique per retry so neither a remount nor a later attempt can reuse a cached body.
            setRetryToken(`${Date.now().toString(36)}-${nextAttempt}`)
            if (hasQueryString(source.href)) {
                // The URL has to stay byte-identical, so refresh its cache entry before mounting
                // the thumbnail; otherwise the image can read the stale bytes first.
                setState({
                    key: sourceKey,
                    attempt,
                    dataUrl: null,
                    failure: undefined,
                    loaded: false,
                    retrying: true,
                })
                setReloading({ key: sourceKey, activation: retryActivation })
                refreshThenStart(nextAttempt, true)
                return
            }
        }

        startAttempt(nextAttempt)
    }

    const renderResult = () => {
        if (intrinsicFailure) {
            return (
                <MarkdownImageFailure
                    label={label}
                    fileName={fileName}
                    reason={intrinsicFailure}
                    // Intrinsic failures come from the source itself (no session context, blocked
                    // path, unsupported format), so a retry cannot change the outcome.
                    cardRef={failureCardRef}
                    compact={inlineLayout}
                />
            )
        }

        if (state.key !== sourceKey) {
            return <MarkdownImageLoading label={label} retrying={false} />
        }

        if (state.failure) {
            return (
                <MarkdownImageFailure
                    label={label}
                    fileName={fileName}
                    reason={state.failure}
                    fileSize={state.fileSize}
                    onRetry={interactiveContext === false && isRetryableFailure(state.failure) ? retryImage : undefined}
                    cardRef={failureCardRef}
                    retryButtonRef={retryButtonRef}
                    compact={inlineLayout}
                />
            )
        }

        if (reloading && reloading.key === sourceKey && reloading.activation === activation) {
            return (
                <MarkdownImageLoading
                    label={label}
                    retrying
                    placeholder
                    minHeight={pendingHeight}
                    compact={inlineLayout}
                />
            )
        }

        if (localPath && !state.dataUrl) {
            return (
                <MarkdownImageLoading
                    label={label}
                    retrying={state.retrying}
                    placeholder={state.retrying}
                    minHeight={pendingHeight}
                    compact={inlineLayout}
                />
            )
        }

        if (!resolvedSrc) {
            return (
                <MarkdownImageFailure
                    label={label}
                    fileName={fileName}
                    reason="read-failed"
                    onRetry={interactiveContext === false ? retryImage : undefined}
                    cardRef={failureCardRef}
                    retryButtonRef={retryButtonRef}
                    compact={inlineLayout}
                />
            )
        }

        return (
            <>
                <ImagePreview
                    key={`${sourceKey}:${attempt}`}
                    src={resolvedSrc}
                    fileName={fileName}
                    label={label}
                    fileSize={state.fileSize}
                    galleryId="chat-markdown-images"
                    disabled={!state.loaded}
                    // An explicit retry must reach the browser even if the reader scrolled the thumbnail
                    // out of the lazy-load range, otherwise the deadline can expire before it is requested.
                    loading={state.retrying ? 'eager' : 'lazy'}
                    referrerPolicy="no-referrer"
                    autoFocusTrigger={pendingFocus && state.loaded}
                    buttonStyle={state.retrying && pendingHeight !== undefined ? { minHeight: pendingHeight } : undefined}
                    thumbnailProps={imageProps}
                    imageStyle={imageProps.style}
                    buttonClassName={cn(
                        'my-3 max-w-full cursor-zoom-in rounded-xl text-left disabled:cursor-default',
                        state.retrying && !state.loaded
                            ? inlineLayout
                                ? 'inline-flex items-center justify-center border border-dashed border-[var(--app-border)] bg-[var(--app-subtle-bg)]'
                                : 'flex min-h-44 items-center justify-center border border-dashed border-[var(--app-border)] bg-[var(--app-subtle-bg)]'
                            : 'inline-block',
                    )}
                    imageClassName={cn(
                        'aui-md-img block max-w-full rounded-xl',
                        state.retrying && !state.loaded && 'opacity-0',
                        className,
                    )}
                    caption={state.retrying && !state.loaded ? (
                        <span
                            role="status"
                            aria-live="polite"
                            data-hapi-markdown-image-retrying="true"
                            className={cn(
                                'pointer-events-none text-sm text-[var(--app-hint)]',
                                // The inline row has no width of its own until the thumbnail reports
                                // its size, so the caption has to occupy layout there; otherwise it
                                // spills over the sentence it is sitting in.
                                inlineLayout
                                    ? 'flex items-center justify-center px-4 py-1'
                                    : 'absolute inset-0 flex items-center justify-center px-4',
                            )}
                        >
                            {t('markdownImage.retrying')}
                        </span>
                    ) : undefined}
                    onThumbnailLoad={(event) => {
                        onLoad?.(event)
                        setState((current) => current.key === sourceKey && current.attempt === attempt
                            ? { ...current, loaded: true, retrying: false }
                            : current)
                    }}
                    onThumbnailError={(event) => {
                        onError?.(event)
                        // Fetched bytes the engine cannot decode: fall back to the native thumbnail.
                        const usingFetchedBytes = source.kind === 'remote' && remoteDataUrl !== null
                            && remoteDataUrl.key === sourceKey && remoteDataUrl.activation === activation
                            && remoteDataUrl.attempt === attempt
                        if (usingFetchedBytes) {
                            retryFallbackRef.current = true
                            setRemoteDataUrl(null)
                            setState({
                                key: sourceKey,
                                attempt,
                                dataUrl: null,
                                failure: undefined,
                                loaded: false,
                                retrying: true,
                            })
                            refreshThenStart(attempt + 1, false)
                            return
                        }
                        // A cache-busted retry can be rejected by an origin that refuses unknown query
                        // parameters; fall back once to the original URL instead of failing every attempt.
                        if (source.kind === 'remote' && attempt > 0 && retryToken
                            && !hasQueryString(source.href) && !retryFallbackRef.current) {
                            retryFallbackRef.current = true
                            const fallbackAttempt = attempt + 1
                            setRetryToken(undefined)
                            setState({
                                key: sourceKey,
                                attempt,
                                dataUrl: null,
                                failure: undefined,
                                loaded: false,
                                retrying: true,
                            })
                            // Reuse the refresh flow: wait for the original URL's cache entry, then mount it.
                            refreshThenStart(fallbackAttempt, true)
                            return
                        }
                        setState((current) => current.key === sourceKey && current.attempt === attempt
                            ? {
                                ...current,
                                dataUrl: null,
                                failure: source.kind === 'remote' ? 'remote-load-failed' : 'decode-failed',
                                loaded: false,
                                retrying: false,
                            }
                            : current)
                    }}
                    />
            </>
        )
    }

    const retryingText = state.retrying && !state.loaded ? t('markdownImage.retrying') : ''
    const result = renderResult()
    // The wrapper stays in place for the lifetime of the image: flipping it on a state change would
    // remount the preview (and its <img>) right after a successful retry.
    return (
        <>
            <span
                ref={anchorRef}
                aria-live="polite"
                aria-atomic="true"
                className="sr-only"
                data-hapi-markdown-image-announce="true"
            >{retryingText}</span>
            {result}
        </>
    )
}