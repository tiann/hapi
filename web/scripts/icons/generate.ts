// The web client's icons for the native clients, read from the web client's
// own JSX (the source of truth): every icon is the path data of its SVG, with
// the stroke or fill its shapes are painted with.
//
// `bun run gen:icons` (repo root) writes two files from one model:
//   shared/icons/hapi-icons.json                       every icon, tool-readable
//   android/.../ui/components/HapiIcons.kt             the same as Compose vectors
// `bun run gen:icons --check` only compares them with what is on disk.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as ts from 'typescript'

export type Linecap = 'round' | 'butt' | 'square'
export type Linejoin = 'round' | 'bevel' | 'miter'

/** One painted shape of an icon, as SVG path data in the icon's viewBox. */
export interface IconShape {
    d: string
    /** Painted with the icon color as a fill; absent = the icon's default. */
    fill?: boolean
    /** Painted with the icon color as a stroke; absent = the icon's default. */
    stroke?: boolean
    strokeWidth?: number
    strokeLinecap?: Linecap
    strokeLinejoin?: Linejoin
    /** 0..1: the SVG's `opacity`. */
    opacity?: number
    fillOpacity?: number
    strokeOpacity?: number
    /** `fill-rule="evenodd"`. */
    evenOdd?: boolean
}

export interface IconData {
    /** The web function that draws it and the file it lives in. */
    $source: string
    /** `[min-x, min-y, width, height]` of the viewBox. */
    viewBox: [number, number, number, number]
    /** How a shape is painted unless it says otherwise. */
    fill: boolean
    strokeWidth: number | null
    strokeLinecap: Linecap
    strokeLinejoin: Linejoin
    shapes: IconShape[]
}

export interface Icon extends IconData {
    /** The name native clients know it by. */
    id: string
    component: string
    /** Under `web/src`. */
    file: string
}

export interface IconModel {
    icons: Icon[]
}

/** Where to read an icon from: the function that returns its `<svg>`. */
export interface IconSource {
    id: string
    /** Under `web/src`. */
    file: string
    component: string
    /** Which `<svg>` of that function, when it returns several (in source order). */
    nth?: number
    /**
     * What a `fill` / `stroke` the SVG computes at run time comes to
     * (`fill={props.filled ? 'currentColor' : 'none'}`); an entry picks one form.
     */
    fill?: boolean
    stroke?: boolean
    /**
     * Which shape of the SVG's own condition, when it draws one or the other
     * at run time (`{props.direction === 'up' ? <path … /> : <path … />}`),
     * in source order; an entry picks one.
     */
    branch?: number
}

const SHARED = 'components/icons.tsx'
const LIST = 'components/SessionList.tsx'
const COMPOSER = 'components/AssistantChat/ComposerButtons.tsx'
const HEADER = 'components/SessionHeader.tsx'
const PICKER = 'components/AssistantChat/AttachmentPicker.tsx'

function shared(names: string[]): IconSource[] {
    return names.map((component) => ({ id: kebab(component.replace(/Icon$/, '')), file: SHARED, component }))
}

function tool(component: string): IconSource {
    return { id: 'tool-' + kebab(component.replace(/Icon$/, '')), file: 'components/ToolCard/icons.tsx', component }
}

/**
 * The icons native clients draw with, in the order they are written out: the
 * web client's shared set, then the glyphs of the surfaces a phone shows. An
 * icon is only here once a client draws it; add the entry under its surface.
 */
export const ICONS: readonly IconSource[] = [
    ...shared([
        'CloseIcon', 'ArrowLeftIcon', 'ArrowRightIcon', 'MinusIcon', 'PlusIcon', 'ShareIcon', 'PlusCircleIcon',
        'CopyIcon', 'CheckIcon', 'MarkAllReadIcon', 'InfoIcon', 'ArchiveIcon', 'PinOffIcon', 'ForkIcon',
        'RewindIcon', 'RefreshIcon', 'ScheduleIcon', 'StoppedBadgeIcon', 'HandIcon', 'MessageIcon', 'LoaderIcon',
        'WrapIcon',
    ]),
    // The session list's header and rows.
    { id: 'search', file: LIST, component: 'SearchIcon' },
    { id: 'sort-filter', file: 'components/SessionListViewMenu.tsx', component: 'SortFilterIcon' },
    { id: 'group-more', file: LIST, component: 'MoreHorizontalIcon' },
    { id: 'more-horizontal', file: LIST, component: 'MoreHorizontalIcon' },
    { id: 'chevron-down', file: LIST, component: 'ChevronDownIcon' },
    // The date row of the view menu: a 12px chevron, stroked at 1.5, drawn inline in the row.
    { id: 'date-chevron', file: 'components/SessionDateFilter.tsx', component: 'SessionDateFilterMenuRow' },
    { id: 'chevron', file: LIST, component: 'ChevronIcon' },
    { id: 'x', file: LIST, component: 'XIcon' },
    { id: 'pinned-section', file: LIST, component: 'PinnedSectionIcon' },
    // The search field's scope toggle: session details (an ID card) or message text (a speech bubble).
    { id: 'scope-metadata', file: LIST, component: 'ScopeMetadataIcon' },
    { id: 'scope-content', file: LIST, component: 'ScopeContentIcon' },
    // The session row's todo count and its repeat-task mark.
    { id: 'bulb', file: 'components/SessionRowSummary.tsx', component: 'BulbIcon' },
    // A directory's "Collapse n" and "Expand n" buttons: one `<svg>` whose path is chosen by a prop.
    { id: 'preview-arrow-up', file: LIST, component: 'SessionPreviewArrowIcon', branch: 0 },
    { id: 'preview-arrow-down', file: LIST, component: 'SessionPreviewArrowIcon', branch: 1 },
    // The session header: its back chevron (drawn inline in `SessionHeader`), then its toggles.
    { id: 'session-back', file: HEADER, component: 'SessionHeader' },
    { id: 'files', file: HEADER, component: 'FilesIcon' },
    { id: 'concise-view', file: HEADER, component: 'ConciseViewIcon' },
    { id: 'outline', file: HEADER, component: 'OutlineIcon' },
    { id: 'terminal', file: HEADER, component: 'TerminalIcon' },
    { id: 'more-vertical', file: HEADER, component: 'MoreVerticalIcon' },
    // The composer's toolbar.
    { id: 'attachment', file: COMPOSER, component: 'AttachmentIcon' },
    { id: 'settings', file: COMPOSER, component: 'SettingsIcon' },
    { id: 'composer-collapse', file: COMPOSER, component: 'ComposerExpandIcon', nth: 0 },
    { id: 'composer-expand', file: COMPOSER, component: 'ComposerExpandIcon', nth: 1 },
    { id: 'abort-spinner', file: COMPOSER, component: 'AbortIcon', nth: 0 },
    // The page's one spinner (`components/Spinner.tsx`): in a permission card's button while its answer is on its wire.
    { id: 'spinner', file: 'components/Spinner.tsx', component: 'Spinner' },
    // The tick in a question's box of several choices (`AskUserQuestionSelectionControl`): in a question card's option row.
    { id: 'question-check', file: 'components/ToolCard/askUserQuestionOptionCard.tsx', component: 'AskUserQuestionSelectionControl', nth: 0 },
    { id: 'abort', file: COMPOSER, component: 'AbortIcon', nth: 1 },
    { id: 'send', file: COMPOSER, component: 'SendIcon' },
    { id: 'stop', file: COMPOSER, component: 'StopIcon' },
    { id: 'scratchlist-toggle', file: COMPOSER, component: 'ScratchlistToggleIcon' },
    { id: 'voice-assistant', file: COMPOSER, component: 'VoiceAssistantIcon' },
    { id: 'composer-chevron', file: COMPOSER, component: 'ChevronIcon' },
    // The attachment picker and the queue.
    { id: 'paperclip', file: PICKER, component: 'PaperclipIcon' },
    { id: 'photo', file: PICKER, component: 'PhotoIcon' },
    { id: 'camera', file: PICKER, component: 'CameraIcon' },
    { id: 'file', file: PICKER, component: 'FileIcon' },
    // The Browse button of the create form (`components/NewSession/DirectorySection.tsx`).
    { id: 'folder', file: 'components/NewSession/DirectorySection.tsx', component: 'FolderIcon' },
    // The attachment chip.
    { id: 'attachment-remove', file: 'components/AssistantChat/AttachmentItem.tsx', component: 'RemoveIcon' },
    { id: 'attachment-error', file: 'components/AssistantChat/AttachmentItem.tsx', component: 'ErrorIcon' },
    { id: 'attachment-drag', file: 'components/AssistantChat/AttachmentItem.tsx', component: 'DragHandleIcon' },
    // The row under a message.
    { id: 'share-turn', file: 'components/AssistantChat/messages/ShareTurnButton.tsx', component: 'ShareIcon' },
    // What the line under a prompt says of a send: its failure's mark, and its spinner while it is on its way.
    // The session list's actions.
    { id: 'pin', file: 'components/SessionActionMenu.tsx', component: 'PinIcon', fill: false },
    { id: 'pin-filled', file: 'components/SessionActionMenu.tsx', component: 'PinIcon', fill: true },
    { id: 'trash', file: 'components/SessionActionMenu.tsx', component: 'TrashIcon' },
    { id: 'edit', file: 'components/SessionActionMenu.tsx', component: 'EditIcon' },
    { id: 'unread', file: 'components/SessionActionMenu.tsx', component: 'UnreadIcon' },
    { id: 'download', file: 'components/SessionActionMenu.tsx', component: 'DownloadIcon' },
    { id: 'reopen', file: 'components/SessionActionMenu.tsx', component: 'ReopenIcon' },
    { id: 'sync', file: 'components/SessionActionMenu.tsx', component: 'SyncIcon' },
    { id: 'translate', file: 'components/SessionActionMenu.tsx', component: 'TranslateIcon' },
    // Phone-only glyphs whose upstream files moved; re-pointed to the current
    // web definitions so the Android icon set stays complete.
    { id: 'queue-clock', file: 'components/AssistantChat/QueuedMessagesBar.tsx', component: 'ClockIcon' },
    { id: 'queue-steer', file: 'components/AssistantChat/QueuedMessagesBar.tsx', component: 'SteerIcon' },
    { id: 'queue-edit', file: 'components/AssistantChat/ScratchlistPanel.tsx', component: 'PencilIcon' },
    // The glyphs tool cards are headed by.
    ...[
        'TerminalIcon', 'SearchIcon', 'EyeIcon', 'FileDiffIcon', 'GlobeIcon', 'ClipboardIcon', 'BulbIcon',
        'PuzzleIcon', 'RocketIcon', 'SparklesIcon', 'WrenchIcon', 'QuestionIcon', 'UsersIcon', 'MessageSquareIcon',
        'AlertTriangleIcon',
    ].map(tool),
    // The tool card's chrome: its state icons and the details chevron.
    { id: 'tool-status-done', file: 'components/ToolCard/ToolCard.tsx', component: 'ToolStatusIcon', nth: 0 },
    { id: 'tool-status-error', file: 'components/ToolCard/ToolCard.tsx', component: 'ToolStatusIcon', nth: 1 },
    { id: 'tool-status-pending', file: 'components/ToolCard/ToolCard.tsx', component: 'ToolStatusIcon', nth: 2 },
    { id: 'tool-status-running', file: 'components/ToolCard/ToolCard.tsx', component: 'ToolStatusIcon', nth: 3 },
    { id: 'tool-details', file: 'components/ToolCard/ToolCard.tsx', component: 'DetailsIcon' },
    { id: 'cli-output', file: 'components/CliOutputBlock.tsx', component: 'CliIcon' },
    // The reasoning block's toggle: a 12px chevron that turns a quarter when open.
    { id: 'reasoning-chevron', file: 'components/assistant-ui/reasoning.tsx', component: 'ChevronIcon' },
]

// ---------------------------------------------------------------- locations --

/** `web/`, the package this script belongs to. */
function webDir(): string {
    const candidates: string[] = []
    // A real file URL under Bun; Vitest's jsdom transform rewrites it, so
    // `process.cwd()` (the package root) is the fallback.
    if (import.meta.url.startsWith('file:')) candidates.push(resolve(dirname(fileURLToPath(import.meta.url)), '../..'))
    candidates.push(process.cwd())
    for (const dir of candidates) {
        if (existsSync(join(dir, 'src/index.css')) && existsSync(join(dir, 'src/components/icons.tsx'))) return dir
    }
    throw new Error('run from the web package (repo root: `bun run gen:icons`, or `cd web && bun scripts/generate-icons.ts`)')
}

export function iconPaths(): { json: string; kotlin: string } {
    const root = resolve(webDir(), '..')
    return {
        json: join(root, 'shared/icons/hapi-icons.json'),
        kotlin: join(root, 'android/app/src/main/kotlin/app/hapi/companion/ui/components/HapiIcons.kt'),
    }
}

// ------------------------------------------------------------------- reading --

const SHAPES = new Set(['path', 'circle', 'ellipse', 'rect', 'line', 'polyline', 'polygon'])
const IGNORED = new Set(['title', 'desc'])
const PAINT_ATTRIBUTES = ['fill', 'stroke', 'strokeWidth', 'strokeLinecap', 'strokeLinejoin', 'opacity', 'fillOpacity', 'strokeOpacity']
/** Attributes that would change how a shape looks and that this reader does not carry. */
const UNSUPPORTED = ['transform', 'style', 'strokeDasharray', 'strokeDashoffset', 'strokeMiterlimit', 'mask', 'filter', 'clip-path', 'clipPath', 'vector-effect']

type Literal = string | number

/** A JSX attribute's value when it is written out (`"x"`, `{12}`, `{'x'}`); undefined when it is computed. */
function literal(initializer: ts.JsxAttributeValue | undefined): Literal | undefined {
    if (!initializer || ts.isJsxElement(initializer)) return undefined
    const node = ts.isJsxExpression(initializer) ? initializer.expression : initializer
    if (!node) return undefined
    if (ts.isStringLiteralLike(node)) return node.text
    if (ts.isNumericLiteral(node)) return Number(node.text)
    if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(node.operand)) {
        return -Number(node.operand.text)
    }
    return undefined
}

/** An element's written-out attributes; a computed one is present with `undefined`. */
class Attributes {
    constructor(readonly values: Map<string, Literal | undefined>) {}

    static of(attributes: ts.JsxAttributes): Attributes {
        return new Attributes(new Map(attributes.properties.flatMap((property) =>
            ts.isJsxAttribute(property) && property.initializer
                ? [[attributeName(property.name), literal(property.initializer)] as [string, Literal | undefined]]
                : [])))
    }

    has(name: string): boolean {
        return this.values.has(name)
    }

    written(name: string, where: string): Literal | undefined {
        if (!this.values.has(name)) return undefined
        const value = this.values.get(name)
        if (value === undefined) throw new Error(`${where}: ${name} is computed at run time`)
        return value
    }

    number(name: string, fallback: number, where: string): number {
        const value = this.written(name, where)
        if (value === undefined) return fallback
        const parsed = typeof value === 'number' ? value : Number(value)
        if (!Number.isFinite(parsed)) throw new Error(`${where}: ${name}="${value}" is not a number`)
        return parsed
    }

    /** `fill` / `stroke`: none → false, currentColor → true, absent → [inherited]. */
    paint(name: 'fill' | 'stroke', inherited: boolean, where: string, computed?: boolean): boolean {
        if (!this.values.has(name)) return inherited
        if (this.values.get(name) === undefined) {
            if (computed === undefined) throw new Error(`${where}: ${name} is computed at run time`)
            return computed
        }
        const value = this.written(name, where)
        if (value === 'none') return false
        if (value === 'currentColor') return true
        throw new Error(`${where}: ${name}="${value}" is not none or currentColor`)
    }

    opacity(name: string, where: string): number {
        const value = this.written(name, where)
        if (value === undefined) return 1
        const parsed = typeof value === 'number' ? value : Number(value)
        if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) throw new Error(`${where}: ${name}="${value}" is not an opacity`)
        return parsed
    }

    linecap(where: string): Linecap {
        const value = this.written('strokeLinecap', where) ?? 'butt'
        if (value !== 'round' && value !== 'butt' && value !== 'square') throw new Error(`${where}: stroke-linecap="${value}"`)
        return value
    }

    linejoin(where: string): Linejoin {
        const value = this.written('strokeLinejoin', where) ?? 'miter'
        if (value !== 'round' && value !== 'bevel' && value !== 'miter') throw new Error(`${where}: stroke-linejoin="${value}"`)
        return value
    }
}

const num = (value: number): string => String(Math.round(value * 1e4) / 1e4)

function points(value: Literal | undefined, where: string): number[] {
    if (value === undefined || typeof value !== 'string') throw new Error(`${where}: no points`)
    const numbers = value.trim().split(/[\s,]+/).map(Number)
    if (numbers.length < 4 || numbers.length % 2 !== 0 || numbers.some((n) => !Number.isFinite(n))) {
        throw new Error(`${where}: points="${value}"`)
    }
    return numbers
}

/** An SVG shape as path data, stroked and filled where the shape itself was. */
function shapePath(tag: string, a: Attributes, where: string): string {
    switch (tag) {
        case 'path': {
            const d = a.written('d', where)
            if (typeof d !== 'string' || !d.trim()) throw new Error(`${where}: no path data`)
            return d.trim()
        }
        case 'circle':
        case 'ellipse': {
            const cx = a.number('cx', 0, where)
            const cy = a.number('cy', 0, where)
            const rx = tag === 'circle' ? a.number('r', 0, where) : a.number('rx', 0, where)
            const ry = tag === 'circle' ? rx : a.number('ry', 0, where)
            if (rx < 0 || ry < 0) throw new Error(`${where}: a negative radius`)
            return `M${num(cx - rx)} ${num(cy)}a${num(rx)} ${num(ry)} 0 1 0 ${num(2 * rx)} 0a${num(rx)} ${num(ry)} 0 1 0 ${num(-2 * rx)} 0z`
        }
        case 'rect': {
            const x = a.number('x', 0, where)
            const y = a.number('y', 0, where)
            const width = a.number('width', 0, where)
            const height = a.number('height', 0, where)
            const rx = Math.min(a.number('rx', 0, where), width / 2)
            const ry = Math.min(a.number('ry', rx, where), height / 2)
            if (!rx && !ry) return `M${num(x)} ${num(y)}h${num(width)}v${num(height)}h${num(-width)}z`
            const ix = num(width - 2 * rx)
            const iy = num(height - 2 * ry)
            return [
                `M${num(x + rx)} ${num(y)}`,
                `h${ix}a${num(rx)} ${num(ry)} 0 0 1 ${num(rx)} ${num(ry)}`,
                `v${iy}a${num(rx)} ${num(ry)} 0 0 1 ${num(-rx)} ${num(ry)}`,
                `h${num(-ix)}a${num(rx)} ${num(ry)} 0 0 1 ${num(-rx)} ${num(-ry)}`,
                `v${num(-iy)}a${num(rx)} ${num(ry)} 0 0 1 ${num(rx)} ${num(-ry)}z`,
            ].join('')
        }
        case 'line':
            return `M${num(a.number('x1', 0, where))} ${num(a.number('y1', 0, where))}` +
                `L${num(a.number('x2', 0, where))} ${num(a.number('y2', 0, where))}`
        case 'polyline':
        case 'polygon': {
            const p = points(a.written('points', where), where)
            const rest = p.slice(2).map((n, i) => (i % 2 === 0 ? 'L' : '') + num(n)).join(' ')
            return `M${num(p[0]!)} ${num(p[1]!)} ${rest}${tag === 'polygon' ? 'z' : ''}`
        }
        default:
            throw new Error(`${where}: <${tag}> is not a shape`)
    }
}

type JsxTagged = ts.JsxElement | ts.JsxSelfClosingElement

/** An attribute's name (`strokeWidth`, or `xlink:href` for a namespaced one). */
function attributeName(name: ts.JsxAttributeName): string {
    return ts.isIdentifier(name) ? name.text : `${name.namespace.text}:${name.name.text}`
}

function opening(node: JsxTagged): ts.JsxOpeningElement | ts.JsxSelfClosingElement {
    return ts.isJsxElement(node) ? node.openingElement : node
}

function tagOf(node: JsxTagged): string {
    const name = opening(node).tagName
    return name.kind === ts.SyntaxKind.Identifier ? name.text : ''
}

function isSvg(node: ts.Node): node is JsxTagged {
    return (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) && tagOf(node as JsxTagged) === 'svg'
}

/** The `<svg>` elements and `createIcon(...)` calls under [node], in source order. */
function drawingsUnder(node: ts.Node): ts.Node[] {
    const found: ts.Node[] = []
    const visit = (child: ts.Node) => {
        if (isSvg(child)) {
            found.push(child)
            return
        }
        if (ts.isCallExpression(child) && ts.isIdentifier(child.expression) && child.expression.text === 'createIcon') {
            found.push(child)
            return
        }
        ts.forEachChild(child, visit)
    }
    ts.forEachChild(node, visit)
    return found
}

/** The `<path>`s a condition picks between (`a ? <path/> : b ? <path/> : <path/>`); none for anything else. */
function branchesOf(expression: ts.Expression): ts.Node[] {
    const unwrapped = ts.isParenthesizedExpression(expression) ? expression.expression : expression
    if (ts.isConditionalExpression(unwrapped)) return [...branchesOf(unwrapped.whenTrue), ...branchesOf(unwrapped.whenFalse)]
    return ts.isJsxElement(unwrapped) || ts.isJsxSelfClosingElement(unwrapped) ? [unwrapped] : []
}

/**
 * The shapes under [roots]: `path`, `circle`, `rect`, `line`, polyline…, inside
 * fragments and bare `<g>`s. A shape the SVG chooses at run time is read off
 * one of its branches: [branch] says which.
 */
function shapesUnder(roots: readonly ts.Node[], where: string, branch = 0): JsxTagged[] {
    const found: JsxTagged[] = []
    const visit = (node: ts.Node) => {
        if (ts.isJsxExpression(node) && node.expression) {
            const branches = branchesOf(node.expression)
            if (branches.length === 0) throw new Error(`${where}: a shape is chosen at run time`)
            const shape = branches[branch]
            if (!shape) throw new Error(`${where}: it draws ${branches.length} shapes by condition; #${branch} does not exist`)
            visit(shape)
            return
        }
        if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
            const tag = tagOf(node)
            if (SHAPES.has(tag)) {
                found.push(node)
                return
            }
            if (IGNORED.has(tag)) return
            if (tag === 'g') {
                // Only a grouping: what it paints with has to reach its shapes the same way.
                const group = Attributes.of(opening(node).attributes)
                for (const name of PAINT_ATTRIBUTES) {
                    if (group.has(name)) throw new Error(`${where}: <g ${name}> is not carried down to its shapes`)
                }
            } else {
                throw new Error(`${where}: <${tag}> inside the icon`)
            }
        }
        ts.forEachChild(node, visit)
    }
    roots.forEach(visit)
    return found
}

function readShape(
    node: JsxTagged,
    svg: { attributes: Attributes; strokeWidth: number },
    where: string,
    computed: { fill?: boolean; stroke?: boolean } = {},
): IconShape {
    const a = Attributes.of(opening(node).attributes)
    for (const name of UNSUPPORTED) {
        if (a.has(name)) throw new Error(`${where}: ${name} is not carried`)
    }
    const fill = a.paint('fill', svg.attributes.paint('fill', true, where, computed.fill), where)
    const stroke = a.paint('stroke', svg.attributes.paint('stroke', false, where, computed.stroke), where)
    const shape: IconShape = { d: shapePath(tagOf(node), a, where) }
    const strokeWidth = a.number('strokeWidth', svg.strokeWidth, where)
    const iconFill = svg.attributes.paint('fill', true, where, computed.fill)
    const iconStroke = svg.attributes.paint('stroke', false, where, computed.stroke)
    if (fill !== iconFill) shape.fill = fill
    if (stroke !== iconStroke) shape.stroke = stroke
    if (stroke && strokeWidth !== svg.strokeWidth) shape.strokeWidth = strokeWidth
    if (stroke) {
        if (a.has('strokeLinecap')) shape.strokeLinecap = a.linecap(where)
        if (a.has('strokeLinejoin')) shape.strokeLinejoin = a.linejoin(where)
    }
    const opacity = a.opacity('opacity', where)
    if (opacity !== 1) shape.opacity = opacity
    if (fill) {
        const fillOpacity = a.opacity('fillOpacity', where)
        if (fillOpacity !== 1) shape.fillOpacity = fillOpacity
    }
    if (stroke) {
        const strokeOpacity = a.opacity('strokeOpacity', where)
        if (strokeOpacity !== 1) shape.strokeOpacity = strokeOpacity
    }
    const rule = a.written('fillRule', where) ?? a.written('clip-rule', where)
    if (rule === 'evenodd') shape.evenOdd = true
    else if (rule !== undefined && rule !== 'nonzero') throw new Error(`${where}: fill-rule="${rule}"`)
    return shape
}

function iconOf(
    svg: { attributes: Attributes; content: readonly ts.Node[] },
    where: string,
    computed: { fill?: boolean; stroke?: boolean } = {},
    branch = 0,
): IconData {
    const a = svg.attributes
    for (const name of UNSUPPORTED) {
        if (a.has(name)) throw new Error(`${where}: <svg ${name}> is not carried`)
    }
    if (a.has('opacity')) throw new Error(`${where}: <svg opacity> is not carried`)
    const box = String(a.written('viewBox', where) ?? '0 0 24 24').trim().split(/\s+/).map(Number)
    if (box.length !== 4 || box.some((n) => !Number.isFinite(n)) || box[2]! <= 0 || box[3]! <= 0) {
        throw new Error(`${where}: viewBox="${a.written('viewBox', where)}"`)
    }
    const strokeWidth = a.number('strokeWidth', 1, where)
    const stroked = a.paint('stroke', false, where, computed.stroke)
    const icon: IconData = {
        $source: where,
        viewBox: [box[0]!, box[1]!, box[2]!, box[3]!],
        fill: a.paint('fill', true, where, computed.fill),
        strokeWidth: stroked ? strokeWidth : null,
        strokeLinecap: a.linecap(where),
        strokeLinejoin: a.linejoin(where),
        shapes: [],
    }
    icon.shapes = shapesUnder(svg.content, where, branch).map((node) => readShape(node, { attributes: a, strokeWidth }, where, computed))
    if (icon.shapes.length === 0) throw new Error(`${where}: no shapes`)
    return icon
}

function functionsUnder(node: ts.Node): ts.FunctionDeclaration[] {
    const found: ts.FunctionDeclaration[] = []
    const visit = (child: ts.Node) => {
        if (ts.isFunctionDeclaration(child) && child.name) found.push(child)
        ts.forEachChild(child, visit)
    }
    visit(node)
    return found
}

/** `createIcon(<shapes>, props, strokeWidth)`: the shapes, painted as the icon's own `<svg>` paints them. */
function iconOfCreateIcon(
    call: ts.CallExpression,
    source: ts.SourceFile,
    content: ts.Node,
    where: string,
    computed: { fill?: boolean; stroke?: boolean } = {},
): IconData {
    const definition = functionsUnder(source).find((fn) => fn.name?.text === 'createIcon')
    const svg = definition?.body && drawingsUnder(definition.body).find(isSvg)
    if (!svg) throw new Error(`${where}: createIcon() draws no <svg>`)
    const attributes = Attributes.of(opening(svg).attributes)
    if (attributes.values.get('strokeWidth') === undefined) {
        // `strokeWidth={strokeWidth}`: the parameter's value, from the call or from its default.
        const attribute = opening(svg).attributes.properties.find(
            (property): property is ts.JsxAttribute => ts.isJsxAttribute(property) && attributeName(property.name) === 'strokeWidth',
        )
        const expression = attribute?.initializer && ts.isJsxExpression(attribute.initializer) ? attribute.initializer.expression : undefined
        const parameterName = expression && ts.isIdentifier(expression) ? expression.text : undefined
        const argument = call.arguments[2]
        const parameter = definition!.parameters.find((p) => parameterName !== undefined && ts.isIdentifier(p.name) && p.name.text === parameterName)
        const own = argument && ts.isNumericLiteral(argument) ? Number(argument.text)
            : parameter?.initializer && ts.isNumericLiteral(parameter.initializer) ? Number(parameter.initializer.text)
                : undefined
        if (own === undefined) throw new Error(`${where}: strokeWidth is computed at run time`)
        attributes.values.set('strokeWidth', own)
    }
    return iconOf({ attributes, content: [content] }, where, computed)
}

/** One icon, read from the web client's JSX. [files] caches parsed sources across calls. */
export function readIcon(source: IconSource, files = new Map<string, ts.SourceFile>()): Icon {
    const path = join(webDir(), 'src', source.file)
    let parsed = files.get(path)
    if (!parsed) {
        const text = readFileSync(path, 'utf8')
        parsed = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
        files.set(path, parsed)
    }
    const fn = functionsUnder(parsed).find((candidate) => candidate.name?.text === source.component)
    if (!fn?.body) throw new Error(`${source.component} is not a function in ${source.file}`)
    const where = `${source.component} in ${source.file}`
    const drawings = drawingsUnder(fn.body)
    const drawing = drawings[source.nth ?? 0]
    if (!drawing) throw new Error(`${where}: it draws ${drawings.length} icon(s); #${source.nth ?? 0} does not exist`)
    let icon: IconData
    if (ts.isCallExpression(drawing)) {
        if (!drawing.arguments[0]) throw new Error(`${where}: createIcon() without shapes`)
        icon = iconOfCreateIcon(drawing, parsed, drawing.arguments[0], where, { fill: source.fill, stroke: source.stroke })
    } else {
        const computed = { fill: source.fill, stroke: source.stroke }
        icon = iconOf(
            { attributes: Attributes.of(opening(drawing as JsxTagged).attributes), content: ts.isJsxElement(drawing) ? drawing.children : [] },
            where,
            computed,
            source.branch,
        )
    }
    return { ...icon, $source: `${source.file} ${source.component}`, id: source.id, component: source.component, file: source.file }
}

export function buildIconModel(): IconModel {
    const files = new Map<string, ts.SourceFile>()
    const ids = new Set<string>()
    const names = new Set<string>()
    const icons: Icon[] = ICONS.map((source) => {
        if (ids.has(source.id)) throw new Error(`two icons named ${source.id}`)
        ids.add(source.id)
        const name = kotlinName(source.id)
        if (names.has(name)) throw new Error(`${source.id}: ${name} is already an icon's Kotlin name`)
        names.add(name)
        return readIcon(source, files)
    })
    return { icons }
}

// ------------------------------------------------------------------- writing --

export function kebab(name: string): string {
    return name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase()
}

/** `sort-filter` → `SortFilter`. */
export function kotlinName(id: string): string {
    return id.split('-').map((part) => part[0]!.toUpperCase() + part.slice(1)).join('')
}

export function renderIconsJson(model: IconModel): string {
    const icons: Record<string, unknown> = {}
    for (const icon of model.icons) {
        const out: Record<string, unknown> = { $source: icon.$source, viewBox: icon.viewBox }
        Object.assign(out, {
            fill: icon.fill,
            strokeWidth: icon.strokeWidth,
            strokeLinecap: icon.strokeLinecap,
            strokeLinejoin: icon.strokeLinejoin,
            shapes: icon.shapes.map((shape) => {
                const written: Record<string, unknown> = { d: shape.d }
                for (const key of ['fill', 'stroke', 'strokeWidth', 'strokeLinecap', 'strokeLinejoin', 'opacity', 'fillOpacity', 'strokeOpacity', 'evenOdd'] as const) {
                    if (shape[key] !== undefined) written[key] = shape[key]
                }
                return written
            }),
        })
        icons[icon.id] = out
    }
    return JSON.stringify({
        $description: "The web client's icons as SVG path data, for the native clients. Generated from web/src by `bun run gen:icons`; do not edit.",
        icons,
    }, null, 2) + '\n'
}

const float = (value: number): string => `${Math.round(value * 1e4) / 1e4}f`
const capLiteral = (cap: Linecap): string => cap === 'round' ? 'StrokeCap.Round' : cap === 'square' ? 'StrokeCap.Square' : 'StrokeCap.Butt'
const joinLiteral = (join: Linejoin): string => join === 'round' ? 'StrokeJoin.Round' : join === 'bevel' ? 'StrokeJoin.Bevel' : 'StrokeJoin.Miter'

function shapeLiteral(shape: IconShape): string {
    const args = [JSON.stringify(shape.d)]
    // What differs from the icon's own painting; the rest is the icon's.
    if (shape.fill !== undefined) args.push(`fill = ${shape.fill}`)
    if (shape.stroke !== undefined) args.push(`stroke = ${shape.stroke}`)
    for (const key of ['strokeWidth', 'strokeLinecap', 'strokeLinejoin', 'opacity', 'fillOpacity', 'strokeOpacity'] as const) {
        const value = shape[key]
        if (value === undefined) continue
        const argument = { strokeWidth: 'strokeWidth', strokeLinecap: 'cap', strokeLinejoin: 'join', opacity: 'alpha', fillOpacity: 'fillAlpha', strokeOpacity: 'strokeAlpha' }[key]
        args.push(`${argument} = ${
            key === 'strokeLinecap' ? capLiteral(value as Linecap) : key === 'strokeLinejoin' ? joinLiteral(value as Linejoin) : float(value as number)}`)
    }
    if (shape.evenOdd) args.push('evenOdd = true')
    return `shape(${args.join(', ')})`
}

/** One icon's spec; what it does not say is the default `spec()` assumes. */
function kotlinSpec(icon: Icon): string[] {
    const [, , width] = icon.viewBox
    const args = [`"${kotlinName(icon.id)}"`]
    if (width !== 24) args.push(`viewport = ${float(width)}`)
    if (icon.fill) args.push('fill = true')
    if (icon.strokeWidth !== null) args.push(`stroke = ${float(icon.strokeWidth)}`)
    if (icon.strokeLinecap !== 'butt') args.push(`cap = ${capLiteral(icon.strokeLinecap)}`)
    if (icon.strokeLinejoin !== 'miter') args.push(`join = ${joinLiteral(icon.strokeLinejoin)}`)
    const shapes = icon.shapes.map((shape) => shapeLiteral(shape))
    const doc = `        /** \`${icon.component}\` — \`${icon.file}\`. */`
    if (shapes.length === 1) return [doc, `        val ${kotlinName(icon.id)} = spec(${args.join(', ')}, shapes = arrayOf(${shapes[0]}))`, '']
    return [
        doc,
        `        val ${kotlinName(icon.id)} = spec(`,
        `            ${args.join(', ')},`,
        `            shapes = arrayOf(`,
        ...shapes.map((shape) => `                ${shape},`),
        `            ),`,
        `        )`,
        ``,
    ]
}

/**
 * The icons for Android: one spec each — the data the parity test reads —
 * and a lazily built `ImageVector` per spec.
 */
export function renderKotlin(model: IconModel): string {
    return [
        '// GENERATED FILE — DO NOT EDIT.',
        '//',
        "// The web client's icons, read from its JSX: the shared set in",
        '// components/icons.tsx and the glyphs of the surfaces a phone shows. Regenerate',
        '// from the repo root with `bun run gen:icons`. Two suites go red when this file',
        '// drifts from the web: web `src/hooks/designIcons.test.ts`, and',
        '// `HapiIconsParityTest`, which checks every spec below against',
        '// shared/icons/hapi-icons.json.',
        '//',
        '// An icon is its viewBox (24 units square unless it says otherwise) with the',
        "// SVG's shapes as paths, stroked or filled the way the SVG paints them. Every",
        '// paint is black: the Icon that draws it supplies the color (currentColor).',
        'package app.hapi.companion.ui.components',
        '',
        'import androidx.compose.ui.graphics.StrokeCap',
        'import androidx.compose.ui.graphics.StrokeJoin',
        'import androidx.compose.ui.graphics.vector.ImageVector',
        '',
        "/** The web client's icons, in its own outlines. `shared/icons/README.md` says where each comes from. */",
        'object HapiIcons {',
        '',
        ...model.icons.map((icon) => `    val ${kotlinName(icon.id)}: ImageVector by lazy { webIcon(Specs.${kotlinName(icon.id)}) }`),
        '',
        '    /** Every spec by the icon\'s name in `shared/icons/hapi-icons.json`; `HapiIconsParityTest` reads it. */',
        '    internal val specs: Map<String, WebIconSpec> = mapOf(',
        ...model.icons.map((icon) => `        "${icon.id}" to Specs.${kotlinName(icon.id)},`),
        '    )',
        '',
    '    private object Specs {',
        ...model.icons.flatMap(kotlinSpec),
        '    }',
        '}',
        '',
    ].join('\n')
}

// ------------------------------------------------------------------ CLI entry --

export interface GenerateOptions {
    /** Compare with the files on disk instead of writing them. */
    check?: boolean
}

export function generateIcons(options: GenerateOptions = {}): void {
    const model = buildIconModel()
    const paths = iconPaths()
    const outputs: [string, string][] = [
        [paths.json, renderIconsJson(model)],
        [paths.kotlin, renderKotlin(model)],
    ]
    const stale: string[] = []
    for (const [file, content] of outputs) {
        if (options.check) {
            if (existsSync(file) && readFileSync(file, 'utf8') === content) continue
            stale.push(file)
            continue
        }
        mkdirSync(dirname(file), { recursive: true })
        writeFileSync(file, content)
    }
    const shapes = model.icons.reduce((sum, icon) => sum + icon.shapes.length, 0)
    console.log(`${options.check ? (stale.length ? 'stale' : 'up to date') : 'wrote'}: ${model.icons.length} icons, ${shapes} shapes → ${paths.json}, ${paths.kotlin}`)
    if (stale.length) process.exit(1)
}
