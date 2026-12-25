import { applyLiveTextDelta, getCompletedLiveStreamIds, type LiveTextDelta, type LiveTextKind } from '@hapi/protocol/liveText'
import { MarkdownBlockSplitter } from '@/lib/markdown-block-splitter'

export type LiveTextView = {
    streamId: string
    kind: LiveTextKind
    blocks: readonly string[]
    open: string
    openInFence: boolean
    /** Link reference definitions seen so far. */
    definitions: string
    /** Messages that replace this stream: the settled one, and maybe a partial copy stored before it. */
    completedBy: readonly string[]
}

type LiveStream = { kind: LiveTextKind; text: string; markdown: MarkdownBlockSplitter; completedBy: readonly string[] }
type LiveSession = { streams: Map<string, LiveStream>; views: readonly LiveTextView[]; listeners: Set<() => void> }

const MIN_PUBLISH_INTERVAL_MS = 100
/** Rendering live text may use about a fifth of the main thread. */
const RENDER_COST_FACTOR = 5
const MAX_PUBLISH_INTERVAL_MS = 2_000
/** Removes completed text even when its message is filtered out of the chat. */
const COMPLETED_LINGER_MS = 1_500
const MAX_REMEMBERED_MESSAGES = 200

const NO_VIEWS: readonly LiveTextView[] = []
const sessions = new Map<string, LiveSession>()
const messagesShownLive = new Set<string>()
/** Reasoning panels the reader opened or closed, by stream and later by message. */
const panelsOpen = new Map<string, boolean>()
const dirty = new Set<string>()
let publishTimer: ReturnType<typeof setTimeout> | null = null
let lastPublishAt = 0
let publishIntervalMs = MIN_PUBLISH_INTERVAL_MS

function getSession(sessionId: string): LiveSession {
    let session = sessions.get(sessionId)
    if (!session) sessions.set(sessionId, session = { streams: new Map(), views: NO_VIEWS, listeners: new Set() })
    return session
}

function publish(): void {
    publishTimer = null
    lastPublishAt = Date.now()
    const sessionIds = [...dirty]
    dirty.clear()
    for (const sessionId of sessionIds) {
        const session = sessions.get(sessionId)
        if (!session) continue
        session.views = session.streams.size === 0 ? NO_VIEWS : [...session.streams].map(([streamId, stream]) => ({
            streamId,
            kind: stream.kind,
            blocks: stream.markdown.blocks,
            open: stream.markdown.open,
            openInFence: stream.markdown.inFence,
            definitions: stream.markdown.definitions,
            completedBy: stream.completedBy
        }))
        for (const listener of session.listeners) listener()
        if (session.streams.size === 0 && session.listeners.size === 0) sessions.delete(sessionId)
    }
}

function schedulePublish(sessionId: string): void {
    dirty.add(sessionId)
    if (publishTimer !== null) return
    // The clock can move backwards, so never wait longer than one interval.
    const elapsed = Math.max(0, Date.now() - lastPublishAt)
    publishTimer = setTimeout(publish, Math.max(0, publishIntervalMs - elapsed))
}

export function applyLiveText(sessionId: string, delta: LiveTextDelta): void {
    const { streams } = getSession(sessionId)
    const current = streams.get(delta.streamId)
    const text = applyLiveTextDelta(current?.text, delta)
    if (text === null) {
        // A gap: wait for the next full copy or the completed message.
        if (streams.delete(delta.streamId)) schedulePublish(sessionId)
        return
    }
    if (text === current?.text) return
    if (current && text.startsWith(current.text)) {
        current.markdown.append(text.slice(current.text.length))
        current.text = text
    } else {
        const markdown = new MarkdownBlockSplitter()
        markdown.append(text)
        // The same object, so that a message that already replaced this stream still hides and ends it.
        if (current) Object.assign(current, { text, markdown })
        else streams.set(delta.streamId, { kind: delta.kind, text, markdown, completedBy: [] })
    }
    schedulePublish(sessionId)
}

export function endLiveText(sessionId: string, streamId: string): void {
    if (sessions.get(sessionId)?.streams.delete(streamId)) schedulePublish(sessionId)
}

/** Marks streams as replaced. They stay visible until the chat shows `message`. */
export function completeLiveText(sessionId: string, message: { id: string; content: unknown }): void {
    const session = sessions.get(sessionId)
    if (!session) return
    let completed = false
    for (const streamId of getCompletedLiveStreamIds(message.content)) {
        const stream = session.streams.get(streamId)
        // A reconnect drops the stream, but its last view can still be on screen.
        if (!stream && !session.views.some((view) => view.streamId === streamId)) continue
        completed = true
        messagesShownLive.add(message.id)
        if (messagesShownLive.size > MAX_REMEMBERED_MESSAGES) {
            messagesShownLive.delete(messagesShownLive.values().next().value!)
        }
        const open = panelsOpen.get(streamId)
        if (open !== undefined) rememberPanelOpen(message.id, open)
        if (!stream) continue
        stream.completedBy = [...stream.completedBy, message.id]
        setTimeout(() => {
            if (session.streams.get(streamId) === stream) endLiveText(sessionId, streamId)
        }, COMPLETED_LINGER_MS)
    }
    if (!completed) return
    // Publish now: the view must know before the chat renders the message.
    dirty.add(sessionId)
    if (publishTimer !== null) clearTimeout(publishTimer)
    publish()
}

/** True when the reader already watched this message being written. */
export function wasShownLive(messageId: string | undefined): boolean {
    return messageId !== undefined && messagesShownLive.has(messageId)
}

export function rememberPanelOpen(id: string, open: boolean): void {
    panelsOpen.set(id, open)
    if (panelsOpen.size > MAX_REMEMBERED_MESSAGES) panelsOpen.delete(panelsOpen.keys().next().value!)
}

export function getPanelOpen(id: string | undefined): boolean | undefined {
    return id === undefined ? undefined : panelsOpen.get(id)
}

export function resetLiveText(sessionId: string): void {
    const session = sessions.get(sessionId)
    if (!session || session.streams.size === 0) return
    session.streams.clear()
    schedulePublish(sessionId)
}

/** Slower renders lower the update rate. */
export function reportLiveTextRenderCost(ms: number): void {
    publishIntervalMs = Math.min(MAX_PUBLISH_INTERVAL_MS, Math.max(MIN_PUBLISH_INTERVAL_MS, ms * RENDER_COST_FACTOR))
}

export function getLiveText(sessionId: string): readonly LiveTextView[] {
    return sessions.get(sessionId)?.views ?? NO_VIEWS
}

export function subscribeLiveText(sessionId: string, listener: () => void): () => void {
    const session = getSession(sessionId)
    session.listeners.add(listener)
    return () => {
        session.listeners.delete(listener)
        if (session.listeners.size === 0 && session.streams.size === 0) sessions.delete(sessionId)
    }
}
