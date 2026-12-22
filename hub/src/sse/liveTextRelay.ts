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
/** How long open streams outlive their CLI's connection. */
const PRODUCER_GRACE_MS = 10_000

type Timer = ReturnType<typeof setTimeout>

/**
 * Passes live text from a CLI to the clients looking at its session. Nothing
 * here touches the database. Text is kept in memory only while the session is
 * watched, so that further viewers and reconnects can catch up.
 */
export class LiveTextRelay {
    private readonly streams = new Map<string, Map<string, { kind: LiveTextKind; text: string }>>()
    /** The connection each session's open streams came from. */
    private readonly producers = new Map<string, string>()
    private readonly watched = new Set<string>()
    private readonly unwatchTimers = new Map<string, Timer>()
    private readonly producerTimers = new Map<string, Timer>()

    constructor(
        private readonly sse: SSEManager,
        private readonly sendWatch: (sessionId: string, active: boolean) => void
    ) {
        sse.setLiveSource({
            onViewersChanged: (sessionId, viewers) => this.handleViewers(sessionId, viewers),
            snapshot: (sessionId) => [...this.streams.get(sessionId) ?? []].map(([streamId, stream]) => ({
                type: 'message-delta', sessionId, streamId, kind: stream.kind, offset: 0, text: stream.text
            }))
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
        if (text === null || text === current?.text) return
        if (text.length > LIVE_TEXT_MAX_CHARS) {
            this.handleEnd(sessionId, delta.streamId)
            return
        }
        if (!streams) this.streams.set(sessionId, streams = new Map())
        streams.set(delta.streamId, { kind: delta.kind, text })
        const { streamId, kind, offset } = delta
        this.sse.broadcastLive(sessionId, { type: 'message-delta', sessionId, streamId, kind, offset, text: delta.text })
    }

    handleEnd(sessionId: string, streamId: string): void {
        if (!this.drop(sessionId, streamId)) return
        this.sse.broadcastLive(sessionId, { type: 'message-delta-end', sessionId, streamId })
    }

    /** Clients drop these themselves when the completed message reaches them. */
    handleCompleted(sessionId: string, streamIds: string[]): void {
        for (const streamId of streamIds) this.drop(sessionId, streamId)
    }

    clear(sessionId: string): void {
        this.clearTimer(this.producerTimers, sessionId)
        this.producers.delete(sessionId)
        for (const streamId of [...this.streams.get(sessionId)?.keys() ?? []]) this.handleEnd(sessionId, streamId)
    }

    handleProducerGone(producer: string): void {
        for (const [sessionId, current] of this.producers) {
            if (current !== producer) continue
            this.setTimer(this.producerTimers, sessionId, PRODUCER_GRACE_MS, () => this.clear(sessionId))
        }
    }

    stop(): void {
        for (const timers of [this.unwatchTimers, this.producerTimers]) {
            for (const timer of timers.values()) clearTimeout(timer)
            timers.clear()
        }
        this.streams.clear()
        this.producers.clear()
        this.watched.clear()
    }

    private handleViewers(sessionId: string, viewers: number): void {
        this.clearTimer(this.unwatchTimers, sessionId)
        if (viewers > 0) {
            if (this.watched.has(sessionId)) return
            this.watched.add(sessionId)
            this.sendWatch(sessionId, true)
            return
        }
        if (!this.watched.has(sessionId)) return
        this.setTimer(this.unwatchTimers, sessionId, UNWATCH_DELAY_MS, () => {
            this.watched.delete(sessionId)
            this.clear(sessionId)
            this.sendWatch(sessionId, false)
        })
    }

    private drop(sessionId: string, streamId: string): boolean {
        const streams = this.streams.get(sessionId)
        if (!streams?.delete(streamId)) return false
        if (streams.size === 0) this.streams.delete(sessionId)
        return true
    }

    private setTimer(timers: Map<string, Timer>, sessionId: string, ms: number, run: () => void): void {
        this.clearTimer(timers, sessionId)
        const timer = setTimeout(() => {
            timers.delete(sessionId)
            run()
        }, ms)
        timer.unref?.()
        timers.set(sessionId, timer)
    }

    private clearTimer(timers: Map<string, Timer>, sessionId: string): void {
        clearTimeout(timers.get(sessionId))
        timers.delete(sessionId)
    }
}
