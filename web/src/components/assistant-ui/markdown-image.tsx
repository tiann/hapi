import { useEffect, useLayoutEffect, useRef, useState, type ComponentPropsWithoutRef, type MouseEvent, type Ref } from 'react'
import type { FileReadFailureReason } from '@hapi/protocol/apiTypes'
import { useOptionalHappyChatContext } from '@/components/AssistantChat/context'
import { ImagePreview } from '@/components/ImagePreview'
import { formatFileSize } from '@/lib/file-metadata'
import { useTranslation } from '@/lib/use-translation'
import { cn } from '@/lib/utils'
import {
    getMarkdownImageMimeType,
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

// A retry has to revalidate the remote response: remounting the same URL can keep serving a
// cached body that failed to decode. Parameterized URLs (for example signed links) keep their
// exact identity because an extra query would invalidate the signature.
function remoteRetrySource(href: string, attempt: number): string {
    if (attempt <= 0) return href
    const hashIndex = href.indexOf('#')
    const base = hashIndex < 0 ? href : href.slice(0, hashIndex)
    const fragment = hashIndex < 0 ? '' : href.slice(hashIndex)
    if (base.includes('?')) return href
    return `${base}?hapi-retry=${attempt}${fragment}`
}

// Markdown also renders inside interactive controls (question options are buttons, linked
// images are anchors). A nested Retry button there would be invalid markup and its click would
// activate the surrounding control, so those contexts keep the non-interactive row.
const INTERACTIVE_ANCESTOR_SELECTOR = 'button, a, label, [role="button"], [role="link"], [role="radio"], [role="checkbox"], [role="switch"]'

function hasInteractiveAncestor(element: HTMLElement | null): boolean {
    return Boolean(element?.closest(INTERACTIVE_ANCESTOR_SELECTOR))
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
    const normalized = value.replaceAll('\\', '/')
    const withoutMeta = normalized.split(/[?#]/, 1)[0] ?? normalized
    let decoded = withoutMeta
    try {
        decoded = decodeURIComponent(withoutMeta)
    } catch {
        decoded = withoutMeta
    }
    // Decode before taking the basename so a percent-encoded separator cannot smuggle a
    // whole directory chain into the label.
    return decoded.slice(decoded.lastIndexOf('/') + 1).trim()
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

function markdownImageFileName(source: ChatMarkdownImageTarget, alt?: string): string {
    const fallback = alt?.trim() || 'Image'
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
    const message = props.reason === 'too-large'
        ? t(size ? 'markdownImage.failure.tooLargeWithSize' : 'markdownImage.failure.tooLargeLimit', { size: size ?? '', limit })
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
    const fileName = markdownImageFileName(source, alt)
    const label = alt?.trim() || fileName
    const intrinsicFailure: MarkdownImageFailureReason | undefined = source.kind === 'inert'
        ? source.reason === 'unsupported-image' ? 'unsupported-format' : 'invalid-source'
        : source.kind === 'local' && (!api || !sessionId)
            ? 'session-unavailable'
            : source.kind === 'local' && !mimeType
                ? 'unsupported-format'
                : undefined
    const [attemptState, setAttemptState] = useState({ key: sourceKey, value: 0 })
    const retryInFlightRef = useRef(false)
    const failureCardRef = useRef<HTMLSpanElement | null>(null)
    const retryButtonRef = useRef<HTMLButtonElement | null>(null)
    const [pendingFocus, setPendingFocus] = useState(false)
    const [preservedHeight, setPreservedHeight] = useState<number | undefined>(undefined)
    const [inlineLayout, setInlineLayout] = useState(false)
    const [interactiveContext, setInteractiveContext] = useState(false)
    const attempt = attemptState.key === sourceKey ? attemptState.value : 0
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
            setState({
                key: sourceKey,
                attempt,
                dataUrl: null,
                failure: undefined,
                loaded: false,
                retrying: attempt > 0,
            })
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
        void api.readSessionFile(sessionId, localPath, MAX_MARKDOWN_IMAGE_BYTES).then((result) => {
            if (!active) return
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
            if (!result.success || !result.content) {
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
            setState({
                key: sourceKey,
                attempt,
                dataUrl: `data:${mimeType};base64,${result.content}`,
                fileSize: result.size,
                failure: undefined,
                loaded: false,
                retrying: attempt > 0,
            })
        }).catch(() => {
            if (!active) return
            setState({
                key: sourceKey,
                attempt,
                dataUrl: null,
                failure: 'session-unavailable',
                loaded: false,
                retrying: false,
            })
        })

        return () => {
            active = false
        }
    }, [api, attempt, localPath, mimeType, sessionId, source.kind, sourceKey])

    const resolvedSrc = localPath ? state.dataUrl : source.kind === 'remote' ? remoteRetrySource(source.href, attempt) : null

    // A failure inside a Markdown paragraph should stay inline with the prose instead of
    // forcing the sentence apart, so pick the compact single-row layout when the surrounding
    // block contains other content. Measured before paint to avoid a visible reflow.
    useLayoutEffect(() => {
        const element = failureCardRef.current
        const parent = element?.parentElement
        if (!element || !parent) return
        const hasInlineSiblings = Array.from(parent.childNodes).some((node) => {
            if (node === element) return false
            return node.nodeType === Node.TEXT_NODE ? Boolean(node.textContent?.trim()) : true
        })
        setInlineLayout(hasInlineSiblings)
        setInteractiveContext(hasInteractiveAncestor(element))
    }, [state.failure, state.dataUrl, intrinsicFailure, sourceKey])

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
        if (state.failure) {
            retryButtonRef.current?.focus()
            setPendingFocus(false)
            return
        }
        if (state.loaded) {
            setPendingFocus(false)
        }
    }, [pendingFocus, state.failure, state.loaded])

    const retryImage = (event: MouseEvent<HTMLButtonElement>) => {
        if (!state.failure || !isRetryableFailure(state.failure) || retryInFlightRef.current) return
        retryInFlightRef.current = true
        setPendingFocus(document.activeElement === event.currentTarget)
        const cardHeight = failureCardRef.current?.offsetHeight ?? 0
        setPreservedHeight(cardHeight > 0 ? cardHeight : undefined)
        const nextAttempt = attempt + 1
        setState({
            key: sourceKey,
            attempt: nextAttempt,
            dataUrl: null,
            failure: undefined,
            loaded: false,
            retrying: true,
        })
        setAttemptState({ key: sourceKey, value: nextAttempt })
    }

    if (intrinsicFailure) {
        return (
            <MarkdownImageFailure
                label={label}
                fileName={fileName}
                reason={intrinsicFailure}
                onRetry={!interactiveContext && isRetryableFailure(intrinsicFailure) ? retryImage : undefined}
                cardRef={failureCardRef}
                retryButtonRef={retryButtonRef}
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
                onRetry={!interactiveContext && isRetryableFailure(state.failure) ? retryImage : undefined}
                cardRef={failureCardRef}
                retryButtonRef={retryButtonRef}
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
                minHeight={preservedHeight}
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
                onRetry={interactiveContext ? undefined : retryImage}
                cardRef={failureCardRef}
                retryButtonRef={retryButtonRef}
                compact={inlineLayout}
            />
        )
    }

    return (
        <ImagePreview
            key={`${sourceKey}:${attempt}`}
            src={resolvedSrc}
            fileName={fileName}
            label={label}
            fileSize={state.fileSize}
            galleryId="chat-markdown-images"
            disabled={!state.loaded}
            loading="lazy"
            referrerPolicy="no-referrer"
            autoFocusTrigger={pendingFocus && state.loaded}
            buttonStyle={state.retrying && preservedHeight ? { minHeight: preservedHeight } : undefined}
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
                <span role="status" aria-live="polite" className="pointer-events-none absolute inset-0 flex items-center justify-center px-4 text-sm text-[var(--app-hint)]">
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
    )
}