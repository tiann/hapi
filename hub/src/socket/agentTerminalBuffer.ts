// Per-session scrollback buffer for the agent (PTY) terminal output.
//
// Claude's interactive TUI only emits output when something changes. A web
// client that subscribes while the TUI is idle therefore receives nothing and
// shows a black screen until the next keystroke forces a redraw. We keep a
// rolling buffer of recent raw output so a fresh subscriber can be replayed the
// current screen immediately.
//
// The buffer is a byte-bounded chunk ring (O(1) amortized append): the oldest
// bytes are dropped first. The most recent full-screen redraw sequence from the
// TUI is always preserved at the tail, so replaying the buffer reconstructs the
// current screen (older, possibly-truncated escape sequences at the head are
// overwritten by later redraws).

const MAX_BUFFER_BYTES = 256 * 1024

type ChunkRing = {
    chunks: string[]
    head: number
    totalLength: number
}

const buffers = new Map<string, ChunkRing>()

export function appendAgentTerminalOutput(sessionId: string, data: string): void {
    if (!data) return
    let ring = buffers.get(sessionId)
    if (!ring) {
        ring = { chunks: [], head: 0, totalLength: 0 }
        buffers.set(sessionId, ring)
    }
    if (data.length >= MAX_BUFFER_BYTES) {
        ring.chunks = [data.slice(data.length - MAX_BUFFER_BYTES)]
        ring.head = 0
        ring.totalLength = MAX_BUFFER_BYTES
        return
    }
    ring.chunks.push(data)
    ring.totalLength += data.length
    while (ring.totalLength > MAX_BUFFER_BYTES && ring.head < ring.chunks.length) {
        const first = ring.chunks[ring.head]!
        const excess = ring.totalLength - MAX_BUFFER_BYTES
        if (first.length <= excess) {
            ring.totalLength -= first.length
            ring.chunks[ring.head] = ''
            ring.head += 1
        } else {
            ring.chunks[ring.head] = first.slice(excess)
            ring.totalLength -= excess
            break
        }
    }
    if (ring.head > 64 && ring.head * 2 >= ring.chunks.length) {
        ring.chunks = ring.chunks.slice(ring.head)
        ring.head = 0
    }
}

// Replay variant: when a full-screen TUI exits (e.g. an archived agy/bubbletea
// session) it emits an alt-screen-exit (`CSI ? 1049 l`) that restores the empty
// normal screen — so a raw replay would render black. If the buffer's LAST
// alt-screen toggle is an exit (the process ended without re-entering), drop it
// and everything after, leaving the final alt-screen frame visible. Live sessions
// stay in the alt screen (no trailing exit), so this is a no-op for them.
const TRAILING_ALT_EXIT = /\x1b\[\?1049l(?:(?!\x1b\[\?1049h)[\s\S])*$/
export function getAgentTerminalReplay(sessionId: string): string {
    const ring = buffers.get(sessionId)
    if (!ring || ring.totalLength === 0) return ''
    const raw = ring.head === 0 ? ring.chunks.join('') : ring.chunks.slice(ring.head).join('')
    return raw.replace(TRAILING_ALT_EXIT, '')
}

export function clearAgentTerminalBuffer(sessionId: string): void {
    buffers.delete(sessionId)
}
