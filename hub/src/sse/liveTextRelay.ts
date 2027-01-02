import {
    applyLiveTextDelta,
    LIVE_TEXT_MAX_CHARS,
    LIVE_TEXT_MAX_STREAMS,
    type LiveTextDelta,
    type LiveTextKind
} from '@hapi/protocol/liveText'
import type { SyncEvent } from '../sync/syncEngine'
import type { SSEManager } from './sseManager'

const UNWATCH_DELAY_MS = 5_000

type Timer = ReturnType<typeof setTimeout>

/**
 * Passes live text from a CLI to the clients looking at its session. Nothing
 * here touches the database. The CLI sends only while the session is watched.
 * Open streams stay in memory for viewers that join or return, until the stream
 * completes, another connection writes the session, or the session ends. After a
 * crash this is the only copy: best effort, never stored, and kept until the
 * next CLI connects to the session.
 */
export class LiveTextRelay {
    private readonly streams = new Map<string, Map<string, { kind: LiveTextKind; text: string }>>()
    /** The connection each session's open streams came from. */
    private readonly producers = new Map<string, string>()
    /** Sessions whose open streams were left behind by a crash. */
    private readonly crashed = new Set<string>()
    private readonly watched = new Set<string>()
    private readonly unwatchTimers = new Map<string, Timer>()

    constructor(
        private readonly sse: SSEManager,
        private readonly sendWatch: (sessionId: string, active: boolean) => void
    ) {
        sse.setLiveSource({
            onViewersChanged: (sessionId, viewers) => this.handleViewers(sessionId, viewers),
            openStreams: (sessionId) => this.streams.get(sessionId)
        })
    }

    isWatched(sessionId: string): boolean {
        return this.watched.has(sessionId)
    }

    handleDelta(sessionId: string, delta: LiveTextDelta, producer: string): void {
        if (!this.watched.has(sessionId)) return
        if (this.producers.get(sessionId) !== producer) {
            // A new connection sends every open stream again from the start.
            this.clear(sessionId)
            this.producers.set(sessionId, producer)
        }
        let streams = this.streams.get(sessionId)
        const current = streams?.get(delta.streamId)
        if (!current && (streams?.size ?? 0) >= LIVE_TEXT_MAX_STREAMS) return
        const text = applyLiveTextDelta(current?.text, delta)
        if (text === null || text.length > LIVE_TEXT_MAX_CHARS) {
            this.handleEnd(sessionId, delta.streamId)
            return
        }
        if (current?.text.startsWith(text)) return
        // Viewers only ever append, so different text has to start over.
        if (current && delta.offset === 0 && !text.startsWith(current.text)) this.handleEnd(sessionId, delta.streamId)
        streams = this.streams.get(sessionId)
        if (!streams) this.streams.set(sessionId, streams = new Map())
        streams.set(delta.streamId, { kind: delta.kind, text })
        // Text from the same connection proves that its CLI is still running.
        this.crashed.delete(sessionId)
        this.sse.sendLive(sessionId)
    }

    handleEnd(sessionId: string, streamId: string): void {
        if (this.drop(sessionId, streamId)) this.sse.endLive(sessionId, streamId)
    }

    /** Clients drop these themselves when the completed message reaches them. */
    handleCompleted(sessionId: string, streamIds: string[]): void {
        for (const streamId of streamIds) {
            if (this.drop(sessionId, streamId)) this.sse.forgetLive(sessionId, streamId)
        }
    }

    handleSessionEvent(event: SyncEvent): void {
        if (event.type !== 'session-removed' && event.type !== 'session-ended') return
        if (event.type === 'session-ended' && event.reason === 'error') {
            // A crashed CLI could not store its unfinished answer, so keep showing it.
            if (this.streams.has(event.sessionId)) this.crashed.add(event.sessionId)
            return
        }
        this.clear(event.sessionId)
    }

    /**
     * A CLI connected to its session. One that only lost its connection sends
     * its open streams again, so viewers keep them. Text from a crash, or text
     * that nobody is reading, has no writer left.
     */
    handleCliConnected(sessionId: string): void {
        if (this.crashed.has(sessionId) || !this.watched.has(sessionId)) this.clear(sessionId)
    }

    clear(sessionId: string): void {
        this.producers.delete(sessionId)
        for (const streamId of [...this.streams.get(sessionId)?.keys() ?? []]) this.handleEnd(sessionId, streamId)
    }

    stop(): void {
        for (const timer of this.unwatchTimers.values()) clearTimeout(timer)
        this.unwatchTimers.clear()
        this.streams.clear()
        this.producers.clear()
        this.crashed.clear()
        this.watched.clear()
    }

    private handleViewers(sessionId: string, viewers: number): void {
        clearTimeout(this.unwatchTimers.get(sessionId))
        this.unwatchTimers.delete(sessionId)
        if (viewers > 0) {
            if (this.watched.has(sessionId)) return
            this.watched.add(sessionId)
            this.sendWatch(sessionId, true)
            return
        }
        if (!this.watched.has(sessionId)) return
        const timer = setTimeout(() => {
            this.unwatchTimers.delete(sessionId)
            this.watched.delete(sessionId)
            this.sendWatch(sessionId, false)
        }, UNWATCH_DELAY_MS)
        timer.unref?.()
        this.unwatchTimers.set(sessionId, timer)
    }

    private drop(sessionId: string, streamId: string): boolean {
        const streams = this.streams.get(sessionId)
        if (!streams?.delete(streamId)) return false
        if (streams.size === 0) {
            this.streams.delete(sessionId)
            this.crashed.delete(sessionId)
        }
        return true
    }
}
