import {
    forwardRef,
    useCallback,
    useEffect,
    useImperativeHandle,
    useLayoutEffect,
    useRef,
    useState,
    type ClipboardEvent as ReactClipboardEvent,
    type DragEvent as ReactDragEvent,
    type FocusEvent as ReactFocusEvent,
    type FormEvent as ReactFormEvent,
    type KeyboardEvent as ReactKeyboardEvent,
    type PointerEvent as ReactPointerEvent,
} from 'react'
import { createPortal } from 'react-dom'
import {
    COMPOSER_MENTION_MIRROR_CHAR,
    coalesceComposerSegments,
    deleteBackwardInComposerSegments,
    insertPlainTextInComposerSegments,
    insertSegmentsInComposerSegments,
    insertSessionMentionInComposerSegments,
    mirrorComposerSegments,
    parseComposerSegments,
    serializeComposerSegments,
    serializeComposerSelection,
    type ComposerSegment,
    type ComposerSelection,
} from '@/lib/composerSegments'
import {
    formatSessionMentionTooltip,
    SESSION_MENTION_DRAG_MIME,
    type SessionMentionTooltipModel,
} from '@/lib/sessionReference'
import { SessionRowSummary } from '@/components/SessionRowSummary'
import { isLongMessage, type LongPaste } from '@/lib/longMessage'
import type { SessionSummary } from '@/types/api'

export type RichComposerInputHandle = {
    focus: () => void
    /**
     * Re-read the contenteditable → serialize session chips to
     * `[title](/sessions/<id>)` and push into composer state. Call before
     * send so the agent prompt never gets chip-visible `@title` alone.
     */
    flushSerializedText: () => string
    /** `next`, about to become the value, only appends to it, so it can wait for an open IME composition. */
    expectAppend: (next: string) => void
    isComposing: () => boolean
    insertSessionMention: (
        mention: { id: string; title: string },
        prefixes?: string[]
    ) => { text: string; selection: ComposerSelection }
    applyPlainSuggestion: (
        suggestionText: string,
        prefixes?: string[],
        skillNames?: readonly string[]
    ) => { text: string; selection: ComposerSelection }
}

export type SessionMentionResolveResult = {
    model: SessionMentionTooltipModel
    /** Live row for sidebar-parity chip tooltip; null → fallback text tip. */
    session: SessionSummary | null
}

type ResolveSessionMentionTooltip = (
    id: string,
    title: string
) => SessionMentionResolveResult

type Props = {
    value: string
    disabled?: boolean
    placeholder?: string
    className?: string
    autoFocus?: boolean
    onValueChange: (value: string) => void
    onMirrorChange: (state: { text: string; selection: ComposerSelection }) => void
    onKeyDown?: (e: ReactKeyboardEvent<HTMLDivElement>) => void
    onPaste?: (e: ReactClipboardEvent<HTMLDivElement>) => void
    onTextPaste?: (paste: LongPaste | null) => void
    onFocus?: (e: ReactFocusEvent<HTMLDivElement>) => void
    onEdit?: () => void
    /** A sidebar session row was dropped; the caret is already at the drop point. */
    onSessionMentionDrop?: (mention: { id: string; title: string }) => void
    /** Live session meta for chip hover / aria-label (from useSessions). */
    resolveSessionMentionTooltip?: ResolveSessionMentionTooltip
}

type MentionTooltipState = {
    model: SessionMentionTooltipModel
    session: SessionSummary | null
    top: number
    left: number
}

function createMentionSpan(
    id: string,
    title: string,
    resolveTooltip?: ResolveSessionMentionTooltip
): HTMLSpanElement {
    const span = document.createElement('span')
    span.contentEditable = 'false'
    span.dataset.sessionId = id
    span.dataset.sessionTitle = title
    span.dataset.composerMention = 'session'
    span.className =
        'mx-0.5 inline-flex max-w-[16rem] items-baseline rounded-md bg-[var(--app-subtle-bg)] px-1.5 py-0.5 align-baseline text-[0.95em] font-medium text-[var(--app-link)]'
    const label = document.createElement('span')
    label.textContent = `@${title || id.slice(0, 8)}`
    // Truncation lives on the inner label so the pill's own baseline stays a
    // text baseline (an overflow≠visible inline-block would align by its
    // bottom edge instead).
    label.className = 'min-w-0 truncate'
    span.appendChild(label)
    const tip = resolveTooltip?.(id, title)?.model
        ?? formatSessionMentionTooltip(null, title, id)
    span.setAttribute('aria-label', tip.ariaLabel)
    return span
}

const BLOCK_TAGS = new Set(['DIV', 'P', 'LI', 'TR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'PRE'])
/** Zero-width pad so a trailing linebreak keeps a caret line-box (pre-wrap / br). */
const CARET_PAD = '\u200B'
const PLACEHOLDER_MAX_FONT_SIZE_PX = 16
const PLACEHOLDER_FIT_GUTTER_PX = 1

export function fitSingleLineFontSize(
    availableWidth: number,
    contentWidth: number,
    maxFontSize = PLACEHOLDER_MAX_FONT_SIZE_PX
): number {
    const resolvedMaxFontSize = Number.isFinite(maxFontSize) && maxFontSize > 0
        ? maxFontSize
        : PLACEHOLDER_MAX_FONT_SIZE_PX
    if (
        !Number.isFinite(availableWidth)
        || !Number.isFinite(contentWidth)
        || availableWidth <= 0
        || contentWidth <= 0
        || contentWidth <= availableWidth
    ) {
        return resolvedMaxFontSize
    }

    // Keep a tiny buffer for fractional glyph metrics: scrollWidth is rounded
    // to an integer, while the browser can paint glyphs on sub-pixels.
    return resolvedMaxFontSize
        * Math.max(0, availableWidth - PLACEHOLDER_FIT_GUTTER_PX)
        / contentWidth
}

function stripCaretPad(text: string): string {
    return text.replaceAll(CARET_PAD, '')
}

function caretIsAfterCaretPad(root: HTMLElement): boolean {
    const selection = window.getSelection()
    if (!selection || selection.rangeCount === 0) return false
    const range = selection.getRangeAt(0)
    if (!range.collapsed || !root.contains(range.startContainer)) return false

    const { startContainer, startOffset } = range
    if (startContainer.nodeType === Node.TEXT_NODE) {
        const text = startContainer.textContent ?? ''
        return startOffset > 0 && text[startOffset - 1] === CARET_PAD
    }
    if (startContainer.nodeType !== Node.ELEMENT_NODE || startOffset === 0) return false

    const previous = startContainer.childNodes[startOffset - 1]
    return previous?.nodeType === Node.TEXT_NODE
        && (previous.textContent ?? '').endsWith(CARET_PAD)
}

function selectionIsAfterCaretPad(
    root: HTMLElement,
    mirror: string,
    selection: ComposerSelection
): boolean {
    return selection.start === selection.end
        && selection.start > 0
        && mirror[selection.start - 1] === '\n'
        && caretIsAfterCaretPad(root)
}

/**
 * True for the bogus `<br>` Chromium/WebKit/Gecko park in an editor whose
 * content was just deleted (Firefox marks it `type="_moz"`, Blink leaves it
 * bare). It is a caret placeholder, not user content: counting it as a newline
 * leaves a visually empty composer holding `"\n"` forever, which then persists
 * as a draft and repaints as a real blank first line.
 *
 * Our own renderer never emits a naked trailing `<br>` — a real trailing
 * newline always carries a CARET_PAD text node after it (see
 * `renderSegmentsToEditor` / `insertLineBreakAtCaret`), so "nothing at all
 * after this node" is exactly the filler shape.
 */
function isFillerLineBreak(root: HTMLElement, br: Node): boolean {
    for (let node: Node | null = br; node && node !== root; node = node.parentNode) {
        for (let next = node.nextSibling; next; next = next.nextSibling) {
            if (next.nodeType !== Node.TEXT_NODE) return false
            // Raw length, not stripCaretPad: the pad marks a deliberate break.
            if ((next.textContent ?? '').length > 0) return false
        }
    }
    return true
}

type ComposerDomSpan = {
    /** Mirror offset at the point inside this node where its visible content begins. */
    start: number
    /** Mirror offset after this node's visible content. */
    end: number
    /** The node caused some serialized mirror output, including a pending block break. */
    producesOutput: boolean
}

type ComposerDomMapping = {
    segments: ComposerSegment[]
    mirrorLength: number
    spans: Map<Node, ComposerDomSpan>
}

/**
 * One DOM traversal is the source of truth for both serialized segments and
 * DOM-point offsets. In particular, a block break is emitted immediately
 * before the next visible node, so its offset belongs to that node's start.
 */
function mapComposerEditorDom(root: HTMLElement): ComposerDomMapping {
    const segments: ComposerSegment[] = []
    const spans = new Map<Node, ComposerDomSpan>()
    let mirrorLength = 0
    let pendingBlockBreak = false

    const pushText = (text: string) => {
        const cleaned = stripCaretPad(text)
        if (!cleaned) return
        segments.push({ type: 'text', text: cleaned })
        mirrorLength += cleaned.length
    }

    const pushNewlineIfNeeded = () => {
        if (!pendingBlockBreak) return
        if (segments.length === 0) {
            pendingBlockBreak = false
            return
        }
        pushText('\n')
        pendingBlockBreak = false
    }

    const walk = (node: Node) => {
        const before = mirrorLength
        if (node.nodeType === Node.TEXT_NODE) {
            pushNewlineIfNeeded()
            const start = mirrorLength
            pushText(node.textContent ?? '')
            spans.set(node, {
                start,
                end: mirrorLength,
                // An empty text node can still materialize a pending block
                // newline, matching the existing serializer behavior.
                producesOutput: mirrorLength > before,
            })
            return
        }
        if (node.nodeType !== Node.ELEMENT_NODE) return
        const el = node as HTMLElement
        // Session chips are atomic. Never walk their visible `@title` text —
        // that would strip the id from the agent prompt on send.
        if (el.dataset.composerMention === 'session') {
            pushNewlineIfNeeded()
            const start = mirrorLength
            const id = el.dataset.sessionId?.trim()
            if (id) {
                segments.push({
                    type: 'session',
                    id,
                    title: el.dataset.sessionTitle || id.slice(0, 8),
                })
                mirrorLength += 1
            }
            // Orphan chip (missing id): drop it rather than emit title-only.
            spans.set(node, {
                start,
                end: mirrorLength,
                producesOutput: mirrorLength > before,
            })
            return
        }
        if (el.tagName === 'BR') {
            if (isFillerLineBreak(root, node)) {
                // Zero-width: the caret placeholder owns no mirror position.
                spans.set(node, { start: mirrorLength, end: mirrorLength, producesOutput: false })
                return
            }
            pushNewlineIfNeeded()
            const start = mirrorLength
            pushText('\n')
            spans.set(node, {
                start,
                end: mirrorLength,
                producesOutput: mirrorLength > before,
            })
            return
        }
        const isBlock = BLOCK_TAGS.has(el.tagName)
        // Any block after existing content (Chrome Enter, pasted <p>/<li>, nested
        // wrappers) → newline. Depth-agnostic so paste wrappers do not collapse.
        if (isBlock && segments.length > 0) {
            pendingBlockBreak = true
        }
        for (const child of Array.from(el.childNodes)) {
            walk(child)
        }
        if (isBlock) {
            pendingBlockBreak = true
        }
        const firstOutputChild = Array.from(el.childNodes)
            .map((child) => spans.get(child))
            .find((span) => span?.producesOutput)
        spans.set(node, {
            // A nested block's start is after its implicit preceding newline.
            // This makes parent-anchored points at that block's start agree
            // with the text point at the beginning of the block.
            start: firstOutputChild?.start ?? before,
            end: mirrorLength,
            producesOutput: mirrorLength > before,
        })
    }
    for (const child of Array.from(root.childNodes)) {
        walk(child)
    }
    spans.set(root, {
        start: 0,
        end: mirrorLength,
        producesOutput: mirrorLength > 0,
    })
    return {
        segments: coalesceComposerSegments(segments),
        mirrorLength,
        spans,
    }
}

/** Exported for unit tests — maps contenteditable DOM → composer segments. */
export function segmentsFromEditor(root: HTMLElement): ComposerSegment[] {
    return mapComposerEditorDom(root).segments
}

/**
 * True when some node after `from` carries mirror-visible content.
 * Range.insertNode splits the caret's text node, so a bare `\n` at EOL always
 * has an empty Text nextSibling — `!nextSibling` is the wrong at-end test.
 */
function hasMeaningfulTrailingAfter(from: Node): boolean {
    for (let n: Node | null = from.nextSibling; n; n = n.nextSibling) {
        if (n.nodeType === Node.TEXT_NODE) {
            if (stripCaretPad(n.textContent ?? '')) return true
            continue
        }
        return true
    }
    return false
}

/**
 * Insert a single mirror newline at the caret. Prefer this over execCommand
 * ('insertLineBreak'): in plaintext-only / pre-wrap Chromium inserts two `\n`
 * text nodes (placeholder), which serializes as `\n\n` on the wire.
 * Manual `\n` + CARET_PAD gives the same line-box height and serializes once.
 * Exported for jsdom coverage of the EOL pad path.
 */
export function insertLineBreakAtCaret(root: HTMLElement): void {
    const sel = window.getSelection()
    if (!sel || sel.rangeCount === 0) return

    root.focus()
    const range = sel.getRangeAt(0)
    const trailingRange = range.cloneRange()
    trailingRange.collapse(false)
    trailingRange.setEnd(root, root.childNodes.length)
    const trailingRoot = document.createElement('div')
    trailingRoot.append(trailingRange.cloneContents())
    const selectionEndsAtEditorEnd =
        mirrorComposerSegments(segmentsFromEditor(trailingRoot)).length === 0
    range.deleteContents()
    const nl = document.createTextNode('\n')
    range.insertNode(nl)
    if (!hasMeaningfulTrailingAfter(nl)) {
        const pad = document.createTextNode(CARET_PAD)
        nl.parentNode?.insertBefore(pad, nl.nextSibling)
        range.setStart(pad, pad.length)
    } else {
        range.setStart(nl, nl.length)
    }
    range.collapse(true)
    sel.removeAllRanges()
    sel.addRange(range)
    // Restore native textarea scrolling for trailing line breaks.
    if (selectionEndsAtEditorEnd) root.scrollTop = root.scrollHeight
}

function renderSegmentsToEditor(
    root: HTMLElement,
    segments: readonly ComposerSegment[],
    resolveTooltip?: ResolveSessionMentionTooltip
) {
    root.replaceChildren()
    for (const segment of segments) {
        if (segment.type === 'text') {
            const parts = segment.text.split('\n')
            parts.forEach((part, index) => {
                if (part) root.appendChild(document.createTextNode(part))
                if (index < parts.length - 1) root.appendChild(document.createElement('br'))
            })
            // Trailing newline needs a caret target or the new line is invisible.
            if (segment.text.endsWith('\n')) {
                root.appendChild(document.createTextNode(CARET_PAD))
            }
            continue
        }
        root.appendChild(createMentionSpan(segment.id, segment.title, resolveTooltip))
    }
    if (root.childNodes.length === 0) {
        root.appendChild(document.createTextNode(''))
    }
}

function containingSessionMention(root: HTMLElement, node: Node): HTMLElement | null {
    let current: Node | null = node
    while (current && current !== root) {
        if (
            current.nodeType === Node.ELEMENT_NODE
            && (current as HTMLElement).dataset.composerMention === 'session'
        ) {
            return current as HTMLElement
        }
        current = current.parentNode
    }
    return null
}

/** True only for a DOM point at the structural start of a session atom. */
function isPointAtSessionMentionStart(
    mention: HTMLElement,
    container: Node,
    offset: number
): boolean {
    if (offset !== 0) return false
    if (container === mention) return true

    let current: Node | null = container
    while (current && current !== mention) {
        const parent: ParentNode | null = current.parentNode
        if (!parent || parent.firstChild !== current) return false
        current = parent
    }
    return current === mention
}

function mirrorOffsetWithinElement(
    container: HTMLElement,
    offset: number,
    mapping: ComposerDomMapping
): number {
    const span = mapping.spans.get(container)
    if (!span) return mapping.mirrorLength

    // Any zero-output element has no mirror position of its own. Normalize it
    // to the boundary immediately after that element in its parent; this
    // deliberately climbs only to strict parents, including empty non-block
    // wrappers such as <section> or <ul> around an empty block.
    if (!span.producesOutput) {
        const parent = container.parentElement
        if (parent) {
            const index = Array.from(parent.childNodes).indexOf(container)
            if (index >= 0) return mirrorOffsetWithinElement(parent, index + 1, mapping)
        }
    }

    const children = Array.from(container.childNodes)
    const childOffset = Math.max(0, Math.min(offset, children.length))
    // A parent boundary before a later block belongs at that block's visible
    // start, including its implicit newline. This is what root-anchored
    // selection points need for <div>one</div><div>two</div>.
    for (let i = childOffset; i < children.length; i++) {
        const childSpan = mapping.spans.get(children[i]!)
        if (childSpan?.producesOutput) return childSpan.start
    }
    return span.end
}

function mirrorOffsetFromMappedPoint(
    root: HTMLElement,
    endContainer: Node,
    endOffset: number,
    mapping: ComposerDomMapping
): number {
    const mention = containingSessionMention(root, endContainer)
    if (mention) {
        const span = mapping.spans.get(mention)
        if (!span) return mapping.mirrorLength
        return isPointAtSessionMentionStart(mention, endContainer, endOffset)
            ? span.start
            : span.end
    }

    if (endContainer.nodeType === Node.TEXT_NODE) {
        const span = mapping.spans.get(endContainer)
        if (!span) return mapping.mirrorLength
        const raw = endContainer.textContent ?? ''
        const rawOffset = Math.max(0, Math.min(endOffset, raw.length))
        return Math.min(span.end, span.start + stripCaretPad(raw.slice(0, rawOffset)).length)
    }

    if (endContainer.nodeType === Node.ELEMENT_NODE) {
        const element = endContainer as HTMLElement
        // A Range point directly on <br> has no child boundary. Treat it as
        // the position before the explicit newline, as browsers do for a
        // parent boundary immediately before that node.
        if (element.tagName === 'BR') {
            return mapping.spans.get(element)?.start ?? mapping.mirrorLength
        }
        return mirrorOffsetWithinElement(element, endOffset, mapping)
    }

    return mapping.mirrorLength
}

function editorDomIsEmpty(root: HTMLElement): boolean {
    return (root.textContent ?? '').length === 0
}

/** Exported for unit tests — maps a DOM caret point into mirror-string offset. */
export function mirrorOffsetFromPoint(root: HTMLElement, endContainer: Node, endOffset: number): number {
    const mapping = mapComposerEditorDom(root)
    return mirrorOffsetFromMappedPoint(root, endContainer, endOffset, mapping)
}

/**
 * Maps either direction of a DOM selection into the ordered mirror range.
 * Exported for unit tests; production selection reads use the same mapping.
 */
export function mirrorSelectionFromPoints(
    root: HTMLElement,
    startContainer: Node,
    startOffset: number,
    endContainer: Node,
    endOffset: number
): ComposerSelection {
    const mapping = mapComposerEditorDom(root)
    if (!root.contains(startContainer) || !root.contains(endContainer)) {
        return { start: mapping.mirrorLength, end: mapping.mirrorLength }
    }
    const start = mirrorOffsetFromMappedPoint(root, startContainer, startOffset, mapping)
    const end = mirrorOffsetFromMappedPoint(root, endContainer, endOffset, mapping)
    return { start: Math.min(start, end), end: Math.max(start, end) }
}

function getMirrorSelection(root: HTMLElement): ComposerSelection {
    const sel = window.getSelection()
    if (!sel || sel.rangeCount === 0) {
        const len = mapComposerEditorDom(root).mirrorLength
        return { start: len, end: len }
    }
    const range = sel.getRangeAt(0)
    return mirrorSelectionFromPoints(
        root,
        range.startContainer,
        range.startOffset,
        range.endContainer,
        range.endOffset
    )
}

type DomPoint = { node: Node; offset: number }

function domPointFromMirrorOffset(root: HTMLElement, offset: number): DomPoint {
    let remaining = Math.max(0, offset)

    const walk = (n: Node): DomPoint | null => {
        if (n.nodeType === Node.TEXT_NODE) {
            const raw = n.textContent ?? ''
            // Caret-pad ZWSP is not part of the mirror; still a valid caret target.
            if (raw === CARET_PAD) {
                return remaining === 0 ? { node: n, offset: raw.length } : null
            }
            const cleaned = stripCaretPad(raw)
            if (remaining <= cleaned.length) {
                // Map cleaned offset back into raw (pads have mirror width 0).
                let cleanedSeen = 0
                let rawOffset = 0
                while (rawOffset < raw.length && cleanedSeen < remaining) {
                    if (raw[rawOffset] !== CARET_PAD) cleanedSeen += 1
                    rawOffset += 1
                }
                return { node: n, offset: rawOffset }
            }
            remaining -= cleaned.length
            return null
        }
        if (n.nodeType !== Node.ELEMENT_NODE) return null
        const el = n as HTMLElement
        if (el.dataset.composerMention === 'session') {
            const parent = el.parentNode
            if (!parent) return { node: root, offset: root.childNodes.length }
            const index = Array.from(parent.childNodes).indexOf(el)
            if (remaining === 0) return { node: parent, offset: index }
            if (remaining === 1) return { node: parent, offset: index + 1 }
            remaining -= 1
            return null
        }
        if (el.tagName === 'BR') {
            const parent = el.parentNode
            if (!parent) return { node: root, offset: root.childNodes.length }
            // Mirror mapping gives a filler br zero width; consuming one here
            // would shift every later offset by one.
            if (isFillerLineBreak(root, el)) return null
            if (remaining === 0) return { node: parent, offset: Array.from(parent.childNodes).indexOf(el) }
            remaining -= 1
            return null
        }
        for (const child of Array.from(n.childNodes)) {
            const point = walk(child)
            if (point) return point
        }
        return null
    }

    for (const child of Array.from(root.childNodes)) {
        const point = walk(child)
        if (point) return point
    }
    return { node: root, offset: root.childNodes.length }
}

function setMirrorSelection(root: HTMLElement, selection: ComposerSelection) {
    const sel = window.getSelection()
    if (!sel) return
    const start = domPointFromMirrorOffset(root, selection.start)
    const end = selection.end > selection.start
        ? domPointFromMirrorOffset(root, selection.end)
        : start
    const range = document.createRange()
    range.setStart(start.node, start.offset)
    range.setEnd(end.node, end.offset)
    sel.removeAllRanges()
    sel.addRange(range)
}

const MENTION_TOOLTIP_DELAY_MS = 300
const HISTORY_LIMIT = 200

// Segments, not serialized text: reparsing would turn literal
// `[title](/sessions/<id>)` text into a mention chip.
type HistoryEntry = { segments: readonly ComposerSegment[]; selection: ComposerSelection }
type TypingRun = { kind: string; value: string; caret: number }

/** Lazily probed once — Firefox <136 treats unknown values as inherit (not editable). */
let supportsPlaintextOnlyCached: boolean | null = null

function supportsPlaintextOnly(): boolean {
    if (supportsPlaintextOnlyCached !== null) return supportsPlaintextOnlyCached
    if (typeof document === 'undefined') {
        supportsPlaintextOnlyCached = false
        return false
    }
    try {
        const probe = document.createElement('div')
        probe.contentEditable = 'plaintext-only'
        supportsPlaintextOnlyCached = probe.contentEditable === 'plaintext-only'
    } catch {
        supportsPlaintextOnlyCached = false
    }
    return supportsPlaintextOnlyCached
}

function contentEditableValue(disabled: boolean): boolean | 'plaintext-only' {
    if (disabled) return false
    return supportsPlaintextOnly() ? 'plaintext-only' : true
}

export const RichComposerInput = forwardRef<RichComposerInputHandle, Props>(function RichComposerInput(
    {
        value,
        disabled = false,
        placeholder,
        className,
        autoFocus = false,
        onValueChange,
        onMirrorChange,
        onKeyDown,
        onPaste,
        onTextPaste,
        onFocus,
        onEdit,
        onSessionMentionDrop,
        resolveSessionMentionTooltip,
    },
    ref
) {
    const rootRef = useRef<HTMLDivElement>(null)
    // null until first sync/emit so mount-time `value` always paints into the DOM.
    const lastEmittedRef = useRef<string | null>(null)
    const composingRef = useRef(false)
    // Text appended to `value` during an IME composition. Rebuilding the editor
    // then would discard the IME text, so it is added when the composition ends.
    const heldAppendRef = useRef<{ value: string; text: string } | null>(null)
    const expectedAppendRef = useRef<string | null>(null)
    const tooltipTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
    const hoveredChipRef = useRef<HTMLElement | null>(null)
    const [mentionTooltip, setMentionTooltip] = useState<MentionTooltipState | null>(null)
    const [domIsEmpty, setDomIsEmpty] = useState(value.length === 0)

    const clearMentionTooltip = useCallback(() => {
        if (tooltipTimerRef.current) {
            clearTimeout(tooltipTimerRef.current)
            tooltipTimerRef.current = null
        }
        hoveredChipRef.current = null
        setMentionTooltip(null)
    }, [])

    const renderEditorSegments = useCallback((root: HTMLElement, segments: readonly ComposerSegment[]) => {
        renderSegmentsToEditor(root, segments, resolveSessionMentionTooltip)
        setDomIsEmpty(editorDomIsEmpty(root))
    }, [resolveSessionMentionTooltip])

    // Programmatic edits rebuild the DOM, which the browser's native undo
    // stack cannot follow, so the editor owns undo/redo for every edit.
    const undoStackRef = useRef<HistoryEntry[]>([])
    const redoStackRef = useRef<HistoryEntry[]>([])
    // Consecutive native edits of one kind form a single undo step while the
    // editor still holds what the previous edit left.
    const typingRunRef = useRef<TypingRun | null>(null)

    const pushUndo = useCallback((entry: HistoryEntry) => {
        const stack = undoStackRef.current
        stack.push(entry)
        if (stack.length > HISTORY_LIMIT) stack.shift()
        redoStackRef.current = []
    }, [])

    const recordUndo = useCallback((segments: readonly ComposerSegment[], selection: ComposerSelection) => {
        typingRunRef.current = null
        pushUndo({ segments, selection })
    }, [pushUndo])

    const commitSegments = useCallback((
        root: HTMLElement,
        segments: readonly ComposerSegment[],
        selection: ComposerSelection
    ): string => {
        const serialized = serializeComposerSegments(segments)
        renderEditorSegments(root, segments)
        lastEmittedRef.current = serialized
        setMirrorSelection(root, selection)
        onValueChange(serialized)
        onMirrorChange({ text: mirrorComposerSegments(segments), selection })
        return serialized
    }, [onMirrorChange, onValueChange, renderEditorSegments])

    const emitFromDom = useCallback(() => {
        const root = rootRef.current
        if (!root) return
        setDomIsEmpty(editorDomIsEmpty(root))
        const segments = segmentsFromEditor(root)
        const serialized = serializeComposerSegments(segments)
        const selection = getMirrorSelection(root)
        const mirror = mirrorComposerSegments(segments)
        lastEmittedRef.current = serialized
        onValueChange(serialized)
        onMirrorChange({ text: mirror, selection })
        const run = typingRunRef.current
        if (run) {
            run.value = serialized
            run.caret = selection.start === selection.end ? selection.start : -1
        }
    }, [onMirrorChange, onValueChange])

    const recordNativeEdit = useCallback((root: HTMLElement, inputType: string) => {
        const kind = inputType.startsWith('insert')
            ? 'insert'
            : inputType.startsWith('delete') ? 'delete' : inputType
        const segments = segmentsFromEditor(root)
        const value = serializeComposerSegments(segments)
        const selection = getMirrorSelection(root)
        const run = typingRunRef.current
        if (
            run
            && run.kind === kind
            && run.value === value
            && selection.start === selection.end
            && selection.start === run.caret
        ) return
        pushUndo({ segments, selection })
        typingRunRef.current = { kind, value, caret: -1 }
    }, [pushUndo])

    const applyHistory = useCallback((redo: boolean) => {
        const root = rootRef.current
        if (!root || composingRef.current) return
        const from = redo ? redoStackRef.current : undoStackRef.current
        const to = redo ? undoStackRef.current : redoStackRef.current
        const current = segmentsFromEditor(root)
        const currentKey = JSON.stringify(current)
        // Skip snapshots of edits that changed nothing (e.g. a cancelled IME).
        let entry = from.pop()
        while (entry && JSON.stringify(entry.segments) === currentKey) entry = from.pop()
        if (!entry) return
        to.push({ segments: current, selection: getMirrorSelection(root) })
        typingRunRef.current = null
        clearMentionTooltip()
        commitSegments(root, entry.segments, entry.selection)
        onEdit?.()
    }, [clearMentionTooltip, commitSegments, onEdit])

    const syncFromValue = useCallback((next: string, selection?: ComposerSelection) => {
        const root = rootRef.current
        if (!root) return
        const segments = parseComposerSegments(next)
        renderEditorSegments(root, segments)
        lastEmittedRef.current = next
        clearMentionTooltip()
        const mirror = mirrorComposerSegments(segments)
        const sel = selection ?? { start: mirror.length, end: mirror.length }
        // Placing a Selection inside contenteditable focuses it in Blink/WebKit —
        // skip when the editor is not already focused (draft restore / queue edit).
        const hadFocus = root.contains(document.activeElement)
        if (hadFocus || selection) {
            setMirrorSelection(root, sel)
        }
        onMirrorChange({ text: mirror, selection: sel })
    }, [clearMentionTooltip, onMirrorChange, renderEditorSegments])

    const applyExternalValue = useCallback((next: string, selection?: ComposerSelection) => {
        // An external value (draft restore, send, queue edit) starts a new history.
        undoStackRef.current = []
        redoStackRef.current = []
        typingRunRef.current = null
        syncFromValue(next, selection)
    }, [syncFromValue])

    useLayoutEffect(() => {
        // This also runs when only the callbacks change; the held text then stays held.
        if (heldAppendRef.current?.value === value) return
        const last = lastEmittedRef.current
        const replacesHeld = heldAppendRef.current !== null
        const isAppend = value === expectedAppendRef.current
        expectedAppendRef.current = null
        heldAppendRef.current = isAppend && composingRef.current && last !== null && value.startsWith(last) && value !== last
            ? { value, text: value.slice(last.length) }
            : null
        if (heldAppendRef.current || (value === last && !replacesHeld)) return
        applyExternalValue(value)
    }, [value, applyExternalValue])

    /** Add the held text after what the editor now contains. */
    const commitHeldAppend = useCallback((root: HTMLElement): string => {
        const held = heldAppendRef.current?.text ?? ''
        heldAppendRef.current = null
        const text = serializeComposerSegments(segmentsFromEditor(root))
        const next = `${text}${!text || /\s$/.test(text) || /^\s/.test(held) ? '' : ' '}${held}`
        applyExternalValue(next, root.contains(document.activeElement) ? getMirrorSelection(root) : undefined)
        onValueChange(next)
        return next
    }, [applyExternalValue, onValueChange])

    // Programmatic edits bypass compositionend. Include pending speech in
    // both the edit and its undo snapshot before publishing a new draft.
    const segmentsForEdit = useCallback((root: HTMLElement) => {
        if (heldAppendRef.current) commitHeldAppend(root)
        return segmentsFromEditor(root)
    }, [commitHeldAppend])

    const onFocusRef = useRef(onFocus)
    onFocusRef.current = onFocus

    useEffect(() => {
        if (!autoFocus || disabled) return
        const root = rootRef.current
        if (!root) return
        try {
            root.focus({ preventScroll: true })
        } catch {
            root.focus()
        }
        // Programmatic focus is not guaranteed to fire a DOM focus event in
        // every engine (notably Playwright headless). Notify the parent so
        // FUE / other first-focus hooks still run.
        onFocusRef.current?.(
            {
                type: 'focus',
                target: root,
                currentTarget: root,
                preventDefault() {},
                stopPropagation() {},
            } as ReactFocusEvent<HTMLDivElement>
        )
    }, [autoFocus, disabled])

    useImperativeHandle(ref, () => ({
        focus: () => {
            rootRef.current?.focus()
        },
        expectAppend: (next) => { expectedAppendRef.current = next },
        isComposing: () => composingRef.current,
        flushSerializedText: () => {
            const root = rootRef.current
            if (!root) return value
            if (heldAppendRef.current) return commitHeldAppend(root)
            const segments = segmentsFromEditor(root)
            const serialized = serializeComposerSegments(segments)
            lastEmittedRef.current = serialized
            onValueChange(serialized)
            onMirrorChange({
                text: mirrorComposerSegments(segments),
                selection: getMirrorSelection(root),
            })
            return serialized
        },
        insertSessionMention: (mention, prefixes = ['@', '/', '$']) => {
            const root = rootRef.current
            if (!root) {
                return { text: value, selection: { start: value.length, end: value.length } }
            }
            const segments = segmentsForEdit(root)
            const selection = getMirrorSelection(root)
            const result = insertSessionMentionInComposerSegments(segments, selection, mention, prefixes)
            recordUndo(segments, selection)
            const serialized = commitSegments(root, result.segments, result.selection)
            return { text: serialized, selection: result.selection }
        },
        applyPlainSuggestion: (suggestionText, prefixes = ['@', '/', '$'], skillNames) => {
            const root = rootRef.current
            if (!root) {
                return { text: value, selection: { start: value.length, end: value.length } }
            }
            const segments = segmentsForEdit(root)
            const selection = getMirrorSelection(root)
            const result = insertPlainTextInComposerSegments(segments, selection, suggestionText, prefixes, true, skillNames)
            recordUndo(segments, selection)
            const serialized = commitSegments(root, result.segments, result.selection)
            return { text: serialized, selection: result.selection }
        },
    }), [commitHeldAppend, commitSegments, onMirrorChange, onValueChange, recordUndo, segmentsForEdit, value])

    useEffect(() => () => {
        if (tooltipTimerRef.current) clearTimeout(tooltipTimerRef.current)
    }, [])

    // While open, poll hit-test: contenteditable pointerout/relatedTarget is flaky
    // (chip → prose / outside often never clears). elementFromPoint is the truth.
    useEffect(() => {
        if (!mentionTooltip) return
        const onMove = (ev: PointerEvent) => {
            if (ev.pointerType === 'touch') return
            const chip = hoveredChipRef.current
            if (!chip || !chip.isConnected) {
                clearMentionTooltip()
                return
            }
            const el = document.elementFromPoint(ev.clientX, ev.clientY)
            if (!el || !chip.contains(el)) {
                clearMentionTooltip()
            }
        }
        const dismiss = () => clearMentionTooltip()
        window.addEventListener('pointermove', onMove, { passive: true })
        window.addEventListener('scroll', dismiss, { capture: true, passive: true })
        window.addEventListener('resize', dismiss, { passive: true })
        return () => {
            window.removeEventListener('pointermove', onMove)
            window.removeEventListener('scroll', dismiss, true)
            window.removeEventListener('resize', dismiss)
        }
    }, [mentionTooltip, clearMentionTooltip])

    const showMentionTooltipForChip = useCallback((chip: HTMLElement) => {
        const id = chip.dataset.sessionId
        if (!id) return
        const title = chip.dataset.sessionTitle || id.slice(0, 8)
        const resolved = resolveSessionMentionTooltip?.(id, title)
        const model = resolved?.model ?? formatSessionMentionTooltip(null, title, id)
        chip.setAttribute('aria-label', model.ariaLabel)
        hoveredChipRef.current = chip
        if (tooltipTimerRef.current) clearTimeout(tooltipTimerRef.current)
        tooltipTimerRef.current = setTimeout(() => {
            if (hoveredChipRef.current !== chip || !chip.isConnected) return
            const rect = chip.getBoundingClientRect()
            setMentionTooltip({
                model,
                session: resolved?.session ?? null,
                top: rect.top - 8,
                left: rect.left + rect.width / 2,
            })
        }, MENTION_TOOLTIP_DELAY_MS)
    }, [resolveSessionMentionTooltip])

    const handlePointerOver = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
        // Touch: no bubble (matches HoverTooltip). Mouse/pen only.
        if (e.pointerType === 'touch') return
        const chip = (e.target as HTMLElement | null)?.closest?.(
            '[data-composer-mention="session"]'
        ) as HTMLElement | null
        if (!chip || !rootRef.current?.contains(chip)) {
            // Over editor prose / empty space — dismiss any open chip tip.
            if (hoveredChipRef.current) clearMentionTooltip()
            return
        }
        if (hoveredChipRef.current === chip) return
        showMentionTooltipForChip(chip)
    }, [clearMentionTooltip, showMentionTooltipForChip])

    const handlePointerLeave = useCallback(() => {
        // Leaving the editor root entirely (does not fire for chip→prose moves).
        clearMentionTooltip()
    }, [clearMentionTooltip])

    const handleInput = useCallback((_e: ReactFormEvent<HTMLDivElement>) => {
        clearMentionTooltip()
        onEdit?.()
        if (composingRef.current) {
            const root = rootRef.current
            if (root) setDomIsEmpty(editorDomIsEmpty(root))
            return
        }
        emitFromDom()
    }, [clearMentionTooltip, emitFromDom, onEdit])

    const insertPlainClipboardText = useCallback((clipboardText: string) => {
        const text = clipboardText.replace(/\r\n?/g, '\n')
        const root = rootRef.current
        if (!root || !text) return
        const segments = segmentsForEdit(root)
        const selection = getMirrorSelection(root)
        // Parse wire markdown so `[title](/sessions/<id>)` paste restores chips
        // (copy/cut put that format on the clipboard). Plain prose stays text.
        const inserted = parseComposerSegments(text)
        const result = insertSegmentsInComposerSegments(segments, selection, inserted)
        recordUndo(segments, selection)
        const draft = commitSegments(root, result.segments, result.selection)
        onEdit?.()
        if (!onTextPaste) return
        if (!isLongMessage(text)) {
            onTextPaste(null)
            return
        }
        const start = serializeComposerSelection(segments, { start: 0, end: selection.start })?.length ?? 0
        // The editor stores LF only; the file keeps the clipboard's line endings.
        onTextPaste({ text: clipboardText, draft, start, end: start + serializeComposerSegments(inserted).length })
    }, [commitSegments, onEdit, onTextPaste, recordUndo, segmentsForEdit])

    const handleCopyOrCut = useCallback((e: ReactClipboardEvent<HTMLDivElement>, cut: boolean) => {
        const root = rootRef.current
        if (!root) return
        const segments = cut ? segmentsForEdit(root) : segmentsFromEditor(root)
        const selection = getMirrorSelection(root)
        const text = serializeComposerSelection(segments, selection)
        if (text === null) return
        e.preventDefault()
        e.clipboardData.setData('text/plain', text)
        if (!cut) return
        clearMentionTooltip()
        const result = deleteBackwardInComposerSegments(segments, selection)
        recordUndo(segments, selection)
        commitSegments(root, result.segments, result.selection)
        onEdit?.()
    }, [clearMentionTooltip, commitSegments, onEdit, recordUndo, segmentsForEdit])

    const handlePaste = useCallback((e: ReactClipboardEvent<HTMLDivElement>) => {
        const files = Array.from(e.clipboardData?.files ?? [])
        if (files.length > 0) {
            onPaste?.(e)
            return
        }
        // Contenteditable default paste inserts HTML; nested blocks collapse in
        // segmentsFromEditor without depth-aware breaks. Force plain text.
        e.preventDefault()
        insertPlainClipboardText(e.clipboardData?.getData('text/plain') ?? '')
    }, [insertPlainClipboardText, onPaste])

    const applyBackwardDelete = useCallback((
        root: HTMLElement,
        segments: readonly ComposerSegment[],
        selection: ComposerSelection
    ) => {
        clearMentionTooltip()
        const result = deleteBackwardInComposerSegments(segments, selection)
        recordUndo(segments, selection)
        commitSegments(root, result.segments, result.selection)
        onEdit?.()
    }, [clearMentionTooltip, commitSegments, onEdit, recordUndo])

    useEffect(() => {
        const root = rootRef.current
        if (!root) return
        const handleBeforeInput = (event: InputEvent) => {
            if (event.isComposing || composingRef.current) return
            // Edit-menu / gesture undo, or a shortcut the keydown path missed.
            if (event.inputType === 'historyUndo' || event.inputType === 'historyRedo') {
                event.preventDefault()
                applyHistory(event.inputType === 'historyRedo')
                return
            }

            if (event.inputType === 'deleteContentBackward' && event.cancelable) {
                const segments = segmentsFromEditor(root)
                const selection = getMirrorSelection(root)
                const mirror = mirrorComposerSegments(segments)
                if (selectionIsAfterCaretPad(root, mirror, selection)) {
                    event.preventDefault()
                    applyBackwardDelete(root, segments, selection)
                    return
                }
            }
            recordNativeEdit(root, event.inputType)
        }
        root.addEventListener('beforeinput', handleBeforeInput)
        return () => root.removeEventListener('beforeinput', handleBeforeInput)
    }, [applyBackwardDelete, applyHistory, recordNativeEdit])

    // Only sidebar session drags are intercepted; text and file drops keep their native paths.
    const acceptsSessionDrag = (e: ReactDragEvent<HTMLDivElement>) =>
        !disabled && Boolean(onSessionMentionDrop) && e.dataTransfer.types.includes(SESSION_MENTION_DRAG_MIME)

    const handleDrop = (e: ReactDragEvent<HTMLDivElement>) => {
        const root = rootRef.current
        if (!root || !acceptsSessionDrag(e)) return
        e.preventDefault()
        let mention: { id?: unknown; title?: unknown }
        try {
            mention = JSON.parse(e.dataTransfer.getData(SESSION_MENTION_DRAG_MIME))
        } catch {
            return
        }
        if (typeof mention?.id !== 'string' || !mention.id || typeof mention.title !== 'string') return
        // Caret at the drop point (caretRangeFromPoint for Safari); a miss falls back to the end.
        const position = document.caretPositionFromPoint?.(e.clientX, e.clientY)
        const range = position ? document.createRange() : document.caretRangeFromPoint?.(e.clientX, e.clientY)
        if (position && range) range.setStart(position.offsetNode, position.offset)
        root.focus()
        const selection = window.getSelection()
        selection?.removeAllRanges()
        if (range && root.contains(range.startContainer)) selection?.addRange(range)
        onSessionMentionDrop?.({ id: mention.id, title: mention.title })
    }

    const placeholderRef = useRef<HTMLDivElement>(null)

    useLayoutEffect(() => {
        const element = placeholderRef.current
        if (!element || !domIsEmpty || !placeholder) return

        let cancelled = false
        const fitPlaceholder = () => {
            if (cancelled) return

            // Restore the configured text-base size before measuring. Measuring
            // the already-shrunk text would make successive resizes compound.
            element.style.removeProperty('font-size')
            const baseFontSize = Number.parseFloat(getComputedStyle(element).fontSize)
            const fontSize = fitSingleLineFontSize(
                element.clientWidth,
                element.scrollWidth,
                baseFontSize
            )
            element.style.fontSize = `${fontSize}px`
        }

        fitPlaceholder()

        const resizeObserver = typeof ResizeObserver === 'undefined'
            ? null
            : new ResizeObserver(fitPlaceholder)
        resizeObserver?.observe(element)
        window.addEventListener('resize', fitPlaceholder)

        const fonts = document.fonts
        void fonts?.ready.then(fitPlaceholder)
        fonts?.addEventListener?.('loadingdone', fitPlaceholder)

        return () => {
            cancelled = true
            resizeObserver?.disconnect()
            window.removeEventListener('resize', fitPlaceholder)
            fonts?.removeEventListener?.('loadingdone', fitPlaceholder)
        }
    }, [domIsEmpty, placeholder])

    const handleKeyDown = useCallback((e: ReactKeyboardEvent<HTMLDivElement>) => {
        if (e.nativeEvent.isComposing || composingRef.current) {
            return
        }
        if ((e.ctrlKey || e.metaKey) && !e.altKey) {
            const key = e.key.toLowerCase()
            if (key === 'z' || key === 'y') {
                e.preventDefault()
                applyHistory(key === 'y' || e.shiftKey)
                return
            }
        }
        if (e.key === 'Backspace' && !e.metaKey && !e.ctrlKey && !e.altKey) {
            const root = rootRef.current
            if (root) {
                const segments = segmentsFromEditor(root)
                const selection = getMirrorSelection(root)
                const mirror = mirrorComposerSegments(segments)
                const afterCaretPad = selectionIsAfterCaretPad(root, mirror, selection)
                const againstAtom =
                    selection.start === selection.end
                    && selection.start > 0
                    && mirror[selection.start - 1] === COMPOSER_MENTION_MIRROR_CHAR
                if (afterCaretPad || againstAtom || selection.start !== selection.end) {
                    e.preventDefault()
                    applyBackwardDelete(root, segments, selection)
                    return
                }
            }
        }
        onKeyDown?.(e)
        // Parent handles suggestion-select / send with preventDefault. If Enter
        // was left alone (Shift+Enter, or Enter-inserts-newline mode), insert a
        // <br> instead of letting Chromium split the editor into block <div>s
        // that would collapse to "line1line2" on serialize.
        // Any Enter the parent left unprevented (incl. Alt/Ctrl when !canSend) must
        // become a <br> — never Chromium block <div>s (offset/serialize footguns).
        if (!e.defaultPrevented && e.key === 'Enter') {
            const root = rootRef.current
            if (!root) return
            e.preventDefault()
            recordUndo(segmentsFromEditor(root), getMirrorSelection(root))
            insertLineBreakAtCaret(root)
            onEdit?.()
            emitFromDom()
        }
    }, [
        applyBackwardDelete,
        applyHistory,
        emitFromDom,
        onEdit,
        onKeyDown,
        recordUndo,
    ])

    return (
        <div className="relative min-w-0 flex-1">
            {domIsEmpty && placeholder ? (
                <div
                    ref={placeholderRef}
                    aria-hidden
                    data-testid="rich-composer-placeholder"
                    className="pointer-events-none absolute inset-0 overflow-hidden whitespace-nowrap text-base leading-[1.375rem] text-[var(--app-hint)]"
                >
                    {placeholder}
                </div>
            ) : null}
            <div
                ref={rootRef}
                role="textbox"
                aria-multiline="true"
                aria-label={placeholder}
                aria-disabled={disabled || undefined}
                // Prefer plaintext-only when the engine accepts it (Chrome/Safari/FF136+);
                // handlePaste still forces text/plain for engines that keep HTML paste.
                contentEditable={contentEditableValue(disabled)}
                suppressContentEditableWarning
                data-testid="rich-composer-input"
                className={`${className ?? ''}${disabled ? ' cursor-not-allowed opacity-50' : ''}`}
                onInput={handleInput}
                onFocus={onFocus}
                onKeyDown={handleKeyDown}
                onPointerOver={handlePointerOver}
                onPointerLeave={handlePointerLeave}
                onCopy={(e) => handleCopyOrCut(e, false)}
                onCut={(e) => handleCopyOrCut(e, true)}
                onPaste={handlePaste}
                onDragOver={(e) => { if (acceptsSessionDrag(e)) e.preventDefault() }}
                onDrop={handleDrop}
                onCompositionStart={() => {
                    const root = rootRef.current
                    if (root) recordUndo(segmentsFromEditor(root), getMirrorSelection(root))
                    composingRef.current = true
                }}
                onCompositionEnd={() => {
                    composingRef.current = false
                    onEdit?.()
                    if (rootRef.current && heldAppendRef.current) commitHeldAppend(rootRef.current)
                    else emitFromDom()
                }}
                onKeyUp={() => {
                    const root = rootRef.current
                    if (!root || composingRef.current) return
                    const segments = segmentsFromEditor(root)
                    onMirrorChange({
                        text: mirrorComposerSegments(segments),
                        selection: getMirrorSelection(root),
                    })
                }}
                onMouseUp={() => {
                    const root = rootRef.current
                    if (!root) return
                    const segments = segmentsFromEditor(root)
                    onMirrorChange({
                        text: mirrorComposerSegments(segments),
                        selection: getMirrorSelection(root),
                    })
                }}
            />
            {mentionTooltip && typeof document !== 'undefined'
                ? createPortal(
                    <div
                        role="tooltip"
                        data-testid="rich-composer-mention-tooltip"
                        className="pointer-events-none fixed z-[80] w-[min(20rem,calc(100vw-1.5rem))] -translate-x-1/2 -translate-y-full rounded-lg border border-[var(--app-border)] bg-[var(--app-secondary-bg)] px-2.5 py-2 text-[var(--app-fg)] shadow-lg"
                        style={{ top: mentionTooltip.top, left: mentionTooltip.left }}
                    >
                        {mentionTooltip.session ? (
                            <SessionRowSummary
                                session={mentionTooltip.session}
                                showDetailedStatus
                                nestedTooltips={false}
                            />
                        ) : (
                            <>
                                <span className="block text-sm font-medium">
                                    {mentionTooltip.model.title}
                                </span>
                                {mentionTooltip.model.lines.map((line) => (
                                    <span
                                        key={line}
                                        className="mt-0.5 block break-words text-xs text-[var(--app-hint)]"
                                    >
                                        {line}
                                    </span>
                                ))}
                            </>
                        )}
                    </div>,
                    document.body
                )
                : null}
        </div>
    )
})
