import { useState, useCallback, useEffect, useLayoutEffect, useRef, type FC, type KeyboardEvent, type PropsWithChildren, type UIEvent } from 'react'
import {
    useAuiState,
    type ReasoningGroupProps,
    type ReasoningMessagePartComponent,
} from '@assistant-ui/react'
import { MarkdownTextPrimitive } from '@assistant-ui/react-markdown'
import { getPanelOpen, wasShownLive } from '@/lib/live-text-store'
import { cn } from '@/lib/utils'
import { consumeCodeWrapScroll } from '@/lib/code-wrap-scroll'
import { useReasoningCollapse } from '@/hooks/useReasoningCollapse'
import { useOptionalHappyChatContext } from '@/components/AssistantChat/context'
import {
    MARKDOWN_CLASSNAME,
    MARKDOWN_COMPONENTS_BY_LANGUAGE,
    MARKDOWN_PLUGINS,
    MARKDOWN_REHYPE_PLUGINS,
    defaultComponents,
    denyOnlyTransform,
    STREAMING_SMOOTH,
    UriConfirmProvider,
} from '@/components/assistant-ui/markdown-text'

function ChevronIcon(props: { className?: string; open?: boolean }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={cn(
                'transition-transform duration-200',
                props.open ? 'rotate-90' : '',
                props.className
            )}
        >
            <polyline points="9 18 15 12 9 6" />
        </svg>
    )
}

function ShimmerDot() {
    return (
        <span className="inline-block h-1.5 w-1.5 rounded-full bg-current animate-pulse" />
    )
}

export const Reasoning: ReasoningMessagePartComponent = (props) => {
    const { text, status } = props
    const sourceMessageId = (props as { sourceMessageId?: string }).sourceMessageId
    const previousTextRef = useRef(text)
    const runStartedWithRunningRef = useRef(status.type === 'running')
    const hasTextChangedDuringRunRef = useRef(false)

    // The runtime keeps resumed reasoning history complete until a new output
    // block exists. Once this part is actually running, preserve assistant-ui's
    // typewriter from its first paint. A complete -> running transition with
    // unchanged text is still treated as hydration, not new reasoning output.
    if (status.type !== 'running') {
        runStartedWithRunningRef.current = false
        hasTextChangedDuringRunRef.current = false
    } else if (
        text !== previousTextRef.current
    ) {
        hasTextChangedDuringRunRef.current = true
    }
    const smooth = status.type === 'running'
        && (runStartedWithRunningRef.current || hasTextChangedDuringRunRef.current)
        && !wasShownLive(sourceMessageId)

    previousTextRef.current = text

    return (
        <UriConfirmProvider>
            {/* A joined reply is one row named after its first loaded part, so
                window paging can rename the row out from under the reader. Carry
                the part's source message id so the restore can still find this
                part after the rename. It has its own attribute because a search
                hit must resolve to the answer, not to collapsed reasoning. */}
            <div data-hapi-reasoning-source-id={sourceMessageId}>
                <MarkdownTextPrimitive
                    smooth={smooth && STREAMING_SMOOTH}
                    remarkPlugins={MARKDOWN_PLUGINS}
                    rehypePlugins={MARKDOWN_REHYPE_PLUGINS}
                    components={defaultComponents}
                    componentsByLanguage={MARKDOWN_COMPONENTS_BY_LANGUAGE}
                    urlTransform={denyOnlyTransform}
                    className={cn(MARKDOWN_CLASSNAME, 'aui-reasoning-content text-[13.5px] text-[var(--app-hint)]')}
                />
            </div>
        </UriConfirmProvider>
    )
}

type HappyReasoningGroupProps = PropsWithChildren<
    Partial<Pick<ReasoningGroupProps, 'startIndex' | 'endIndex'>>
>

export const ReasoningGroup: FC<HappyReasoningGroupProps> = ({
    children,
    startIndex = 0,
    endIndex,
}) => {
    const isStreaming = useAuiState((state) => {
        const parts = state.message.parts.slice(startIndex, endIndex === undefined ? undefined : endIndex + 1)
        return parts.some((part) => part.type === 'reasoning' && part.status.type === 'running')
    })
    // Keep the panel as the reader left it when it replaces live reasoning.
    const defaultOpen = useAuiState((state) =>
        getPanelOpen((state.message.parts[startIndex] as { sourceMessageId?: string } | undefined)?.sourceMessageId))
    return <ReasoningPanel streaming={isStreaming} defaultOpen={defaultOpen}>{children}</ReasoningPanel>
}

export function ReasoningPanel({ streaming: isStreaming, defaultOpen, onToggle, children }: PropsWithChildren<{
    streaming: boolean
    defaultOpen?: boolean
    onToggle?: (isOpen: boolean) => void
}>) {
    const { reasoningCollapsed } = useReasoningCollapse()
    const [isOpen, setIsOpen] = useState(() => defaultOpen ?? !reasoningCollapsed)
    const appliedCollapsedRef = useRef(reasoningCollapsed)
    const scrollRef = useRef<HTMLDivElement | null>(null)
    const followLatestRef = useRef(true)
    const lastScrollTopRef = useRef(0)
    const pointerActiveRef = useRef(false)
    const pointerCleanupRef = useRef<(() => void) | null>(null)
    const followSyncFrameRef = useRef<number | null>(null)
    const chatContext = useOptionalHappyChatContext()

    useEffect(() => {
        if (appliedCollapsedRef.current === reasoningCollapsed) return
        appliedCollapsedRef.current = reasoningCollapsed
        const nextOpen = !reasoningCollapsed
        if (nextOpen) {
            followLatestRef.current = true
        }
        setIsOpen(nextOpen)
        onToggle?.(nextOpen)
    }, [reasoningCollapsed])

    useEffect(() => {
        if (isOpen || followLatestRef.current) return
        followLatestRef.current = true
        chatContext?.onNestedScrollFollowChange?.(true)
    }, [isOpen, chatContext])

    useLayoutEffect(() => {
        const scroll = scrollRef.current
        if (!scroll || !isOpen || !isStreaming || !followLatestRef.current) return
        scroll.scrollTop = scroll.scrollHeight
        lastScrollTopRef.current = scroll.scrollTop
    })

    const handleToggle = () => {
        const nextOpen = !isOpen
        if (nextOpen && isStreaming) {
            followLatestRef.current = true
        }
        setIsOpen(nextOpen)
        onToggle?.(nextOpen)
    }

    const syncNestedFollow = useCallback(() => {
        const scroll = scrollRef.current
        if (!scroll) return
        const atBottom = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight <= 8
        const movedUp = scroll.scrollTop < lastScrollTopRef.current
        // Text that arrived since the scroll also leaves a gap. Only a reader
        // who moves up stops following.
        const followLatest = !pointerActiveRef.current
            && (atBottom || (isStreaming && followLatestRef.current && !movedUp))
        if (followLatest && !atBottom) scroll.scrollTop = scroll.scrollHeight
        lastScrollTopRef.current = scroll.scrollTop
        followLatestRef.current = followLatest
        chatContext?.onNestedScrollFollowChange?.(followLatest)
    }, [chatContext, isStreaming])

    const handleScroll = (event: UIEvent<HTMLDivElement>) => {
        if (consumeCodeWrapScroll(event.currentTarget)) {
            lastScrollTopRef.current = event.currentTarget.scrollTop
            return
        }
        syncNestedFollow()
    }

    const claimNestedScroll = () => {
        chatContext?.onNestedScrollFollowChange?.(false)
    }

    const scheduleNestedFollowSync = () => {
        if (followSyncFrameRef.current !== null) {
            window.cancelAnimationFrame(followSyncFrameRef.current)
        }
        followSyncFrameRef.current = window.requestAnimationFrame(() => {
            followSyncFrameRef.current = null
            syncNestedFollow()
        })
    }

    const claimNestedPointerScroll = () => {
        pointerActiveRef.current = true
        followLatestRef.current = false
        claimNestedScroll()
        pointerCleanupRef.current?.()

        const finish = () => {
            pointerCleanupRef.current?.()
            pointerActiveRef.current = false
            syncNestedFollow()
        }
        const cleanup = () => {
            window.removeEventListener('pointerup', finish)
            window.removeEventListener('pointercancel', finish)
            pointerCleanupRef.current = null
        }
        pointerCleanupRef.current = cleanup
        window.addEventListener('pointerup', finish, { once: true })
        window.addEventListener('pointercancel', finish, { once: true })
    }

    const claimNestedWheelScroll = () => {
        claimNestedScroll()
        scheduleNestedFollowSync()
    }

    const claimNestedKeyboardScroll = (event: KeyboardEvent<HTMLDivElement>) => {
        if (!['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) return
        claimNestedScroll()
        scheduleNestedFollowSync()
    }

    useEffect(() => () => {
        pointerCleanupRef.current?.()
        if (followSyncFrameRef.current !== null) {
            window.cancelAnimationFrame(followSyncFrameRef.current)
        }
    }, [])

    return (
        <div data-hapi-share-exclude="true" className="aui-reasoning-group my-3 overflow-hidden rounded-2xl bg-[var(--app-reasoning-bg)]">
            <button
                type="button"
                onClick={handleToggle}
                className={cn(
                    'flex w-full items-center gap-1.5 px-3.5 py-2.5 text-left text-xs font-medium',
                    'text-[var(--app-hint)] hover:text-[var(--app-fg)]',
                    'transition-colors cursor-pointer select-none'
                )}
            >
                <ChevronIcon open={isOpen} />
                <span>Reasoning</span>
                {isStreaming && (
                    <span className="ml-1 flex items-center gap-1 text-[var(--app-hint)]">
                        <ShimmerDot />
                    </span>
                )}
            </button>

            <div
                className={cn(
                    'overflow-hidden transition-all duration-200 ease-in-out',
                    isOpen ? 'max-h-[5000px] opacity-100' : 'max-h-0 opacity-0'
                )}
            >
                <div
                    ref={scrollRef}
                    data-hapi-nested-scroll="true"
                    tabIndex={isOpen ? 0 : -1}
                    onScroll={handleScroll}
                    onPointerDown={claimNestedPointerScroll}
                    onWheel={claimNestedWheelScroll}
                    onKeyDown={claimNestedKeyboardScroll}
                    // No overscroll containment: native scroll chaining must pass
                    // to the outer chat viewport once the panel reaches its
                    // bottom (see #1264). The follow-tail coordination above
                    // (onNestedScrollFollowChange) already pauses the outer
                    // auto-follow while the user scrolls inside this panel, so
                    // contain is not needed to stop the two from fighting.
                    className="aui-reasoning-scroll max-h-[60vh] overflow-y-auto border-t border-[var(--app-divider)] px-3.5 py-3"
                >
                    {children}
                </div>
            </div>
        </div>
    )
}
