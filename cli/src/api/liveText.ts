import { LIVE_TEXT_MAX_CHARS, LIVE_TEXT_MAX_STREAMS, type LiveTextDelta, type LiveTextKind } from '@hapi/protocol/liveText'

const FLUSH_INTERVAL_MS = 100

type LiveStream = {
    kind: LiveTextKind
    text: string
    /** Not sent yet. Unused while the stream still owes an offset-0 frame. */
    pending: string
    /** UTF-16 units the hub has, or null when the next frame must start over. */
    sent: number | null
    /** The hub may hold a copy, which then needs an end. */
    announced: boolean
    /** Over a limit: stay silent until the completed message. */
    muted: boolean
}

type LiveTextTransport = {
    /** False while disconnected or backed up; text then waits and merges. */
    ready: () => boolean
    delta: (delta: LiveTextDelta) => void
    end: (streamId: string) => void
}

/**
 * Collects the text an agent is still writing and sends only what is new, at
 * most every 100 ms, and only while someone is looking at the session.
 */
export class LiveTextPublisher {
    private readonly streams = new Map<string, LiveStream>()
    /** Ends that could not be sent while the transport was backed up. */
    private readonly pendingEnds = new Set<string>()
    private watched = false
    private timer: ReturnType<typeof setTimeout> | null = null
    private lastFlushAt = -Infinity

    constructor(private readonly transport: LiveTextTransport) {}

    setWatched(watched: boolean): void {
        this.watched = watched
        // The hub may have lost its copy, so every open stream starts over.
        for (const stream of this.streams.values()) stream.sent = null
        this.flush()
    }

    append(streamId: string, kind: LiveTextKind, text: string): void {
        if (!text) return
        let stream = this.streams.get(streamId)
        if (!stream) {
            stream = { kind, text: '', pending: '', sent: null, announced: false, muted: this.streams.size >= LIVE_TEXT_MAX_STREAMS }
            this.streams.set(streamId, stream)
        }
        if (stream.muted) return
        if (stream.text.length + text.length > LIVE_TEXT_MAX_CHARS) {
            this.sendEnd(streamId, stream)
            // Keep the text: an interrupted turn still has to store what was shown.
            Object.assign(stream, { pending: '', sent: null, muted: true })
            return
        }
        stream.text += text
        if (!this.watched) return
        if (stream.sent !== null) stream.pending += text
        this.schedule()
    }

    /** Like `append`, for agents that hand over the whole text so far, which may also be rewritten. */
    update(streamId: string, kind: LiveTextKind, text: string): void {
        const stream = this.streams.get(streamId)
        if (stream?.muted) return
        if (stream && !text.startsWith(stream.text)) {
            // The hub keeps the longer copy of a stream, so close its copy just before the new text.
            if (stream.announced) this.pendingEnds.add(streamId)
            Object.assign(stream, { text: '', pending: '', sent: null, announced: false })
        }
        this.append(streamId, kind, text.slice(stream?.text.length ?? 0))
    }

    /** The completed message is on its way and replaces these streams. */
    complete(streamIds: Iterable<string>): void {
        for (const streamId of streamIds) {
            this.streams.delete(streamId)
            this.pendingEnds.delete(streamId)
        }
    }

    /** No completed message will follow. */
    discard(streamId: string): void {
        const stream = this.streams.get(streamId)
        if (!stream) return
        this.streams.delete(streamId)
        this.sendEnd(streamId, stream)
    }

    /**
     * Close the open streams because no completed message will come. Returns the
     * answer text that the caller must store so that it does not vanish.
     */
    interrupt(): Array<{ streamId: string; text: string }> {
        const unfinished: Array<{ streamId: string; text: string }> = []
        for (const [streamId, stream] of [...this.streams]) {
            if (stream.kind === 'text' && stream.text.trim()) {
                unfinished.push({ streamId, text: stream.text })
                this.streams.delete(streamId)
                this.pendingEnds.delete(streamId)
            } else {
                this.discard(streamId)
            }
        }
        return unfinished
    }

    private sendEnd(streamId: string, stream: LiveStream): void {
        if (!stream.announced) return
        stream.announced = false
        this.pendingEnds.add(streamId)
        if (this.transport.ready()) this.sendPendingEnds()
        else if (this.watched) this.schedule()
    }

    private sendPendingEnds(): void {
        for (const streamId of this.pendingEnds) this.transport.end(streamId)
        this.pendingEnds.clear()
    }

    private schedule(): void {
        if (this.timer) return
        // The clock can move backwards, so never wait longer than one interval.
        const wait = FLUSH_INTERVAL_MS - Math.max(0, Date.now() - this.lastFlushAt)
        if (wait <= 0) {
            this.flush()
            return
        }
        this.timer = setTimeout(() => {
            this.timer = null
            this.flush()
        }, wait)
        this.timer.unref?.()
    }

    private flush(): void {
        this.lastFlushAt = Date.now()
        if (!this.transport.ready()) {
            if (this.watched && (this.streams.size > 0 || this.pendingEnds.size > 0)) this.schedule()
            return
        }
        this.sendPendingEnds()
        if (!this.watched) return
        for (const [streamId, stream] of this.streams) {
            if (stream.muted) continue
            const offset = stream.sent ?? 0
            let text = stream.sent === null ? stream.text : stream.pending
            // Hold back half of a surrogate pair until the rest arrives.
            const last = text.charCodeAt(text.length - 1)
            const held = last >= 0xd800 && last <= 0xdbff ? text.slice(-1) : ''
            if (held) text = text.slice(0, -1)
            if (!text) continue
            this.transport.delta({ streamId, kind: stream.kind, offset, text })
            stream.sent = offset + text.length
            stream.announced = true
            stream.pending = held
        }
    }
}
