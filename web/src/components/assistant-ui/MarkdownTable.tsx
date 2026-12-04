import {
    useCallback,
    useEffect,
    useContext,
    useLayoutEffect,
    useRef,
    useState,
    type ComponentPropsWithoutRef,
    type RefObject,
    type MouseEvent,
    type ReactNode,
} from 'react'
import * as DialogPrimitive from '@radix-ui/react-dialog'
import * as Popover from '@radix-ui/react-popover'
import { CheckIcon, CloseIcon, CopyIcon, WrapIcon } from '@/components/icons'
import { useOptionalHappyChatContext } from '@/components/AssistantChat/context'
import { MarkdownFileBaseContext } from '@/components/assistant-ui/markdown-file-base'
import { Spinner } from '@/components/Spinner'
import { ZoomableLightbox } from '@/components/ZoomableLightbox'
import { useCopyToClipboard } from '@/hooks/useCopyToClipboard'
import { getShareImageFileName, getShareTableFileName } from '@/lib/share-image-filename'
import { useTranslation } from '@/lib/use-translation'
import { cn } from '@/lib/utils'

type TableProps = ComponentPropsWithoutRef<'table'>

type IconProps = {
    className?: string
}

type TableOrientationApi = {
    lock?: (orientation: 'landscape') => Promise<void>
    unlock?: () => void
}

type TableActionName = 'copy' | 'download' | 'fullscreen'

function ExpandIcon(props: IconProps) {
    return (
        <svg
            className={props.className ?? 'h-4 w-4'}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
        >
            <path d="M8 3H3v5M16 3h5v5M8 21H3v-5M21 16v5h-5" />
            <path d="m3 3 6 6M21 3l-6 6M3 21l6-6M21 21l-6-6" />
        </svg>
    )
}

function DownloadIcon(props: IconProps) {
    return (
        <svg
            className={props.className ?? 'h-4 w-4'}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
        >
            <path d="M12 3v12" />
            <path d="m7 10 5 5 5-5" />
            <path d="M5 21h14" />
        </svg>
    )
}

const TABLE_ACTION_NAMES: TableActionName[] = ['copy', 'download', 'fullscreen']

type TableActionElementRefs = {
    current: Record<TableActionName, HTMLElement | null>
}

type TableActionSurfaceState = Record<TableActionName, boolean>

function tableRectsOverlap(left: DOMRect, right: DOMRect): boolean {
    return left.left < right.right
        && left.right > right.left
        && left.top < right.bottom
        && left.bottom > right.top
}

function getTableHeaderTextRects(table: HTMLTableElement): DOMRect[] {
    const headerCells = Array.from(table.tHead?.rows ?? []).flatMap((row) => Array.from(row.cells))
    const textRects: DOMRect[] = []

    for (const cell of headerCells) {
        const range = table.ownerDocument.createRange()
        range.selectNodeContents(cell)
        if (typeof range.getClientRects !== 'function') continue
        textRects.push(...Array.from(range.getClientRects()).filter((rect) => rect.width > 0 && rect.height > 0))
    }

    return textRects
}

/**
 * Center the floating action group on the first header row. Shared by the
 * inline table and the share-preview clone; the preview reuses it because its
 * rebuilt action group has no React state to measure from.
 */
export function getTableActionTopOffset(
    frameTop: number,
    headerTop: number,
    headerHeight: number,
    actionsHeight: number,
): number {
    const center = headerTop - frameTop + (headerHeight - actionsHeight) / 2
    return Math.max(0, center)
}

function measureTableActionSurfaces(
    table: HTMLTableElement,
    actionRefs: TableActionElementRefs,
): TableActionSurfaceState {
    const textRects = getTableHeaderTextRects(table)
    return Object.fromEntries(TABLE_ACTION_NAMES.map((action) => {
        const actionElement = actionRefs.current[action]
        const actionRect = actionElement?.getBoundingClientRect()
        return [action, actionRect ? textRects.some((textRect) => tableRectsOverlap(textRect, actionRect)) : false]
    })) as TableActionSurfaceState
}

function useTableActionSurfaces(
    tableRef: RefObject<HTMLTableElement | null>,
    actionRefs: TableActionElementRefs,
): TableActionSurfaceState {
    const [surfaceState, setSurfaceState] = useState<TableActionSurfaceState>(() => ({
        copy: false,
        download: false,
        fullscreen: false,
    }))

    useLayoutEffect(() => {
        const table = tableRef.current
        if (!table) return undefined

        const measure = () => {
            const frame = table.closest<HTMLElement>('.aui-md-table-frame')
            const actions = frame?.querySelector<HTMLElement>(':scope > .aui-md-table-actions')
            const header = table.tHead?.rows[0]
            if (frame && actions && header) {
                const bounds = header.getBoundingClientRect()
                actions.style.setProperty(
                    '--hapi-table-action-top',
                    `${getTableActionTopOffset(frame.getBoundingClientRect().top, bounds.top, bounds.height, actions.offsetHeight)}px`,
                )
            }
            const nextState = measureTableActionSurfaces(table, actionRefs)
            setSurfaceState((currentState) => TABLE_ACTION_NAMES.every((action) => currentState[action] === nextState[action])
                ? currentState
                : nextState)
        }

        let animationFrame: number | null = null
        const scheduleMeasure = () => {
            if (animationFrame !== null) return
            animationFrame = window.requestAnimationFrame(() => {
                animationFrame = null
                measure()
            })
        }

        measure()
        window.addEventListener('resize', scheduleMeasure)
        const scrollContainer = table.parentElement
        scrollContainer?.addEventListener('scroll', scheduleMeasure, { passive: true })

        let resizeObserver: ResizeObserver | undefined
        if (typeof ResizeObserver !== 'undefined') {
            resizeObserver = new ResizeObserver(measure)
            resizeObserver.observe(table)
            if (table.tHead) resizeObserver.observe(table.tHead)
        }

        let mutationObserver: MutationObserver | undefined
        if (typeof MutationObserver !== 'undefined' && table.tHead) {
            mutationObserver = new MutationObserver(measure)
            mutationObserver.observe(table.tHead, { childList: true, characterData: true, subtree: true })
        }

        return () => {
            if (animationFrame !== null) window.cancelAnimationFrame(animationFrame)
            resizeObserver?.disconnect()
            mutationObserver?.disconnect()
            window.removeEventListener('resize', scheduleMeasure)
            scrollContainer?.removeEventListener('scroll', scheduleMeasure)
        }
    }, [actionRefs, tableRef])

    return surfaceState
}

function TableActionButton(props: {
    label: string
    onClick: (event: MouseEvent<HTMLButtonElement>) => void
    children: ReactNode
    variant?: 'surface' | 'ghost'
    openFullscreen?: boolean
    action?: TableActionName
    surface?: boolean
    actionRef?: (element: HTMLElement | null) => void
}) {
    const variantClassName = props.surface || props.variant === 'surface'
        ? 'bg-[var(--app-md-table-head-bg)]/90 text-[var(--app-hint)] shadow-sm backdrop-blur-sm hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]'
        : 'border-0 bg-transparent text-[var(--app-hint)] shadow-none hover:text-[var(--app-fg)]'

    return (
        <button
            type="button"
            ref={props.actionRef}
            data-hapi-table-open-fullscreen={props.openFullscreen ? 'true' : undefined}
            data-hapi-table-action={props.action}
            data-hapi-table-action-surface={props.surface ? 'true' : undefined}
            aria-label={props.label}
            title={props.label}
            onClick={props.onClick}
            className={cn(
                'flex h-7 w-7 items-center justify-center rounded-md transition-[color] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]',
                variantClassName,
            )}
        >
            {props.children}
        </button>
    )
}

function isCoarsePointerDevice(): boolean {
    if (typeof window === 'undefined') return false

    const coarsePointer = window.matchMedia('(pointer: coarse)').matches
    const touchPoints = typeof navigator !== 'undefined' ? navigator.maxTouchPoints : 0
    const userAgent = typeof navigator !== 'undefined' ? navigator.userAgent : ''
    const mobileUserAgent = /Android|iPhone|iPad|iPod|Mobile/i.test(userAgent)
    const desktopModeIpad = /Macintosh/i.test(userAgent) && touchPoints > 1

    return coarsePointer || mobileUserAgent || desktopModeIpad
}

function TableActionMenu(props: {
    label: string
    children: ReactNode
    tabIndex?: number
    compact?: boolean
    action?: TableActionName
    surface?: boolean
    actionRef?: (element: HTMLElement | null) => void
    items: Array<{
        label: string
        onSelect: () => void
        disabled?: boolean
    }>
}) {
    const [open, setOpen] = useState(false)
    const closeTimerRef = useRef<number | null>(null)
    const hoverOpenedRef = useRef(false)
    const suppressHoverClickRef = useRef(false)
    // Hybrid devices report hover support, but a touch tap still synthesizes
    // mouse-enter; remember the pointer that preceded it.
    const lastPointerTypeRef = useRef('')
    const lastPointerAtRef = useRef(0)

    const clearCloseTimer = useCallback(() => {
        if (closeTimerRef.current == null) return
        window.clearTimeout(closeTimerRef.current)
        closeTimerRef.current = null
    }, [])

    const scheduleClose = useCallback(() => {
        if (!hoverOpenedRef.current) return
        clearCloseTimer()
        closeTimerRef.current = window.setTimeout(() => {
            closeTimerRef.current = null
            setOpen(false)
        }, 140)
    }, [clearCloseTimer])

    useEffect(() => () => clearCloseTimer(), [clearCloseTimer])

    return (
        <Popover.Root open={open} onOpenChange={setOpen}>
            <div
                ref={props.actionRef}
                className="shrink-0"
                data-hapi-table-action={props.action}
                onPointerDownCapture={(event) => {
                    lastPointerTypeRef.current = event.pointerType
                    lastPointerAtRef.current = Date.now()
                }}
                onMouseEnter={clearCloseTimer}
                onMouseLeave={scheduleClose}
            >
                <Popover.Trigger asChild>
                    <button
                        type="button"
                        data-hapi-table-viewer-control="true"
                        data-hapi-table-action-surface={props.surface ? 'true' : undefined}
                        aria-label={props.label}
                        title={props.label}
                        tabIndex={props.tabIndex}
                        aria-haspopup="menu"
                        aria-expanded={open}
                        onMouseEnter={() => {
                            clearCloseTimer()
                            if (open) return
                            // Touch browsers synthesize mouse-enter after
                            // pointer-up, which would open and immediately
                            // re-toggle the menu on the first tap. Devices that
                            // report hover still do this for a touch tap.
                            if (typeof window !== 'undefined' && !window.matchMedia('(hover: hover)').matches) return
                            if (lastPointerTypeRef.current === 'touch' && Date.now() - lastPointerAtRef.current < 1_000) return
                            hoverOpenedRef.current = true
                            setOpen(true)
                        }}
                        onPointerDown={(event) => {
                            if (!hoverOpenedRef.current) return

                            hoverOpenedRef.current = false
                            suppressHoverClickRef.current = true
                            if (!open || event.button !== 0 || event.ctrlKey) return

                            event.currentTarget.focus()
                            event.preventDefault()
                        }}
                        onPointerUp={() => {
                            if (!suppressHoverClickRef.current) return
                            window.setTimeout(() => {
                                suppressHoverClickRef.current = false
                            }, 0)
                        }}
                        onPointerCancel={() => {
                            suppressHoverClickRef.current = false
                        }}
                        onClick={(event) => {
                            if (!suppressHoverClickRef.current) return
                            suppressHoverClickRef.current = false
                            event.preventDefault()
                            event.stopPropagation()
                        }}
                        className={cn(
                            props.compact
                                ? 'flex h-7 w-7 items-center justify-center rounded-md'
                                : 'flex h-9 w-9 items-center justify-center rounded-lg',
                            props.surface
                                ? 'bg-[var(--app-md-table-head-bg)]/90 shadow-sm backdrop-blur-sm hover:bg-[var(--app-subtle-bg)]'
                                : 'hover:bg-[var(--app-subtle-bg)]',
                            props.compact
                                ? 'text-[var(--app-hint)] transition-[color]'
                                : 'text-[var(--app-hint)] transition-colors',
                            'hover:text-[var(--app-fg)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]',
                        )}
                    >
                        {props.children}
                    </button>
                </Popover.Trigger>
                <Popover.Portal>
                    <Popover.Content
                        side="bottom"
                        align="end"
                        sideOffset={4}
                        collisionPadding={8}
                        onOpenAutoFocus={(event) => {
                            if (hoverOpenedRef.current) event.preventDefault()
                        }}
                        onCloseAutoFocus={(event) => {
                            if (hoverOpenedRef.current) event.preventDefault()
                            hoverOpenedRef.current = false
                        }}
                        onMouseEnter={clearCloseTimer}
                        onMouseLeave={scheduleClose}
                        className="z-[60] w-max min-w-0 rounded-md border border-[var(--app-border)] bg-[var(--app-bg)] p-1 shadow-lg"
                    >
                        <div role="menu" aria-label={props.label} className="flex w-max flex-col gap-0.5">
                            {props.items.map((item) => (
                                <button
                                    key={item.label}
                                    type="button"
                                    role="menuitem"
                                    disabled={item.disabled}
                                    onClick={() => {
                                        hoverOpenedRef.current = false
                                        setOpen(false)
                                        item.onSelect()
                                    }}
                                    className="w-full whitespace-nowrap rounded px-2.5 py-1.5 text-left text-sm text-[var(--app-fg)] transition-colors hover:bg-[var(--app-subtle-bg)] disabled:cursor-wait disabled:opacity-50"
                                >
                                    {item.label}
                                </button>
                            ))}
                        </div>
                    </Popover.Content>
                </Popover.Portal>
            </div>
        </Popover.Root>
    )
}

/** Exported for responsive behavior tests and future table viewers. */
export function isMobileTableViewerDevice(): boolean {
    return isCoarsePointerDevice()
}

export function isMobileTableViewerViewport(): boolean {
    if (typeof window === 'undefined') return false
    const shortSide = Math.min(window.innerWidth, window.innerHeight)
    return shortSide <= 767 && isCoarsePointerDevice()
}

function getTableCellText(cell: HTMLTableCellElement): string {
    const innerText = cell.innerText
    const text = typeof innerText === 'string' ? innerText : cell.textContent ?? ''
    return text.replace(/\s+/g, ' ').trim()
}

function escapeCsvCell(value: string): string {
    const safeValue = /^[\t\r\n ]*[=+\-@]/.test(value) ? `'${value}` : value
    return `"${safeValue.replace(/"/g, '""')}"`
}

export function serializeTableToCsv(table: HTMLTableElement): string {
    const rows = Array.from(table.rows).map((row) =>
        Array.from(row.cells).map((cell) => escapeCsvCell(getTableCellText(cell))).join(','),
    )

    return rows.length > 0 ? `\uFEFF${rows.join('\r\n')}\r\n` : '\uFEFF'
}

function escapeMarkdownTableCell(value: string): string {
    return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

function serializeMarkdownText(value: string, encodeBrackets = true): string {
    const escaped = value
        .replace(/\s+/g, ' ')
        .replace(/\\/g, '\\\\')
        .replace(/([&`*_<>~!$])/g, '\\$1')
    if (!encodeBrackets) return escaped.replace(/([\[\]])/g, '\\$1')
    // A literal `\[...\]` in copied Markdown would be parsed as TeX bracket
    // math. HTML entities preserve the visible brackets without colliding
    // with that syntax.
    return escaped
        .replace(/\[/g, '&#91;')
        .replace(/\]/g, '&#93;')
}

function serializeMarkdownDestination(value: string): string {
    const escaped = value.replace(/[\\<>&]/g, '\\$&')
    return /[\s()]/.test(value) || escaped !== value ? `<${escaped}>` : escaped
}

const KATEX_TEX_ANNOTATION = 'annotation[encoding="application/x-tex"]'

/**
 * KaTeX paints each equation three times (hidden MathML, the TeX annotation,
 * and the visual HTML spans). Walking that subtree as plain text duplicates
 * the equation, so rebuild it from the original TeX source instead. The chat
 * pipeline runs remark-math with `singleDollarTextMath: false`, so the
 * double-dollar fence is the only form that round-trips back into math.
 */
function serializeKaTeXSource(element: HTMLElement): string | null {
    if (!element.classList.contains('katex')) return null
    const tex = element.querySelector(KATEX_TEX_ANNOTATION)?.textContent?.trim()
    if (!tex) return null
    return `$$${tex}$$`
}

function serializeInlineMarkdown(node: Node): string {
    if (node.nodeType === Node.TEXT_NODE) return serializeMarkdownText(node.textContent ?? '')
    if (node.nodeType !== Node.ELEMENT_NODE) {
        return Array.from(node.childNodes, serializeInlineMarkdown).join('')
    }

    const element = node as HTMLElement
    const katexSource = serializeKaTeXSource(element)
    if (katexSource !== null) return katexSource
    const children = () => Array.from(element.childNodes, serializeInlineMarkdown).join('')
    switch (element.tagName.toLowerCase()) {
        case 'a': {
            const href = element.dataset.hapiMarkdownHref ?? element.getAttribute('href')
            const label = children()
            if (href?.startsWith('hapi-file:') || href?.startsWith('hapi-file-candidate:')) return label
            return href ? `[${label}](${serializeMarkdownDestination(href)})` : label
        }
        case 'code':
            return serializeCodeSpan(element.textContent ?? '')
        case 'strong':
        case 'b':
            return `**${children()}**`
        case 'em':
        case 'i':
            return `*${children()}*`
        case 'del':
        case 's':
            return `~~${children()}~~`
        case 'br':
            return ' '
        case 'img': {
            const src = element.dataset.hapiMarkdownSrc ?? element.getAttribute('src')
            // Prefer the authored alt text, including an empty one: the rendered
            // attribute falls back to the file name for the preview UI.
            const alt = serializeMarkdownText(
                element.dataset.hapiMarkdownAlt ?? element.getAttribute('alt') ?? '',
                false,
            )
            return src ? `![${alt}](${serializeMarkdownDestination(src)})` : alt
        }
        case 'span': {
            if (element.hasAttribute('data-image-preview-filename')) return ''
            const imageLinkAttr = element.dataset.hapiMarkdownImageLink
            // Mirror the anchor rule: internal file schemes are not portable
            // destinations, so a linked image keeps only its image markup.
            const imageLink = imageLinkAttr
                && !imageLinkAttr.startsWith('hapi-file:')
                && !imageLinkAttr.startsWith('hapi-file-candidate:')
                ? imageLinkAttr
                : undefined
            const imageSource = element.dataset.hapiMarkdownSrc
            if (imageSource) {
                const alt = serializeMarkdownText(element.dataset.hapiMarkdownAlt ?? '', false)
                const image = `![${alt}](${serializeMarkdownDestination(imageSource)})`
                return imageLink ? `[${image}](${serializeMarkdownDestination(imageLink)})` : image
            }
            const inner = children()
            if (imageLink) return `[${inner}](${serializeMarkdownDestination(imageLink)})`
            const href = element.dataset.hapiMarkdownHref
            if (href?.startsWith('hapi-file:') || href?.startsWith('hapi-file-candidate:')) return inner
            return href ? `[${inner}](${serializeMarkdownDestination(href)})` : inner
        }
        default:
            return children()
    }
}

function serializeCodeSpan(value: string): string {
    const longestRun = Math.max(
        0,
        ...Array.from(value.matchAll(/`+/g), (match) => match[0].length),
    )
    const fence = '`'.repeat(longestRun + 1)
    const needsPadding = value.startsWith('`')
        || value.endsWith('`')
        || (value.startsWith(' ') && value.endsWith(' ') && value.trim().length > 0)
    const padding = needsPadding ? ' ' : ''
    return `${fence}${padding}${value}${padding}${fence}`
}

function getTableCellMarkdown(cell: HTMLTableCellElement): string {
    return Array.from(cell.childNodes, serializeInlineMarkdown)
        .join('')
        .trim()
}

function formatMarkdownTableRow(cells: string[], width: number): string {
    const padded = [...cells, ...Array.from({ length: Math.max(0, width - cells.length) }, () => '')]
    return `| ${padded.map(escapeMarkdownTableCell).join(' | ')} |`
}

function getTableCellAlignment(cell: HTMLTableCellElement | undefined): 'left' | 'center' | 'right' | undefined {
    const alignment = cell?.getAttribute('align') ?? cell?.style.textAlign
    if (alignment === 'left' || alignment === 'center' || alignment === 'right') return alignment
    return undefined
}

function formatMarkdownAlignment(alignment: 'left' | 'center' | 'right' | undefined): string {
    if (alignment === 'left') return ':---'
    if (alignment === 'center') return ':---:'
    if (alignment === 'right') return '---:'
    return '---'
}

export function serializeTableToMarkdown(table: HTMLTableElement): string {
    const rows = Array.from(table.rows).map((row) =>
        Array.from(row.cells).map(getTableCellMarkdown),
    )
    if (rows.length === 0) return ''

    const width = Math.max(...rows.map((row) => row.length), 1)
    const header = rows[0] ?? []
    const headerCells = Array.from(table.tHead?.rows[0]?.cells ?? table.rows[0]?.cells ?? [])
    const separator = Array.from({ length: width }, (_, index) => formatMarkdownAlignment(getTableCellAlignment(headerCells[index])))
    return [
        formatMarkdownTableRow(header, width),
        formatMarkdownTableRow(separator, width),
        ...rows.slice(1).map((row) => formatMarkdownTableRow(row, width)),
    ].join('\n') + '\n'
}

const TABLE_WRAP_PREFERENCE_PREFIX = 'hapi-table-wrap:v1'

function hashTableWrapIdentity(value: string): string {
    let hash = 2166136261
    for (let index = 0; index < value.length; index += 1) {
        hash ^= value.charCodeAt(index)
        hash = Math.imul(hash, 16777619)
    }
    return (hash >>> 0).toString(16).padStart(8, '0')
}

/**
 * Preference key for one rendered table. Hashing only the content would let two
 * identical tables share a setting and would drop the choice as soon as
 * streaming appends a row, so key on a stable position instead: the message
 * anchor (or the Markdown root of a standalone/file preview) plus this table's
 * index inside it. The scope separates sessions and previewed files.
 */
export function getTableWrapKey(table: HTMLTableElement, scope = 'Table'): string {
    const frame = table.closest<HTMLElement>('.aui-md-table-frame')
    if (!frame) return getTableWrapPreferenceKey(table, scope)

    const message = frame.closest<HTMLElement>('[data-hapi-message-role]')
    const messageId = message?.getAttribute('id')
        ?? message?.getAttribute('data-hapi-source-message-ids')
        ?? message?.getAttribute('data-hapi-message-role')
    const container = message ?? frame.closest<HTMLElement>('.aui-md') ?? frame.parentElement
    if (!container) return getTableWrapPreferenceKey(table, scope)

    const frames = Array.from(container.querySelectorAll<HTMLElement>('.aui-md-table-frame'))
    const index = frames.indexOf(frame)
    if (index < 0) return getTableWrapPreferenceKey(table, scope)
    const identity = messageId ?? 'standalone'
    return `${TABLE_WRAP_PREFERENCE_PREFIX}:${hashTableWrapIdentity(`${scope}
${identity}
${index}`)}`
}

export function getTableWrapPreferenceKey(table: HTMLTableElement, scope = 'Table'): string {
    const identity = `${scope.trim() || 'Table'}\n${serializeTableToMarkdown(table)}`
    return `${TABLE_WRAP_PREFERENCE_PREFIX}:${hashTableWrapIdentity(identity)}`
}

export function shouldWrapTableByDefault(table: HTMLTableElement, viewer: HTMLElement): boolean {
    const wrappedValue = table.getAttribute('data-hapi-table-wrap')
    if (wrappedValue === null) return table.scrollWidth > viewer.clientWidth + 1

    table.removeAttribute('data-hapi-table-wrap')
    try {
        return table.scrollWidth > viewer.clientWidth + 1
    } finally {
        table.setAttribute('data-hapi-table-wrap', wrappedValue)
    }
}

function readTableWrapPreference(key: string | undefined): boolean | null {
    if (!key || typeof window === 'undefined') return null
    try {
        const value = window.localStorage.getItem(key)
        if (value === '1') return true
        if (value === '0') return false
    } catch {
        // Private browsing and blocked storage should not affect the viewer.
    }
    return null
}

function writeTableWrapPreference(key: string | undefined, value: boolean): void {
    if (!key || typeof window === 'undefined') return
    try {
        window.localStorage.setItem(key, value ? '1' : '0')
    } catch {
        // Ignore storage quota and privacy-mode failures.
    }
}

export function downloadTableAsCsv(table: HTMLTableElement, filename = 'hapi-table.csv'): void {
    if (typeof document === 'undefined' || typeof URL.createObjectURL !== 'function') return

    const blob = new Blob([serializeTableToCsv(table)], { type: 'text/csv;charset=utf-8' })
    downloadBlob(blob, filename)
}

function downloadBlob(blob: Blob, filename: string): void {
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = filename
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
    // Match the working session-image download path. Some mobile browsers
    // read a Blob URL asynchronously after click; revoking it immediately
    // makes the download appear to do nothing.
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

const TABLE_IMAGE_STYLE_PROPERTIES = [
    'background-color',
    'border-bottom-color',
    'border-bottom-style',
    'border-bottom-width',
    'border-collapse',
    'border-left-color',
    'border-left-style',
    'border-left-width',
    'border-right-color',
    'border-right-style',
    'border-right-width',
    'border-spacing',
    'border-top-color',
    'border-top-style',
    'border-top-width',
    'box-sizing',
    'color',
    'font-family',
    'font-size',
    'font-style',
    'font-weight',
    'letter-spacing',
    'line-height',
    'overflow-wrap',
    'padding-bottom',
    'padding-left',
    'padding-right',
    'padding-top',
    'text-align',
    'text-decoration',
    'text-transform',
    'vertical-align',
    'white-space',
    'word-break',
] as const

function copyTableImageStyles(source: HTMLTableElement, clone: HTMLTableElement): void {
    const sourceElements = [source, ...Array.from(source.querySelectorAll('*'))]
    const cloneElements = [clone, ...Array.from(clone.querySelectorAll('*'))]

    sourceElements.forEach((sourceElement, index) => {
        const cloneElement = cloneElements[index]
        if (!cloneElement) return
        const cloneStyle = (cloneElement as Element & { style?: CSSStyleDeclaration }).style
        if (!cloneStyle) return
        const computedStyle = getComputedStyle(sourceElement)
        for (const property of TABLE_IMAGE_STYLE_PROPERTIES) {
            cloneStyle.setProperty(property, computedStyle.getPropertyValue(property), 'important')
        }
    })
}

function getTableColumnWidths(table: HTMLTableElement): number[] {
    const widths: number[] = []
    for (const row of Array.from(table.rows)) {
        let columnIndex = 0
        for (const cell of Array.from(row.cells)) {
            const span = Math.max(1, cell.colSpan || 1)
            const cellWidth = cell.getBoundingClientRect().width
            if (cellWidth > 0 && Number.isFinite(cellWidth)) {
                const columnWidth = cellWidth / span
                for (let offset = 0; offset < span; offset += 1) {
                    const index = columnIndex + offset
                    widths[index] = Math.max(widths[index] ?? 0, columnWidth)
                }
            }
            columnIndex += span
        }
    }
    return widths
}

function applyTableImageColumnWidths(table: HTMLTableElement, clone: HTMLTableElement, tableWidth: number): void {
    const measuredWidths = getTableColumnWidths(table)
    const totalMeasuredWidth = measuredWidths.reduce((total, width) => total + width, 0)
    if (measuredWidths.length === 0 || totalMeasuredWidth <= 0) return

    const widthScale = tableWidth / totalMeasuredWidth
    const colgroup = document.createElement('colgroup')
    for (const measuredWidth of measuredWidths) {
        const col = document.createElement('col')
        col.style.width = `${measuredWidth * widthScale}px`
        colgroup.appendChild(col)
    }
    clone.querySelectorAll(':scope > colgroup').forEach((existing) => existing.remove())
    clone.insertBefore(colgroup, clone.firstChild)
    clone.style.setProperty('table-layout', 'fixed', 'important')
}

function isTransparentColor(value: string): boolean {
    return value === '' || value === 'transparent' || /rgba\([^)]*,\s*0\s*\)$/i.test(value)
}

function getTableHeaderBackground(table: HTMLTableElement): string | null {
    const head = table.tHead
    if (!head) return null
    const computedBackground = getComputedStyle(head).backgroundColor
    if (!isTransparentColor(computedBackground)) return computedBackground

    let element: Element | null = head
    while (element) {
        const value = getComputedStyle(element).getPropertyValue('--app-md-table-head-bg').trim()
        if (value) return value
        element = element.parentElement
    }
    return getComputedStyle(document.documentElement).getPropertyValue('--app-md-table-head-bg').trim() || null
}

function applyTableImageHeaderBackground(table: HTMLTableElement, clone: HTMLTableElement): void {
    const background = getTableHeaderBackground(table)
    const cloneHead = clone.tHead
    if (!background || !cloneHead) return

    cloneHead.style.setProperty('background-color', background, 'important')
    cloneHead.querySelectorAll(':is(th, td)').forEach((cell) => {
        if (!(cell instanceof HTMLElement)) return
        if (!isTransparentColor(cell.style.getPropertyValue('background-color'))) return
        cell.style.setProperty('background-color', background, 'important')
    })
}

function createStaticTableImageClone(
    table: HTMLTableElement,
    tableWidth: number,
    tableHeight: number,
): {
    table: HTMLTableElement
    wrapper: HTMLElement
    cleanup: () => void
} {
    const wrapper = document.createElement('div')
    wrapper.dataset.hapiTableImageRender = 'true'
    Object.assign(wrapper.style, {
        position: 'fixed',
        left: '-100000px',
        top: '0',
        width: `${tableWidth}px`,
        maxWidth: 'none',
        height: 'auto',
        overflow: 'visible',
        pointerEvents: 'none',
    })

    const clone = table.cloneNode(true) as HTMLTableElement
    clone.style.setProperty('width', `${tableWidth}px`, 'important')
    clone.style.setProperty('min-width', `${tableWidth}px`, 'important')
    clone.style.setProperty('height', `${tableHeight}px`, 'important')
    copyTableImageStyles(table, clone)
    applyTableImageColumnWidths(table, clone, tableWidth)
    applyTableImageHeaderBackground(table, clone)
    // Only the sticky header cells are reset: KaTeX and other inline layout
    // depend on their own relative/absolute positioning inside the header.
    const sourceHeaderElements = Array.from(table.querySelectorAll('thead, thead *'))
    const cloneHeaderElements = Array.from(clone.querySelectorAll('thead, thead *'))
    sourceHeaderElements.forEach((sourceElement, index) => {
        if (getComputedStyle(sourceElement).position !== 'sticky') return
        const cloneElement = cloneHeaderElements[index]
        if (!(cloneElement instanceof HTMLElement)) return
        cloneElement.style.setProperty('position', 'static', 'important')
        cloneElement.style.removeProperty('top')
        cloneElement.style.removeProperty('z-index')
    })

    wrapper.appendChild(clone)
    document.body.appendChild(wrapper)
    return {
        table: clone,
        wrapper,
        cleanup: () => wrapper.remove(),
    }
}

export const MAX_TABLE_EXPORT_PIXELS = 36_000_000
export const MAX_TABLE_EXPORT_TILE_PIXELS = 12_000_000
export const MAX_TABLE_EXPORT_DIMENSION = 16_384
/**
 * The stitched export is a single canvas, so it must fit the browser's canvas
 * area limit even when each tile fits its own budget. Older iOS WebKit builds
 * refuse canvases above 4096 x 4096 pixels.
 */
export const MAX_TABLE_EXPORT_CANVAS_PIXELS = 4_096 * 4_096

/**
 * Largest scale whose output canvas fits `MAX_TABLE_EXPORT_CANVAS_PIXELS`.
 * `getTableExportCanvasSize` floors both edges, so the guarantee holds for any
 * positive scale at or below this value without iterative shrinking.
 */
export function getTableExportCanvasScale(tableWidth: number, tableHeight: number): number {
    const area = Math.max(1, tableWidth) * Math.max(1, tableHeight)
    return Math.sqrt(MAX_TABLE_EXPORT_CANVAS_PIXELS / area)
}

/**
 * Output canvas size for a scale. Both edges floor, so the area can never
 * exceed `MAX_TABLE_EXPORT_CANVAS_PIXELS` for a scale the budget produced.
 */
export function getTableExportCanvasSize(
    tableWidth: number,
    tableHeight: number,
    scale: number,
): { width: number; height: number } {
    return {
        width: Math.max(1, Math.floor(tableWidth * scale)),
        height: Math.max(1, Math.floor(tableHeight * scale)),
    }
}

export function getTableExportScale(
    tableWidth: number,
    tableHeight: number,
    devicePixelRatio = typeof window === 'undefined' ? 1 : window.devicePixelRatio,
): number {
    const area = Math.max(1, tableWidth) * Math.max(1, tableHeight)
    const dimensionScale = MAX_TABLE_EXPORT_DIMENSION / Math.max(tableWidth, tableHeight)
    return Math.min(
        devicePixelRatio || 1,
        2,
        Math.sqrt(MAX_TABLE_EXPORT_PIXELS / area),
        dimensionScale,
        getTableExportCanvasScale(tableWidth, tableHeight),
    )
}

export function getTableExportTileHeight(tableWidth: number, scale: number): number {
    return Math.max(1, Math.floor(
        MAX_TABLE_EXPORT_TILE_PIXELS / Math.max(1, tableWidth * scale * scale),
    ))
}

export type TableExportTile = {
    top: number
    height: number
}

/**
 * Split the export into vertical tiles that each rasterize to at least one
 * device pixel. html2canvas floors each tile to whole device pixels, so a
 * sub-pixel tail (for example 1 CSS px at scale 0.6) becomes a zero-height
 * canvas: the last band of the export stays blank and drawImage fails on the
 * empty source. Fold that tail into the previous tile instead.
 */
export function getTableExportTiles(tableWidth: number, tableHeight: number, scale: number): TableExportTile[] {
    const tileHeight = getTableExportTileHeight(tableWidth, scale)
    const safeScale = scale > 0 ? scale : 1
    const tiles: TableExportTile[] = []
    let top = 0
    while (top < tableHeight) {
        let height = Math.min(tileHeight, tableHeight - top)
        const remaining = tableHeight - (top + height)
        if (remaining > 0 && Math.floor(remaining * safeScale) < 1) {
            height = tableHeight - top
        }
        tiles.push({ top, height })
        top += height
    }
    return tiles
}

export function getTableExportHeight(table: HTMLTableElement): number {
    const tableRect = table.getBoundingClientRect()
    const fallbackHeight = Math.max(table.scrollHeight, Math.ceil(tableRect.height), 1)
    const rowBottoms = Array.from(table.rows)
        .map((row) => row.getBoundingClientRect())
        .filter((rowRect) => rowRect.height > 0 && Number.isFinite(rowRect.bottom))
        .map((rowRect) => rowRect.bottom - tableRect.top)
    if (rowBottoms.length === 0) return fallbackHeight

    const contentHeight = Math.ceil(Math.max(...rowBottoms))
    return contentHeight > 0 ? Math.min(fallbackHeight, contentHeight) : fallbackHeight
}

function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
    return new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png')).then((blob) => {
        if (!blob) throw new Error('Failed to encode table image')
        return blob
    })
}

export async function renderTableAsImage(
    table: HTMLTableElement,
    report?: (result: TableExportReport) => void,
): Promise<Blob> {
    if (typeof document === 'undefined') throw new Error('Cannot render a table outside the browser')

    const tableRect = table.getBoundingClientRect()
    const tableWidth = Math.max(table.scrollWidth, Math.ceil(tableRect.width), 1)
    const tableHeight = getTableExportHeight(table)
    let backgroundColor: string | null = null
    // The inline scroll surface, rather than the table itself, paints the
    // body color. Resolve that surface before cloning the table offscreen.
    for (let surface: HTMLElement | null = table; surface; surface = surface.parentElement) {
        const color = getComputedStyle(surface).backgroundColor
        if (!isTransparentColor(color)) {
            backgroundColor = color
            break
        }
    }
    if (backgroundColor === null) {
        const bodyColor = getComputedStyle(document.body).backgroundColor
        if (!isTransparentColor(bodyColor)) backgroundColor = bodyColor
    }
    const scale = getTableExportScale(tableWidth, tableHeight)
    const rasterPixels = tableWidth * tableHeight * scale * scale
    const renderOptions = {
        backgroundColor,
        foreignObjectRendering: false,
        logging: false,
        scale,
        useCORS: true,
        windowWidth: Math.max(document.documentElement.clientWidth, tableWidth),
        windowHeight: Math.max(document.documentElement.clientHeight, tableHeight),
    }

    // Capture the clicked view before any yield: the user can close or reflow
    // the table while fonts load or the renderer chunk arrives.
    const imageTable = createStaticTableImageClone(table, tableWidth, tableHeight)
    const viewportHeight = document.documentElement.clientHeight
    const imageReport = reportTableExportImages(imageTable.table, report)
    try {
        // Webfonts (KaTeX included) must be applied before rasterizing, or the
        // clone paints fallback glyphs with a different line box.
        await (document.fonts?.ready ?? Promise.resolve()).catch(() => undefined)
        const { default: html2canvas } = await import('html2canvas-pro')
        if (rasterPixels <= MAX_TABLE_EXPORT_TILE_PIXELS) {
            const canvas = await html2canvas(imageTable.table, {
                ...renderOptions,
                width: tableWidth,
                height: tableHeight,
            })
            await imageReport
            return canvasToPngBlob(canvas)
        }

        const outputCanvas = document.createElement('canvas')
        const outputSize = getTableExportCanvasSize(tableWidth, tableHeight, scale)
        outputCanvas.width = outputSize.width
        outputCanvas.height = outputSize.height
        const outputContext = outputCanvas.getContext('2d')
        if (!outputContext) throw new Error('Failed to create table image canvas')

        const tiles = getTableExportTiles(tableWidth, tableHeight, scale)
        imageTable.wrapper.style.overflow = 'hidden'
        for (const { top: tileTop, height: currentTileHeight } of tiles) {
            imageTable.wrapper.style.height = `${currentTileHeight}px`
            imageTable.table.style.setProperty('transform', `translateY(-${tileTop}px)`, 'important')
            const tileCanvas = await html2canvas(imageTable.wrapper, {
                ...renderOptions,
                width: tableWidth,
                height: currentTileHeight,
                windowHeight: Math.max(viewportHeight, currentTileHeight),
            })
            // Floor both edges so consecutive tiles share the exact seam pixel
            // and the final band still ends on the floored canvas height.
            const destinationTop = Math.min(outputCanvas.height - 1, Math.floor(tileTop * scale))
            const destinationBottom = tileTop + currentTileHeight >= tableHeight
                ? outputCanvas.height
                : Math.max(destinationTop + 1, Math.floor((tileTop + currentTileHeight) * scale))
            outputContext.drawImage(
                tileCanvas,
                0,
                0,
                tileCanvas.width,
                tileCanvas.height,
                0,
                destinationTop,
                outputCanvas.width,
                Math.max(1, destinationBottom - destinationTop),
            )
        }
        await imageReport
        return canvasToPngBlob(outputCanvas)
    } finally {
        imageTable.cleanup()
    }
}

export type TableExportReport = {
    /** Images the export could not load, so the PNG omits them. */
    failedImages: number
}

const EXPORT_IMAGE_PROBE_TIMEOUT_MS = 2_000

/**
 * Count images the export cannot draw. The rasterizer reloads each image with
 * CORS enabled, so mirror that here on the export snapshot instead of probing
 * the rendered thumbnails: a thumbnail loaded without a `crossorigin`
 * attribute taints a probe canvas even when its server allows anonymous CORS.
 */
async function reportTableExportImages(
    clone: HTMLTableElement,
    report?: (result: TableExportReport) => void,
): Promise<void> {
    if (!report) return
    // `img.src` is the URL the browser resolved and the rasterizer reloads,
    // including the document protocol for protocol-relative sources.
    const sources = Array.from(clone.querySelectorAll('img'))
        .map((image) => image.src)
        .filter((source) => /^https?:/i.test(source))
    if (sources.length === 0) {
        report({ failedImages: 0 })
        return
    }

    let failedImages = 0
    await Promise.all(sources.map((source) => new Promise<void>((resolve) => {
        const probe = new Image()
        probe.crossOrigin = 'anonymous'
        probe.referrerPolicy = 'no-referrer'
        const finish = () => resolve()
        probe.onload = finish
        probe.onerror = () => {
            failedImages += 1
            finish()
        }
        probe.src = source
        window.setTimeout(finish, EXPORT_IMAGE_PROBE_TIMEOUT_MS)
    })))
    report({ failedImages })
}

export async function saveTableAsImage(table: HTMLTableElement, filename = getShareImageFileName('Table', 'table')): Promise<void> {
    const blob = await renderTableAsImage(table)
    await downloadBlob(blob, filename)
}

function writeTableImageToClipboard(
    mimeType: string,
    image: Blob | PromiseLike<Blob>,
): Promise<void> {
    try {
        const ClipboardItemCtor = window.ClipboardItem
        if (!navigator.clipboard?.write || !ClipboardItemCtor) {
            throw new Error('Image clipboard is not supported in this browser')
        }
        return Promise.resolve(navigator.clipboard.write([
            new ClipboardItemCtor({ [mimeType]: image }),
        ]))
    } catch (error) {
        if (!(image instanceof Blob)) {
            void Promise.resolve(image).catch(() => undefined)
        }
        return Promise.reject(error)
    }
}

export function copyTableImageToClipboard(blob: Blob): Promise<void> {
    return writeTableImageToClipboard(blob.type, blob)
}

export function copyTableImagePromiseToClipboard(imagePromise: Promise<Blob>): Promise<void> {
    return writeTableImageToClipboard('image/png', imagePromise)
}

/**
 * Mobile browsers generally only honor orientation locks from fullscreen.
 * Keep this best-effort so unsupported browsers still get the full table view.
 */
export async function enterMobileTableViewer(isViewerOpen?: () => boolean): Promise<boolean> {
    if (typeof document === 'undefined') return false

    let enteredFullscreen = false
    const root = document.documentElement
    if (!document.fullscreenElement && typeof root.requestFullscreen === 'function') {
        try {
            await root.requestFullscreen()
            enteredFullscreen = true
        } catch {
            // Fullscreen can be denied by browser policy; keep the viewer usable.
        }
    }

    const orientation = typeof window !== 'undefined'
        ? window.screen.orientation as unknown as TableOrientationApi | undefined
        : undefined
    if (orientation && typeof orientation.lock === 'function') {
        try {
            void orientation.lock('landscape').then(() => {
                const viewerStillOpen = isViewerOpen?.() ?? false
                if (enteredFullscreen && !document.fullscreenElement && !viewerStillOpen) {
                    try {
                        orientation.unlock?.()
                    } catch {
                        // Ignore browsers that reject unlock after an interrupted rotation.
                    }
                }
            }).catch(() => undefined)
        } catch {
            // Orientation lock is unavailable on some browsers and iOS versions.
        }
    }

    return enteredFullscreen
}

export function leaveMobileTableViewer(enteredFullscreen: boolean): void {
    if (typeof window !== 'undefined') {
        const orientation = window.screen.orientation as unknown as TableOrientationApi | undefined
        if (orientation && typeof orientation.unlock === 'function') {
            try {
                orientation.unlock()
            } catch {
                // Ignore browsers that reject unlock after an interrupted rotation.
            }
        }
    }

    if (enteredFullscreen && typeof document !== 'undefined' && typeof document.exitFullscreen === 'function') {
        void document.exitFullscreen().catch(() => {
            // The user may already have exited browser fullscreen manually.
        })
    }
}

function TableViewer(props: {
    open: boolean
    onClose: () => void
    tableProps: TableProps
    tableRef: RefObject<HTMLTableElement | null>
    imageTitle: string
    tableWrapPreferenceKey?: string
    openerRef?: RefObject<HTMLButtonElement | null>
    previewClonedImages?: boolean
}) {
    const { t } = useTranslation()
    const { className, children, ...rest } = props.tableProps
    const { copied, copy, markCopied } = useCopyToClipboard()
    const [imageAction, setImageAction] = useState<'copy' | 'download' | null>(null)
    const [imageError, setImageError] = useState(false)
    const [imageWarning, setImageWarning] = useState(false)
    const [wrapEnabled, setWrapEnabled] = useState(false)
    const [toolbarVisible, setToolbarVisible] = useState(true)
    const viewerRef = useRef<HTMLDivElement>(null)
    const toolbarRef = useRef<HTMLDivElement>(null)
    const lastScrollTopRef = useRef(0)
    const reverseScrollDistanceRef = useRef(0)
    const toolbarVisibleRef = useRef(true)
    const explicitWrapRef = useRef(false)
    const isMobileViewer = isMobileTableViewerDevice()
    const [imagePreview, setImagePreview] = useState<{ src: string; label: string; width: number; height: number } | null>(null)
    const openClonedImage = (event: MouseEvent<HTMLDivElement>) => {
        if (!(event.target instanceof Element)) return
        const trigger = event.target.closest<HTMLButtonElement>('[data-image-preview-trigger]:not(:disabled)')
        const image = trigger?.querySelector('img')
        if (!image) return
        event.preventDefault()
        event.stopPropagation()
        setImagePreview({
            src: image.currentSrc || image.src,
            label: image.alt || trigger?.dataset.imagePreviewLabel || 'Image preview',
            width: image.naturalWidth || image.width,
            height: image.naturalHeight || image.height
        })
    }

    const setToolbarState = useCallback((visible: boolean) => {
        if (toolbarVisibleRef.current === visible) return
        toolbarVisibleRef.current = visible
        setToolbarVisible(visible)
    }, [])

    const handleViewerScroll = useCallback(() => {
        const viewer = viewerRef.current
        if (!viewer) return

        const scrollTop = viewer.scrollTop
        const previousScrollTop = lastScrollTopRef.current
        lastScrollTopRef.current = scrollTop
        const delta = scrollTop - previousScrollTop

        if (scrollTop <= 0) {
            reverseScrollDistanceRef.current = 0
            setToolbarState(true)
        } else if (delta > 0) {
            reverseScrollDistanceRef.current = 0
            const toolbarHeight = toolbarRef.current?.getBoundingClientRect().height ?? 0
            const distanceToBottom = Math.max(0, viewer.scrollHeight - viewer.clientHeight - scrollTop)
            setToolbarState(toolbarHeight > 0 && distanceToBottom < toolbarHeight)
        } else if (delta < 0 && !toolbarVisibleRef.current) {
            reverseScrollDistanceRef.current += -delta
            const distanceToBottom = Math.max(0, viewer.scrollHeight - viewer.clientHeight - scrollTop)
            if (reverseScrollDistanceRef.current >= 12 && distanceToBottom > 8) {
                reverseScrollDistanceRef.current = 0
                setToolbarState(true)
            }
        } else if (delta >= 0) {
            reverseScrollDistanceRef.current = 0
        }
    }, [setToolbarState])

    const setViewerElement = useCallback((viewer: HTMLDivElement | null) => {
        const previousViewer = viewerRef.current
        if (previousViewer) previousViewer.removeEventListener('scroll', handleViewerScroll)

        viewerRef.current = viewer
        if (!viewer) return

        reverseScrollDistanceRef.current = 0
        lastScrollTopRef.current = viewer.scrollTop
        setToolbarState(viewer.scrollTop <= 0)
        viewer.addEventListener('scroll', handleViewerScroll, { passive: true })
    }, [handleViewerScroll, setToolbarState])

    useEffect(() => {
        if (!props.open) {
            lastScrollTopRef.current = 0
            reverseScrollDistanceRef.current = 0
            setToolbarState(true)
        }
    }, [props.open, setToolbarState])

    useEffect(() => () => {
        viewerRef.current?.removeEventListener('scroll', handleViewerScroll)
    }, [handleViewerScroll])

    useEffect(() => {
        if (!props.open) {
            setWrapEnabled(false)
            setImageError(false)
            setImageWarning(false)
        }
    }, [props.open])

    useLayoutEffect(() => {
        if (!props.open) {
            explicitWrapRef.current = false
            return undefined
        }

        const storedPreference = readTableWrapPreference(props.tableWrapPreferenceKey)
        explicitWrapRef.current = storedPreference !== null
        if (storedPreference !== null) {
            setWrapEnabled(storedPreference)
            return undefined
        }

        const measureOverflow = () => {
            if (explicitWrapRef.current) return
            const viewer = viewerRef.current
            const table = props.tableRef.current
            if (!viewer || !table) return
            const shouldWrap = shouldWrapTableByDefault(table, viewer)
            setWrapEnabled(shouldWrap)
        }

        let observer: ResizeObserver | undefined
        const frame = window.requestAnimationFrame(() => {
            measureOverflow()
            const viewer = viewerRef.current
            if (viewer && typeof ResizeObserver !== 'undefined') {
                observer = new ResizeObserver(measureOverflow)
                observer.observe(viewer)
            }
        })
        window.addEventListener('resize', measureOverflow)
        return () => {
            window.cancelAnimationFrame(frame)
            observer?.disconnect()
            window.removeEventListener('resize', measureOverflow)
        }
    }, [props.open, props.tableRef, props.tableWrapPreferenceKey])

    const handleWrapToggle = useCallback(() => {
        const nextValue = !wrapEnabled
        explicitWrapRef.current = true
        setWrapEnabled(nextValue)
        writeTableWrapPreference(props.tableWrapPreferenceKey, nextValue)
    }, [props.tableWrapPreferenceKey, wrapEnabled])

    const handleDownload = useCallback(() => {
        if (props.tableRef.current) {
            downloadTableAsCsv(props.tableRef.current, getShareTableFileName(props.imageTitle, 'csv'))
        }
    }, [props.imageTitle, props.tableRef])

    const handleCopyMarkdown = useCallback(() => {
        if (props.tableRef.current) {
            void copy(serializeTableToMarkdown(props.tableRef.current))
        }
    }, [copy, props.tableRef])

    const getPreparedImage = useCallback((
        table: HTMLTableElement,
        onReport?: (result: TableExportReport) => void,
    ): Promise<Blob> => {
        return renderTableAsImage(table, onReport)
    }, [])

    const handleSaveImage = useCallback(() => {
        const table = props.tableRef.current
        if (!table || imageAction) return

        setImageError(false)
        setImageWarning(false)
        setImageAction('download')
        const filename = getShareImageFileName(props.imageTitle, 'table')
        // Each action owns its report: an abandoned export cannot overwrite it.
        const action: { report?: TableExportReport } = {}
        void getPreparedImage(table, (result) => {
            action.report = result
        })
            .then((blob) => {
                downloadBlob(blob, filename)
                setImageWarning((action.report?.failedImages ?? 0) > 0)
            })
            .catch(() => setImageError(true))
            .finally(() => setImageAction(null))
    }, [getPreparedImage, imageAction, props.imageTitle, props.tableRef])

    const handleCopyImage = useCallback(() => {
        const table = props.tableRef.current
        if (!table || imageAction) return

        setImageError(false)
        setImageWarning(false)
        setImageAction('copy')
        const action: { report?: TableExportReport } = {}
        const imagePromise = getPreparedImage(table, (result) => {
            action.report = result
        })
        void copyTableImagePromiseToClipboard(imagePromise)
            .then(() => {
                markCopied()
                setImageWarning((action.report?.failedImages ?? 0) > 0)
            })
            .catch(() => setImageError(true))
            .finally(() => setImageAction(null))
    }, [getPreparedImage, imageAction, markCopied, props.tableRef])

    const viewerTitle = props.imageTitle.trim() || t('table.viewerTitle')

    return (
        <DialogPrimitive.Root
            open={props.open}
            onOpenChange={(nextOpen) => {
                if (!nextOpen) props.onClose()
            }}
        >
            <DialogPrimitive.Portal>
                <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-[var(--app-bg)]" />
                <DialogPrimitive.Content
                    aria-label={viewerTitle}
                    onCloseAutoFocus={(event) => {
                        const opener = props.openerRef?.current
                        if (!opener?.isConnected) return
                        event.preventDefault()
                        opener.focus({ preventScroll: true })
                    }}
                    className="fixed inset-0 z-50 flex h-[100dvh] w-screen flex-col bg-[var(--app-bg)] p-0 outline-none"
                >
                    {imageAction ? (
                        <div
                            data-hapi-table-save-status="true"
                            data-hapi-table-save-status-action={imageAction}
                            role="status"
                            aria-live="polite"
                            className={cn(
                                'pointer-events-none absolute left-1/2 top-3 z-20 flex -translate-x-1/2 items-center gap-1.5 rounded-full px-2.5 py-1 text-xs',
                                imageAction === 'copy'
                                    ? 'border border-[var(--app-fg)] bg-[var(--app-fg)] text-[var(--app-bg)] shadow-md'
                                    : 'border border-[var(--app-border)] bg-[var(--app-bg)]/90 text-[var(--app-hint)] shadow-sm backdrop-blur',
                            )}
                        >
                            <Spinner size="sm" label={null} className="text-current" />
                            <span>{t(imageAction === 'copy' ? 'table.copyingImage' : 'table.savingImage')}</span>
                        </div>
                    ) : null}
                    {imageError ? (
                        <div
                            role="alert"
                            aria-live="assertive"
                            className="pointer-events-none absolute left-1/2 top-3 z-20 flex -translate-x-1/2 items-center rounded-full border border-[var(--app-border)] bg-[var(--app-subtle-bg)] px-2.5 py-1 text-xs text-[var(--app-fg)] shadow-md"
                        >
                            {t('table.imageActionFailed')}
                        </div>
                    ) : null}
                    {imageWarning ? (
                        <div
                            role="status"
                            aria-live="polite"
                            data-hapi-table-image-warning="true"
                            className="pointer-events-none absolute left-1/2 top-3 z-20 flex -translate-x-1/2 items-center rounded-full border border-[var(--app-border)] bg-[var(--app-subtle-bg)] px-2.5 py-1 text-xs text-[var(--app-fg)] shadow-md"
                        >
                            {t('table.imageSkipped')}
                        </div>
                    ) : null}
                    <DialogPrimitive.Title className="sr-only">
                        {viewerTitle}
                    </DialogPrimitive.Title>
                    <DialogPrimitive.Description className="sr-only">
                        {viewerTitle}
                    </DialogPrimitive.Description>

                    <div
                        ref={toolbarRef}
                        data-hapi-table-viewer-toolbar="true"
                        aria-hidden={!toolbarVisible}
                        className={cn(
                            'flex shrink-0 items-center gap-1 overflow-hidden bg-[var(--app-bg)]/95 backdrop-blur-sm transition-[max-height,opacity,padding,border-color] duration-200',
                            toolbarVisible
                                ? 'max-h-24 px-1.5 py-0 opacity-100'
                                : 'pointer-events-none max-h-0 border-transparent p-0 opacity-0',
                        )}
                    >
                        <button
                            type="button"
                            data-hapi-table-viewer-control="true"
                            tabIndex={toolbarVisible ? 0 : -1}
                            aria-label={t('table.closeFullscreen')}
                            title={t('table.closeFullscreen')}
                            onClick={props.onClose}
                            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-[var(--app-hint)] transition-colors hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]"
                        >
                            <CloseIcon className="h-5 w-5" />
                        </button>
                        <div
                            data-hapi-table-viewer-heading="true"
                            className="min-w-0 flex-1 truncate text-lg font-semibold text-[var(--app-fg)]"
                        >
                            {viewerTitle}
                        </div>
                        <div className="ml-auto flex items-center gap-1">
                            <button
                                type="button"
                                data-hapi-table-viewer-control="true"
                                data-hapi-table-wrap-toggle="true"
                                tabIndex={toolbarVisible ? 0 : -1}
                                aria-label={t(wrapEnabled ? 'table.wrap.disable' : 'table.wrap.enable')}
                                title={t(wrapEnabled ? 'table.wrap.disable' : 'table.wrap.enable')}
                                aria-pressed={wrapEnabled}
                                onClick={handleWrapToggle}
                                className={cn(
                                    'flex h-9 w-9 shrink-0 items-center justify-center rounded-lg transition-colors hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]',
                                    wrapEnabled ? 'text-[var(--app-fg)]' : 'text-[var(--app-hint)]',
                                )}
                            >
                                <WrapIcon className="h-5 w-5" />
                            </button>
                            {isMobileViewer ? (
                                <button
                                    type="button"
                                    data-hapi-table-viewer-control="true"
                                    tabIndex={toolbarVisible ? 0 : -1}
                                    aria-label={copied ? t('table.copiedMarkdown') : t('table.copyMarkdownButton')}
                                    title={copied ? t('table.copiedMarkdown') : t('table.copyMarkdownButton')}
                                    onClick={handleCopyMarkdown}
                                    className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-[var(--app-hint)] transition-colors hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]"
                                >
                                    {copied ? <CheckIcon className="h-5 w-5" /> : <CopyIcon className="h-5 w-5" />}
                                </button>
                            ) : (
                                <TableActionMenu
                                    label={t('table.copy')}
                                    tabIndex={toolbarVisible ? 0 : -1}
                                    items={[
                                        { label: t('table.copyImage'), onSelect: handleCopyImage, disabled: imageAction !== null },
                                        { label: t('table.copyMarkdown'), onSelect: handleCopyMarkdown },
                                    ]}
                                >
                                    {copied ? <CheckIcon className="h-5 w-5" /> : <CopyIcon className="h-5 w-5" />}
                                </TableActionMenu>
                            )}
                            <TableActionMenu
                                label={t('table.download')}
                                tabIndex={toolbarVisible ? 0 : -1}
                                items={[
                                    { label: t('table.downloadPng'), onSelect: handleSaveImage, disabled: imageAction !== null },
                                    { label: t('table.downloadCsv'), onSelect: handleDownload },
                                ]}
                            >
                                <DownloadIcon className="h-5 w-5" />
                            </TableActionMenu>
                        </div>
                    </div>

                    <div
                        ref={setViewerElement}
                        data-hapi-table-viewer="true"
                        onClick={props.previewClonedImages ? openClonedImage : undefined}
                        className={cn(
                            'min-h-0 flex-1 overscroll-contain pb-0 pl-0 pr-0 pt-0',
                            wrapEnabled ? 'overflow-x-hidden overflow-y-auto' : 'overflow-auto',
                        )}
                    >
                        <table
                            {...rest}
                            ref={props.tableRef}
                            data-hapi-table-wrap={wrapEnabled ? 'true' : undefined}
                            className={cn('aui-md-table w-max min-w-full border-collapse text-sm', className)}
                        >
                            {children}
                        </table>
                    </div>
                    {imagePreview ? (
                        <ZoomableLightbox
                            open
                            onClose={() => setImagePreview(null)}
                            title={imagePreview.label}
                            ariaLabel={imagePreview.label}
                            fitContentKey={imagePreview.src}
                            fitContentSize={imagePreview.width > 0 && imagePreview.height > 0
                                ? { width: imagePreview.width, height: imagePreview.height }
                                : null}
                        >
                            <img src={imagePreview.src} alt={imagePreview.label} draggable={false} className="block max-w-none select-none object-contain" />
                        </ZoomableLightbox>
                    ) : null}
                </DialogPrimitive.Content>
            </DialogPrimitive.Portal>
        </DialogPrimitive.Root>
    )
}

/** Reuse the same table viewer for tables rendered inside a share preview. */
export function TableViewerFromElement(props: {
    open: boolean
    onClose: () => void
    table: HTMLTableElement
    imageTitle: string
    openerRef?: RefObject<HTMLButtonElement | null>
}) {
    const tableRef = useRef<HTMLTableElement | null>(null)
    const tableProps: TableProps = {
        className: cn(props.table.getAttribute('class'), 'w-max min-w-full'),
        dangerouslySetInnerHTML: { __html: props.table.innerHTML },
    }

    return (
        <TableViewer
            open={props.open}
            onClose={props.onClose}
            tableProps={tableProps}
            tableRef={tableRef}
            imageTitle={props.imageTitle}
            tableWrapPreferenceKey={props.table.dataset.hapiTableWrapKey
                ?? getTableWrapPreferenceKey(props.table, props.table.dataset.hapiTableWrapScope ?? props.imageTitle)}
            previewClonedImages
            openerRef={props.openerRef}
        />
    )
}

function InlineTableActions(props: {
    tableRef: RefObject<HTMLTableElement | null>
    imageTitle: string
    /**
     * Coarse-pointer devices copy Markdown directly, matching the fullscreen
     * viewer. The header-tap reveal keyed off the phone viewport stays separate
     * so tablets above the phone breakpoint keep their actions visible.
     */
    usesDirectCopy: boolean
    onOpenViewer: (event: MouseEvent<HTMLButtonElement>) => void
}) {
    const { t } = useTranslation()
    const { copied, copy, markCopied } = useCopyToClipboard()
    const [imageAction, setImageAction] = useState<'copy' | 'download' | null>(null)
    const [imageError, setImageError] = useState(false)
    const [imageWarning, setImageWarning] = useState(false)
    const actionRefs = useRef<Record<TableActionName, HTMLElement | null>>({
        copy: null,
        download: null,
        fullscreen: null,
    })
    const surfaceState = useTableActionSurfaces(props.tableRef, actionRefs)
    const getActionRef = useCallback((action: TableActionName) => (element: HTMLElement | null) => {
        actionRefs.current[action] = element
    }, [])

    const handleDownloadCsv = useCallback(() => {
        const table = props.tableRef.current
        if (table) downloadTableAsCsv(table, getShareTableFileName(props.imageTitle, 'csv'))
    }, [props.imageTitle, props.tableRef])

    const handleCopyMarkdown = useCallback(() => {
        const table = props.tableRef.current
        if (table) void copy(serializeTableToMarkdown(table))
    }, [copy, props.tableRef])

    const handleSaveImage = useCallback(() => {
        const table = props.tableRef.current
        if (!table || imageAction) return

        setImageError(false)
        setImageWarning(false)
        setImageAction('download')
        const action: { report?: TableExportReport } = {}
        void renderTableAsImage(table, (result) => {
            action.report = result
        })
            .then((blob) => {
                downloadBlob(blob, getShareImageFileName(props.imageTitle, 'table'))
                setImageWarning((action.report?.failedImages ?? 0) > 0)
            })
            .catch(() => setImageError(true))
            .finally(() => setImageAction(null))
    }, [imageAction, props.imageTitle, props.tableRef])

    const handleCopyImage = useCallback(() => {
        const table = props.tableRef.current
        if (!table || imageAction) return

        setImageError(false)
        setImageWarning(false)
        setImageAction('copy')
        const action: { report?: TableExportReport } = {}
        void copyTableImagePromiseToClipboard(
            renderTableAsImage(table, (result) => {
                action.report = result
            }),
        )
            .then(() => {
                markCopied()
                setImageWarning((action.report?.failedImages ?? 0) > 0)
            })
            .catch(() => setImageError(true))
            .finally(() => setImageAction(null))
    }, [imageAction, markCopied, props.tableRef])

    return (
        <>
            {imageAction ? (
                <div
                    data-hapi-table-image-feedback="true"
                    role="status"
                    aria-live="polite"
                    className="pointer-events-none absolute bottom-full right-0 z-10 mb-1 flex items-center gap-1.5 rounded-full border border-[var(--app-border)] bg-[var(--app-bg)]/95 px-2 py-1 text-xs text-[var(--app-hint)] shadow-sm"
                >
                    <Spinner size="sm" label={null} className="text-current" />
                    <span>{t(imageAction === 'copy' ? 'table.copyingImage' : 'table.savingImage')}</span>
                </div>
            ) : null}
            {imageError ? (
                <div
                    data-hapi-table-image-feedback="true"
                    role="alert"
                    aria-live="assertive"
                    className="pointer-events-none absolute bottom-full right-0 z-10 mb-1 rounded-full border border-[var(--app-border)] bg-[var(--app-subtle-bg)] px-2 py-1 text-xs text-[var(--app-fg)] shadow-sm"
                >
                    {t('table.imageActionFailed')}
                </div>
            ) : null}
            {imageWarning ? (
                <div
                    data-hapi-table-image-feedback="true"
                    data-hapi-table-image-warning="true"
                    role="status"
                    aria-live="polite"
                    className="pointer-events-none absolute bottom-full right-0 z-10 mb-1 rounded-full border border-[var(--app-border)] bg-[var(--app-subtle-bg)] px-2 py-1 text-xs text-[var(--app-fg)] shadow-sm"
                >
                    {t('table.imageSkipped')}
                </div>
            ) : null}
            <div
                data-hapi-share-export-exclude="true"
                data-hapi-table-actions-layout="horizontal"
                className="aui-md-table-actions flex items-center gap-1"
            >
                {props.usesDirectCopy ? (
                    <TableActionButton
                        label={copied ? t('table.copiedMarkdown') : t('table.copyMarkdownButton')}
                        onClick={handleCopyMarkdown}
                        action="copy"
                        actionRef={getActionRef('copy')}
                        surface={surfaceState.copy}
                    >
                        {copied ? <CheckIcon className="h-4 w-4" /> : <CopyIcon className="h-4 w-4" />}
                    </TableActionButton>
                ) : (
                    <TableActionMenu
                        label={t('table.copy')}
                        compact
                        action="copy"
                        actionRef={getActionRef('copy')}
                        surface={surfaceState.copy}
                        items={[
                            { label: t('table.copyImage'), onSelect: handleCopyImage, disabled: imageAction !== null },
                            { label: t('table.copyMarkdown'), onSelect: handleCopyMarkdown },
                        ]}
                    >
                        {copied ? <CheckIcon className="h-4 w-4" /> : <CopyIcon className="h-4 w-4" />}
                    </TableActionMenu>
                )}
                <TableActionMenu
                    label={t('table.download')}
                    compact
                    action="download"
                    actionRef={getActionRef('download')}
                    surface={surfaceState.download}
                    items={[
                        { label: t('table.downloadPng'), onSelect: handleSaveImage, disabled: imageAction !== null },
                        { label: t('table.downloadCsv'), onSelect: handleDownloadCsv },
                    ]}
                >
                    <DownloadIcon className="h-4 w-4" />
                </TableActionMenu>
                <TableActionButton
                    label={t('table.openFullscreen')}
                    onClick={props.onOpenViewer}
                    variant="ghost"
                    openFullscreen
                    action="fullscreen"
                    actionRef={getActionRef('fullscreen')}
                    surface={surfaceState.fullscreen}
                >
                    <ExpandIcon className="h-4 w-4" />
                </TableActionButton>
            </div>
        </>
    )
}

export function MarkdownTable(props: TableProps) {
    const { t } = useTranslation()
    const chatContext = useOptionalHappyChatContext()
    const { className, children, ...rest } = props
    const inlineTableRef = useRef<HTMLTableElement>(null)
    const viewerTableRef = useRef<HTMLTableElement>(null)
    const tableWrapPreferenceKeyRef = useRef<string | undefined>(undefined)
    const [viewerOpen, setViewerOpen] = useState(false)
    const [mobileActionsVisible, setMobileActionsVisible] = useState(false)
    const openRef = useRef(false)
    const mobileViewerRef = useRef(false)
    const enteredFullscreenRef = useRef(false)
    const imageTitle = chatContext?.sessionTitle?.trim() || t('table.viewerTitle')
    // Key wrapping per surface: chat session, previewed file, or the bare title.
    const fileBase = useContext(MarkdownFileBaseContext)
    const surfaceScope = chatContext?.sessionId
        ?? (fileBase ? `${fileBase.sessionId}:${fileBase.filePath}` : imageTitle)
    const tableWrapScope = hashTableWrapIdentity(surfaceScope)
    const isMobileInlineTable = isMobileTableViewerViewport()
    // The copy control follows the device, not the viewport: a coarse-pointer
    // tablet above the phone breakpoint gets the same direct copy as the viewer.
    const usesDirectCopy = isMobileTableViewerDevice()

    // Stamp the stable key on the table so the viewer and the Share Turn clone
    // reuse it after streaming replaces the element or the snapshot drops ids.
    useLayoutEffect(() => {
        const table = inlineTableRef.current
        if (!table) return
        table.dataset.hapiTableWrapKey = getTableWrapKey(table, tableWrapScope)
    }, [tableWrapScope])

    const closeViewer = useCallback(() => {
        openRef.current = false
        setViewerOpen(false)

        if (mobileViewerRef.current) {
            mobileViewerRef.current = false
            const enteredFullscreen = enteredFullscreenRef.current
            enteredFullscreenRef.current = false
            leaveMobileTableViewer(enteredFullscreen)
        }
    }, [])

    const openerRef = useRef<HTMLButtonElement | null>(null)
    const openViewer = useCallback((event: MouseEvent<HTMLButtonElement>) => {
        openerRef.current = event.currentTarget
        openRef.current = true
        const table = inlineTableRef.current
        tableWrapPreferenceKeyRef.current = table
            ? table.dataset.hapiTableWrapKey ?? getTableWrapPreferenceKey(table, tableWrapScope)
            : undefined
        setViewerOpen(true)

        const isMobile = isMobileTableViewerDevice()
        mobileViewerRef.current = isMobile
        if (!isMobile) return

        void enterMobileTableViewer(() => openRef.current).then((enteredFullscreen) => {
            if (!openRef.current) {
                leaveMobileTableViewer(enteredFullscreen)
                return
            }
            enteredFullscreenRef.current = enteredFullscreen
        })
    }, [tableWrapScope])

    useEffect(() => {
        if (typeof document === 'undefined') return undefined

        const handleFullscreenChange = () => {
            if (!openRef.current || !mobileViewerRef.current || !enteredFullscreenRef.current) return
            if (document.fullscreenElement) return

            leaveMobileTableViewer(false)
            enteredFullscreenRef.current = false
            mobileViewerRef.current = false
            openRef.current = false
            setViewerOpen(false)
        }

        document.addEventListener('fullscreenchange', handleFullscreenChange)
        return () => document.removeEventListener('fullscreenchange', handleFullscreenChange)
    }, [])

    useEffect(() => () => {
        const wasMobile = mobileViewerRef.current
        const enteredFullscreen = enteredFullscreenRef.current
        openRef.current = false
        mobileViewerRef.current = false
        enteredFullscreenRef.current = false
        if (wasMobile) leaveMobileTableViewer(enteredFullscreen)
    }, [])

    const tableProps = { ...rest, className, children }

    return (
        <>
            <div
                className="aui-md-table-shell aui-md-table-wrapper aui-md-table-frame relative my-3 max-w-full"
                aria-hidden={viewerOpen || undefined}
            >
                <div className="aui-md-table-scroll max-w-full overflow-x-auto rounded-xl bg-[var(--app-md-table-bg)]">
                    <table
                        {...rest}
                        ref={inlineTableRef}
                        data-hapi-table-wrap-scope={tableWrapScope}
                        onClick={(event) => {
                            if (!isMobileInlineTable) return
                            const target = event.target
                            if (target instanceof Element && target.closest('thead')) {
                                setMobileActionsVisible((visible) => !visible)
                            }
                        }}
                        className={cn('aui-md-table w-full border-collapse text-sm', className)}
                    >
                        {children}
                    </table>
                </div>
                {isMobileInlineTable ? (
                    // Phone layouts unmount the actions until the header is
                    // tapped; keyboard users need a focusable way in, so keep a
                    // labeled control at the same corner (visible on focus only).
                    <button
                        type="button"
                        data-hapi-table-actions-reveal="true"
                        data-hapi-share-export-exclude="true"
                        aria-label={t(mobileActionsVisible ? 'table.actions.hide' : 'table.actions.reveal')}
                        aria-expanded={mobileActionsVisible}
                        // Keyboard only: pointer events stay off so a header link
                        // scrolled under this corner keeps receiving taps.
                        tabIndex={0}
                        onClick={(event) => {
                            event.stopPropagation()
                            setMobileActionsVisible((visible) => !visible)
                        }}
                        className="pointer-events-none absolute right-1 top-0.5 flex h-7 w-7 items-center justify-center rounded-md text-[var(--app-hint)] opacity-0 transition-opacity focus:outline-none focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-[var(--app-link)]"
                    >
                        <ExpandIcon className="h-4 w-4" />
                    </button>
                ) : null}
                {!isMobileInlineTable || mobileActionsVisible ? (
                    <InlineTableActions
                        tableRef={inlineTableRef}
                        imageTitle={imageTitle}
                        usesDirectCopy={usesDirectCopy}
                        onOpenViewer={openViewer}
                    />
                ) : null}
            </div>

            <TableViewer
                open={viewerOpen}
                onClose={closeViewer}
                tableProps={tableProps}
                tableRef={viewerTableRef}
                imageTitle={imageTitle}
                tableWrapPreferenceKey={tableWrapPreferenceKeyRef.current}
                openerRef={openerRef}
            />
        </>
    )
}
