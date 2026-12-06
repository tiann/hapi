// Per-terminal scrollback buffer for the user (remote) terminal output.
//
// A web client whose socket drops and reconnects re-subscribes with the SAME
// terminalId (held in a ref across transient reconnects), so we keep a rolling
// buffer per terminal to replay the current content immediately instead of
// showing a black screen until the next keystroke or output.
//
// The buffer is keyed by sessionId + terminalId (not sessionId alone): a session
// may have several independent terminals open at once (each a separate shell
// PTY, up to maxTerminalsPerSession), so keying by session alone would mix one
// shell's output into another and replay it into a terminal that never ran it.
//
// Backed by a chunk ring (O(1) amortized append, bounded to 256 KiB) so high-rate
// PTY output never triggers repeated 256 KiB string concatenations per chunk.

const MAX_BUFFER_BYTES = 256 * 1024

type ChunkRing = {
    chunks: string[]
    head: number
    totalLength: number
}

const buffers = new Map<string, ChunkRing>()

const keyFor = (sessionId: string, terminalId: string): string => `${sessionId}:${terminalId}`

export function appendUserTerminalOutput(sessionId: string, terminalId: string, data: string): void {
    if (!data) return
    const key = keyFor(sessionId, terminalId)
    let ring = buffers.get(key)
    if (!ring) {
        ring = { chunks: [], head: 0, totalLength: 0 }
        buffers.set(key, ring)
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

export function getUserTerminalBuffer(sessionId: string, terminalId: string): string {
    const ring = buffers.get(keyFor(sessionId, terminalId))
    if (!ring || ring.totalLength === 0) return ''
    return ring.head === 0 ? ring.chunks.join('') : ring.chunks.slice(ring.head).join('')
}

export function clearUserTerminalBuffer(sessionId: string, terminalId: string): void {
    buffers.delete(keyFor(sessionId, terminalId))
}
