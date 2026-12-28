import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import { flushSync } from 'react-dom'
import type { ToolCallMessagePartProps } from '@assistant-ui/react'
import type { ChatBlock } from '@/chat/types'
import type { DisplayLinksBlock, GeneratedImageBlock, ToolCallBlock } from '@/chat/types'
import type { ToolGroupBlock } from '@/chat/toolGroups'
import { isDisplayableHttpHref, isObject, safeStringify } from '@hapi/protocol'
import { isSubagentToolName } from '@/chat/subagentTool'
import { ToolGroupCard } from '@/components/ToolCard/ToolGroupCard'
import { getEventPresentation } from '@/chat/presentation'
import { CodeBlock } from '@/components/CodeBlock'
import { MarkdownRenderer } from '@/components/MarkdownRenderer'
import { MessageStatusIndicator } from '@/components/AssistantChat/messages/MessageStatusIndicator'
import { ToolCard } from '@/components/ToolCard/ToolCard'
import { useHappyChatContext } from '@/components/AssistantChat/context'
import { useChatCodeWrapScroll } from '@/components/AssistantChat/code-wrap-scroll-context'
import { CliOutputBlock } from '@/components/CliOutputBlock'
import { UserBubbleContent, getUserBubbleClassName, shouldShowMessageStatus } from '@/components/AssistantChat/messages/user-bubble'
import { ImagePreview } from '@/components/ImagePreview'
import { FileIcon } from '@/components/FileIcon'
import { useTranslation } from '@/lib/use-translation'
import { useOpenExternalLinksInNewTab } from '@/hooks/useOpenExternalLinksInNewTab'
import { restoreCodeWrapScroll } from '@/lib/code-wrap-scroll'
import { inlineMediaLabelKey, isInlineAudioMimeType, isInlineImageMimeType, isInlineVideoMimeType } from '@/lib/generatedInlineMedia'

function isToolCallBlock(value: unknown): value is ToolCallBlock {
    if (!isObject(value)) return false
    if (value.kind !== 'tool-call') return false
    if (typeof value.id !== 'string') return false
    if (value.localId !== null && typeof value.localId !== 'string') return false
    if (typeof value.createdAt !== 'number') return false
    if (!Array.isArray(value.children)) return false
    if (!isObject(value.tool)) return false
    if (typeof value.tool.name !== 'string') return false
    if (!('input' in value.tool)) return false
    if (value.tool.description !== null && typeof value.tool.description !== 'string') return false
    if (value.tool.state !== 'pending' && value.tool.state !== 'running' && value.tool.state !== 'completed' && value.tool.state !== 'error') return false
    return true
}

function isToolGroupBlock(value: unknown): value is ToolGroupBlock {
    if (!isObject(value)) return false
    if (value.kind !== 'tool-group') return false
    if (typeof value.id !== 'string') return false
    if (!Array.isArray(value.tools)) return false
    return true
}

function isGeneratedImageBlock(value: unknown): value is GeneratedImageBlock {
    if (!isObject(value)) return false
    if (value.kind !== 'generated-image') return false
    if (typeof value.id !== 'string') return false
    if (typeof value.imageId !== 'string') return false
    if (typeof value.fileName !== 'string') return false
    if (value.mimeType !== null && typeof value.mimeType !== 'string') return false
    return true
}

function isDisplayLinksBlock(value: unknown): value is DisplayLinksBlock {
    if (!isObject(value)) return false
    if (value.kind !== 'display-links') return false
    if (typeof value.id !== 'string') return false
    if (!Array.isArray(value.urls)) return false
    return true
}

/** Exported for display-links renderer tests. */
export function DisplayLinksCard(props: { block: DisplayLinksBlock }) {
    const { t } = useTranslation()
    const { openExternalLinksInNewTab } = useOpenExternalLinksInNewTab()
    return (
        <div
            data-testid="display-links-card"
            className="max-w-[92%] rounded-2xl border border-[var(--app-border)] bg-[var(--app-tool-card-bg)] p-3"
        >
            <div className="mb-2 min-w-0 truncate text-xs font-medium text-[var(--app-hint)]">
                {t('displayLinks.heading.links')}
            </div>
            <ul className="flex flex-col gap-2">
                {props.block.urls.map((url, index) => {
                    const rowKey = `${url.href}:${index}`
                    const navigable = isDisplayableHttpHref(url.href)
                    const label = url.title?.trim() || url.href
                    if (!navigable) {
                        return (
                            <li key={rowKey} className="min-w-0">
                                <span
                                    title={url.href}
                                    className="block truncate text-sm text-[var(--app-hint)]"
                                >
                                    {label}
                                </span>
                            </li>
                        )
                    }
                    // Settings > Display > Links: same preference as markdown external links.
                    const target = openExternalLinksInNewTab ? '_blank' : undefined
                    const rel = openExternalLinksInNewTab ? 'noopener noreferrer' : undefined
                    return (
                        <li key={rowKey} className="min-w-0">
                            <a
                                href={url.href}
                                target={target}
                                rel={rel}
                                data-testid="display-links-href"
                                data-href={url.href}
                                className="block rounded-xl bg-[var(--app-subtle-bg)] px-3 py-2 font-medium text-[var(--app-link)] underline decoration-[color:var(--app-link-muted)] underline-offset-3"
                            >
                                <span className="block truncate">{label}</span>
                                {url.title ? (
                                    <span className="mt-0.5 block truncate text-xs font-normal text-[var(--app-hint)] no-underline">
                                        {url.href}
                                    </span>
                                ) : null}
                            </a>
                        </li>
                    )
                })}
            </ul>
        </div>
    )
}

const MIN_INLINE_IMAGE_DIMENSION = 64

/** Scale tiny icons up for readability without exploding skinny/tall images. */
export function computeTinyImageScale(width: number, height: number): number {
    const maxDim = Math.max(width, height)
    if (width <= 0 || height <= 0 || maxDim >= MIN_INLINE_IMAGE_DIMENSION) {
        return 1
    }
    return Math.min(MIN_INLINE_IMAGE_DIMENSION / maxDim, 16)
}

/** Resolves once the browser knows the size of a picture. An <img> with the
 *  same source then takes up its full size from the start. */
function loadPicture(src: string): Promise<HTMLImageElement> {
    return new Promise((resolve, reject) => {
        const picture = new Image()
        picture.onload = () => resolve(picture)
        picture.onerror = () => reject(new Error('The browser cannot decode this picture'))
        picture.src = src
    })
}

/** What the cards of the pictures fetched so far show, by session and image id:
 *  the size of the picture, or null for the error. When an older page joins the
 *  reply that holds a picture, its card is mounted again and has to keep its
 *  height. A fork has the image ids of its parent, but not always the files. */
const fetchedPictures = new Map<string, { width: number; height: number } | null>()

/** Keeps the size of the "Load video" button until the video has its own. */
function InlineVideo(props: { src: string; resizeCard: (change: () => void) => void }) {
    const [hasSize, setHasSize] = useState(false)
    return (
        <video
            src={props.src}
            controls
            playsInline
            onLoadedMetadata={() => props.resizeCard(() => setHasSize(true))}
            className={hasSize ? 'max-h-[min(28rem,60vh)] max-w-full rounded-xl' : 'h-48 w-72 max-w-full rounded-xl'}
        />
    )
}

/** Exported for generated-media fetch and renderer tests. */
export function GeneratedImageCard(props: { block: GeneratedImageBlock }) {
    const ctx = useHappyChatContext()
    const chatScroll = useChatCodeWrapScroll()
    const { t } = useTranslation()
    const [objectUrl, setObjectUrl] = useState<string | null>(null)
    const [fileSize, setFileSize] = useState<number | undefined>(undefined)
    const pictureKey = `${ctx.sessionId}:${props.block.imageId}`
    const knownPicture = fetchedPictures.get(pictureKey)
    const [hasError, setHasError] = useState(knownPicture === null)
    const [imageStyle, setImageStyle] = useState<CSSProperties | undefined>(undefined)
    const [loadMedia, setLoadMedia] = useState(false)
    const [loadRetryCount, setLoadRetryCount] = useState(0)
    const [isFetching, setIsFetching] = useState(false)
    const objectUrlRef = useRef<string | null>(null)
    const loadedImageIdRef = useRef(props.block.imageId)
    const cardRef = useRef<HTMLDivElement | null>(null)
    const retryButtonRef = useRef<HTMLButtonElement | null>(null)
    const restoreFocusRef = useRef(false)
    const isVideo = isInlineVideoMimeType(props.block.mimeType)
    const isAudio = isInlineAudioMimeType(props.block.mimeType)
    const isImage = isInlineImageMimeType(props.block.mimeType)
    const isFile = !isVideo && !isAudio && !isImage
    const mediaLabel = t(inlineMediaLabelKey(props.block.mimeType))
    const mediaHeader = t('media.displayed.header', { label: mediaLabel, fileName: props.block.fileName })
    // Non-image media can be tens of MB; wait for explicit user intent before downloading.
    const shouldFetch = isImage || loadMedia

    /** Apply a change that resizes the card. If the reader has scrolled past its
     *  top, the messages below it stay where they are on the screen. */
    const resizeCard = useCallback((change: () => void) => {
        const card = cardRef.current
        const viewport = card?.closest('.happy-thread-messages')?.closest<HTMLElement>('.chat-scroll-y')
        if (!card || !viewport) {
            change()
            return
        }
        const isFollowingTail = chatScroll?.isFollowingTail()
        const previousTop = viewport.scrollTop
        const before = card.getBoundingClientRect()
        const isPassed = !isFollowingTail && before.top < viewport.getBoundingClientRect().top
        flushSync(change)
        restoreCodeWrapScroll(viewport, previousTop, isPassed ? card.getBoundingClientRect().bottom - before.bottom : 0)
        if (!isFollowingTail) chatScroll?.onReflow()
    }, [chatScroll])

    useEffect(() => {
        return () => {
            if (objectUrlRef.current) {
                URL.revokeObjectURL(objectUrlRef.current)
                objectUrlRef.current = null
            }
        }
    }, [])

    useEffect(() => {
        if (!shouldFetch) {
            return
        }

        let disposed = false

        if (objectUrlRef.current) {
            URL.revokeObjectURL(objectUrlRef.current)
            objectUrlRef.current = null
        }
        setObjectUrl(null)
        setFileSize(undefined)
        setImageStyle(undefined)
        setIsFetching(true)
        // Clear a previous failure only when we moved to a different block. On a
        // retry the error state stays, which keeps the Retry button mounted so
        // keyboard focus survives the second failure.
        if (loadedImageIdRef.current !== props.block.imageId) {
            loadedImageIdRef.current = props.block.imageId
            setHasError(false)
        }

        void ctx.api.getGeneratedImageBlob(ctx.sessionId, props.block.imageId)
            .then(async (blob) => {
                if (disposed) return
                const nextObjectUrl = URL.createObjectURL(blob)
                if (objectUrlRef.current) {
                    URL.revokeObjectURL(objectUrlRef.current)
                }
                objectUrlRef.current = nextObjectUrl
                // Replacing the placeholder with a picture that has no size yet would
                // shrink the card for a moment. At the end of the chat that moves the
                // scroll position, which looks as if the reader was scrolling up.
                const picture = isImage ? await loadPicture(nextObjectUrl) : null
                if (disposed) return
                const scale = picture ? computeTinyImageScale(picture.naturalWidth, picture.naturalHeight) : 1
                const size = picture?.naturalWidth
                    ? { width: picture.naturalWidth * scale, height: picture.naturalHeight * scale }
                    : undefined
                if (size) fetchedPictures.set(pictureKey, size)
                // Revalidate while the Retry button is still mounted: focus may have
                // moved to another control, or been blurred, while the request ran.
                // Both land on document.body once the error branch is replaced, so
                // decide here instead of guessing afterwards.
                restoreFocusRef.current = restoreFocusRef.current
                    && document.activeElement === retryButtonRef.current
                resizeCard(() => {
                    setObjectUrl(nextObjectUrl)
                    setFileSize(blob.size)
                    // Keep the enlarged preview inside normal layout flow. CSS transforms
                    // only change painting, so a w-fit card would reserve the tiny source
                    // dimensions and could overlap adjacent chat content.
                    setImageStyle(scale === 1 ? undefined : size)
                })
            })
            .catch(() => {
                if (disposed) return
                if (isImage) fetchedPictures.set(pictureKey, null)
                resizeCard(() => setHasError(true))
            })
            .finally(() => {
                if (disposed) return
                setIsFetching(false)
            })

        return () => {
            disposed = true
        }
    }, [ctx.api, ctx.sessionId, props.block.imageId, pictureKey, isImage, shouldFetch, loadRetryCount, resizeCard])

    useEffect(() => {
        if (!objectUrl || !restoreFocusRef.current) return
        restoreFocusRef.current = false
        // Revalidated at swap time in the fetch handler; this second check only
        // guards against focus landing somewhere else during the commit itself.
        const active = document.activeElement
        const focusWasLost = !active || active === document.body || active === retryButtonRef.current
        if (!focusWasLost) return
        // Land the keyboard user on the control that replaced Retry. A wheel scroll
        // keeps Retry focused, so a plain focus() would yank the chat back to the
        // card; take focus without touching the reading position.
        const target = cardRef.current?.querySelector<HTMLElement>(
            '[data-image-preview-trigger], a[data-hapi-generated-media-download="true"], video, audio'
        )
        target?.focus({ preventScroll: true })
    }, [objectUrl])

    return (
        <div
            ref={cardRef}
            className="w-fit max-w-[92%] rounded-2xl border border-[var(--app-border)] bg-[var(--app-tool-card-bg)] p-3"
            data-hapi-generated-media-id={props.block.imageId}
            data-hapi-generated-media-file-name={props.block.fileName}
            data-hapi-generated-media-loaded={isFile && objectUrl ? 'true' : undefined}
        >
            <div className="mb-2 min-w-0 truncate text-xs font-medium text-[var(--app-hint)]">
                {mediaHeader}
            </div>
            {objectUrl ? (
                isVideo ? (
                    <div className="flex min-h-32 min-w-[12rem] items-center justify-center rounded-xl bg-[var(--app-subtle-bg)]">
                        <InlineVideo src={objectUrl} resizeCard={resizeCard} />
                    </div>
                ) : isAudio ? (
                    <audio
                        src={objectUrl}
                        controls
                        preload="metadata"
                        className="w-full min-w-[12rem]"
                    />
                ) : isFile ? (
                    <a
                        href={objectUrl}
                        download={props.block.fileName}
                        data-hapi-generated-media-download="true"
                        className="flex items-center gap-3 rounded-xl border border-[var(--app-border)] bg-[var(--app-subtle-bg)] px-4 py-3 text-sm font-medium text-[var(--app-fg)]"
                    >
                        <FileIcon fileName={props.block.fileName} size={24} />
                        <span className="min-w-0 truncate">Download {props.block.fileName}</span>
                    </a>
                ) : (
                    <div className="flex w-fit max-w-full items-center justify-center rounded-xl bg-[var(--app-subtle-bg)]">
                        <ImagePreview
                            src={objectUrl}
                            fileName={props.block.fileName}
                            label={props.block.fileName}
                            fileSize={fileSize}
                            buttonClassName="block max-h-[min(28rem,60vh)] max-w-full cursor-zoom-in rounded-xl text-left"
                            imageClassName="max-h-[min(28rem,60vh)] max-w-full rounded-xl object-contain"
                            imageStyle={imageStyle}
                        />
                    </div>
                )
            ) : hasError ? (
                <div className="flex min-h-32 w-72 max-w-full flex-col items-center justify-center gap-1 rounded-xl border border-[var(--app-border)] bg-[var(--app-subtle-bg)] px-4 py-3 text-center text-sm text-[var(--app-hint)]">
                    <span>{t('media.displayed.unavailable', { label: mediaLabel })}</span>
                    <button
                        type="button"
                        // Share Turn snapshots copy markup without React handlers, so the
                        // sanitizer drops this action and keeps the message above it.
                        data-hapi-share-action="true"
                        aria-busy={isFetching ? 'true' : undefined}
                        aria-disabled={isFetching || undefined}
                        ref={retryButtonRef}
                        onClick={() => {
                            if (isFetching) return
                            restoreFocusRef.current = retryButtonRef.current === document.activeElement
                            setLoadRetryCount((count) => count + 1)
                        }}
                        className="rounded text-xs font-medium text-[var(--app-fg)] underline underline-offset-2 transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] aria-disabled:opacity-60"
                    >
                        {t('media.displayed.retry')}
                    </button>
                </div>
            ) : !isImage && !loadMedia ? (
                <button
                    type="button"
                    onClick={() => setLoadMedia(true)}
                    data-hapi-generated-media-download={isFile ? 'true' : undefined}
                    className="flex h-48 w-72 max-w-full items-center justify-center rounded-xl border border-[var(--app-border)] bg-[var(--app-subtle-bg)] text-sm font-medium text-[var(--app-fg)]"
                >
                    {isVideo ? 'Load video' : isAudio ? 'Load audio' : 'Prepare download'}
                </button>
            ) : knownPicture ? (
                <canvas
                    {...knownPicture}
                    className="max-h-[min(28rem,60vh)] max-w-full animate-pulse rounded-xl bg-[var(--app-subtle-bg)]"
                />
            ) : (
                <div className="h-48 w-72 max-w-full animate-pulse rounded-xl bg-[var(--app-subtle-bg)]" />
            )}
        </div>
    )
}

function isPendingPermissionBlock(block: ChatBlock): boolean {
    return block.kind === 'tool-call' && block.tool.permission?.status === 'pending'
}

function splitTaskChildren(block: ToolCallBlock): { pending: ChatBlock[]; rest: ChatBlock[] } {
    const pending: ChatBlock[] = []
    const rest: ChatBlock[] = []

    for (const child of block.children) {
        if (isPendingPermissionBlock(child)) {
            pending.push(child)
        } else {
            rest.push(child)
        }
    }

    return { pending, rest }
}

function HappyNestedBlockList(props: {
    blocks: ChatBlock[]
}) {
    const ctx = useHappyChatContext()

    return (
        <div className="flex flex-col gap-3">
            {props.blocks.map((block) => {
                if (block.kind === 'user-text') {
                    const status = block.status
                    const canRetry = status === 'failed' && typeof block.localId === 'string' && Boolean(ctx.onRetryMessage)
                    const onRetry = canRetry ? () => ctx.onRetryMessage!(block.localId!) : undefined
                    const showStatus = shouldShowMessageStatus(status)

                    return (
                        <div key={`user:${block.id}`} className={getUserBubbleClassName(status)}>
                            <div className="flex items-start gap-2">
                                <div className="min-w-0 flex-1">
                                    <UserBubbleContent text={block.text} />
                                </div>
                                {showStatus ? (
                                    <div className="happy-message-actions-first-line shrink-0">
                                        <MessageStatusIndicator status={status} onRetry={onRetry} />
                                    </div>
                                ) : null}
                            </div>
                        </div>
                    )
                }

                if (block.kind === 'agent-text') {
                    return (
                        <div key={`agent:${block.id}`} className="px-1">
                            <MarkdownRenderer content={block.text} />
                        </div>
                    )
                }

                if (block.kind === 'cli-output') {
                    const alignClass = block.source === 'user' ? 'ml-auto w-full max-w-[92%]' : ''
                    return (
                        <div key={`cli:${block.id}`} className="px-1 min-w-0 max-w-full overflow-x-hidden">
                            <div className={alignClass}>
                                <CliOutputBlock text={block.text} />
                            </div>
                        </div>
                    )
                }

                if (block.kind === 'generated-image') {
                    return (
                        <div key={`generated-image:${block.id}`} className="px-1">
                            <GeneratedImageCard block={block} />
                        </div>
                    )
                }

                if (block.kind === 'display-links') {
                    return (
                        <div key={`display-links:${block.id}`} className="px-1">
                            <DisplayLinksCard block={block} />
                        </div>
                    )
                }

                if (block.kind === 'agent-event') {
                    const presentation = getEventPresentation(block.event)
                    return (
                        <div key={`event:${block.id}`} className="py-1">
                            <div className="mx-auto w-fit max-w-[92%] px-2 text-center text-xs text-[var(--app-hint)] opacity-80">
                                <span className="inline-flex items-center gap-1">
                                    {presentation.icon ? <span aria-hidden="true">{presentation.icon}</span> : null}
                                    <span>{presentation.text}</span>
                                </span>
                            </div>
                        </div>
                    )
                }

                if (block.kind === 'tool-call') {
                    const isTask = isSubagentToolName(block.tool.name)
                    const hideChildren = block.tool.name === 'CodexAgent'
                    const taskChildren = isTask ? splitTaskChildren(block) : null

                    return (
                        <div key={`tool:${block.id}`} data-hapi-share-exclude="true" className="py-1">
                            <ToolCard
                                api={ctx.api}
                                sessionId={ctx.sessionId}
                                metadata={ctx.metadata}
                                terminalToolDisplayMode={ctx.terminalToolDisplayMode}
                                disabled={ctx.disabled}
                                onDone={ctx.onRefresh}
                                block={block}
                            />
                            {!hideChildren && block.children.length > 0 ? (
                                isTask ? (
                                    <>
                                        {taskChildren && taskChildren.pending.length > 0 ? (
                                            <div className="mt-2 pl-3">
                                                <HappyNestedBlockList blocks={taskChildren.pending} />
                                            </div>
                                        ) : null}
                                        {taskChildren && taskChildren.rest.length > 0 ? (
                                            <details className="mt-2">
                                                <summary className="cursor-pointer text-xs text-[var(--app-hint)]">
                                                    Task details ({taskChildren.rest.length})
                                                </summary>
                                                <div className="mt-2 pl-3">
                                                    <HappyNestedBlockList blocks={taskChildren.rest} />
                                                </div>
                                            </details>
                                        ) : null}
                                    </>
                                ) : (
                                    <div className="mt-2 pl-3">
                                        <HappyNestedBlockList blocks={block.children} />
                                    </div>
                                )
                            ) : null}
                        </div>
                    )
                }

                return null
            })}
        </div>
    )
}

export function HappyToolMessage(props: ToolCallMessagePartProps) {
    const ctx = useHappyChatContext()
    const artifact = props.artifact

    if (isToolGroupBlock(artifact)) {
        return (
            <div data-hapi-share-exclude="true" className="py-1 min-w-0 max-w-full overflow-x-hidden">
                <ToolGroupCard
                    block={artifact}
                    metadata={ctx.metadata}
                />
            </div>
        )
    }

    if (isGeneratedImageBlock(artifact)) {
        return (
            <div className="py-1 min-w-0 max-w-full overflow-x-hidden">
                <GeneratedImageCard block={artifact} />
            </div>
        )
    }

    if (isDisplayLinksBlock(artifact)) {
        return (
            <div className="py-1 min-w-0 max-w-full overflow-x-hidden">
                <DisplayLinksCard block={artifact} />
            </div>
        )
    }

    if (!isToolCallBlock(artifact)) {
        const argsText = typeof props.argsText === 'string' ? props.argsText.trim() : ''
        const hasArgsText = argsText.length > 0
        const hasResult = props.result !== undefined
        const resultText = hasResult ? safeStringify(props.result) : ''

        return (
            <div data-hapi-share-exclude="true" className="py-1 min-w-0 max-w-full overflow-x-hidden">
                <div className="overflow-hidden rounded-[20px] bg-[var(--app-tool-card-bg)] p-3 shadow-none">
                    <div className="flex items-center gap-2 text-xs">
                        <div className="font-mono text-[var(--app-tool-card-accent)]">
                            Tool: {props.toolName}
                        </div>
                        {props.isError ? (
                            <span className="text-red-500">Error</span>
                        ) : null}
                        {props.status.type === 'running' && !hasResult ? (
                            <span className="text-[var(--app-hint)]">Running…</span>
                        ) : null}
                    </div>

                    {hasArgsText ? (
                        <div className="mt-2">
                            <CodeBlock code={argsText} language="json" title="Input" />
                        </div>
                    ) : null}

                    {hasResult ? (
                        <div className="mt-2">
                            <CodeBlock code={resultText} language={typeof props.result === 'string' ? 'text' : 'json'} title="Output" />
                        </div>
                    ) : null}
                </div>
            </div>
        )
    }

    const block = artifact
    const isTask = isSubagentToolName(block.tool.name)
    const hideChildren = block.tool.name === 'CodexAgent'
    const taskChildren = isTask ? splitTaskChildren(block) : null

    return (
        <div data-hapi-share-exclude="true" className="py-1 min-w-0 max-w-full overflow-x-hidden">
            <ToolCard
                api={ctx.api}
                sessionId={ctx.sessionId}
                metadata={ctx.metadata}
                terminalToolDisplayMode={ctx.terminalToolDisplayMode}
                disabled={ctx.disabled}
                onDone={ctx.onRefresh}
                block={block}
            />
            {!hideChildren && block.children.length > 0 ? (
                isTask ? (
                    <>
                        {taskChildren && taskChildren.pending.length > 0 ? (
                            <div className="mt-2 pl-3">
                                <HappyNestedBlockList blocks={taskChildren.pending} />
                            </div>
                        ) : null}
                        {taskChildren && taskChildren.rest.length > 0 ? (
                            <details className="mt-2">
                                <summary className="cursor-pointer text-xs text-[var(--app-hint)]">
                                    Task details ({taskChildren.rest.length})
                                </summary>
                                <div className="mt-2 pl-3">
                                    <HappyNestedBlockList blocks={taskChildren.rest} />
                                </div>
                            </details>
                        ) : null}
                    </>
                ) : (
                    <div className="mt-2 pl-3">
                        <HappyNestedBlockList blocks={block.children} />
                    </div>
                )
            ) : null}
        </div>
    )
}
