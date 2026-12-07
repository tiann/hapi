/**
 * Structural-first classifier for cursor-agent failure signals.
 *
 * Sources, in priority order:
 *   1. JSON-RPC rejection on session/prompt (structural: thrown Error from
 *      `@zed-industries/agent-client-protocol` SDK or transport close).
 *   2. Stderr lines parsed by AcpStdioTransport into typed AcpStderrError.
 *   3. Text in agent/message events (last-resort fallback, brittle by nature
 *      because cursor-agent stringifies internal errors as plain prose).
 *
 * The text fallback (1)-(3) only fires when no structural signal already
 * classified the turn. Each source carries a `source` tag so the operator
 * (and tests) can tell where the classification came from.
 */
export type CursorAgentStreamFailureKind =
    // --- text/agent-message classifier kinds (legacy, fallback) ---
    | 'quota_exhausted'
    | 'canceled'
    | 'deadline_exceeded'
    | 'unavailable'
    | 'connection_stalled'
    | 'internal'              // RetriableError: [internal] (Cursor-labeled hiccup)
    | 'context_window'
    | 'capacity_exhausted'
    | 'unknown_t_prefix'
    // --- structural kinds ---
    | 'transport_closed'      // ACP transport closed mid-turn (WritableIterable, etc.)
    | 'rpc_timeout'           // sendRequest timeout
    | 'rpc_error'             // JSON-RPC error response from the agent
    | 'agent_crashed'         // process exit during in-flight prompt
    | 'rate_limited'          // stderr-derived rate limit
    | 'auth_failed'           // stderr-derived authentication failure
    | 'model_not_found'       // stderr-derived model-not-found
    | 'unknown_stderr'        // stderr line classified as error but not typed
    | 'prompt_failed'         // catch-all for prompt rejections

export type CursorAgentStreamFailureSource = 'rpc' | 'stderr' | 'text'

export type CursorAgentStreamFailure = {
    kind: CursorAgentStreamFailureKind
    transient: boolean
    raw: string
    source: CursorAgentStreamFailureSource
}

type Pattern = {
    test: (text: string) => boolean
    kind: CursorAgentStreamFailureKind
    transient: boolean
}

// Patterns are anchored to the start of A LINE (multiline `m` flag), not
// just start-of-string. Three real cursor-agent failure shapes drove this:
//
//   1. Whole-body emit (session b52b9117, 2026-06-12):
//        "\n\nError: T: WritableIterable is closed"
//      -- start of message, after leading whitespace.
//
//   2. Mid-stream append (session e7d9b44b, 2026-06-13):
//        "Three of the four hit Codex's usage limit (#151, #153, #155) -
//         no code review delivered. Only #157 actually got reviewed.
//         Let me pull the inline comments to see Codex's specific
//         suggestions:\n\nError: T: [resource_exhausted] Error"
//      -- cursor-agent appended the gRPC status to the END of an in-flight
//      text stream rather than rejecting the prompt. Start-of-line `m`
//      anchor catches this: the `\n\n` separator means `Error: T:` is at
//      the start of a new line. Pure start-of-string anchoring missed it.
//
//   3. Prose that DESCRIBES the patterns (2026-06-12 self-own):
//        "Triggers on:\n  - Error: T: [resource_exhausted]\n  - ..."
//      -- each bullet line starts with whitespace+dash, NOT with "Error:".
//      Multiline `^Error:` rejects it.
//
//   4. RetriableError prefix (session 0e04ebe7, 2026-06-20):
//        "\n\nError: RetriableError: [canceled] http/2 stream closed..."
//      -- same gRPC bracket notation as `Error: T:` but cursor-agent
//      sometimes stringifies via RetriableError instead. Still a Cursor
//      ACP session; HAPI persists agent messages in a codex-shaped
//      envelope (`convertAgentMessage`) which is NOT the Codex runner.
//
// The diagnostic strength is in the `[snake_case]` bracket form (gRPC's
// stable status notation) and `Error: T:` prefix - both characteristic of
// cursor-agent's runtime stringification, rare in genuine prose. The
// catch-all `Error: T:` is intentionally narrow enough that benign mention
// would have to literally start a line with "Error: T:" - documented
// trade-off, the false-positive surface is small and recoverable
// (operator dismisses banner). The miss surface (this exact failure
// class going unflagged) is much worse.
// `^[ \t]*` allows horizontal whitespace before the marker (covers
// session b52b9117's "  Error: T: [canceled]" wire format with leading
// spaces). It does NOT allow `\n` consumption, so multi-line strings
// only match where the marker actually sits at the start of a line.
// Bullet-list prose like "  - Error: T: ..." still rejects: after
// `[ \t]*` consumes the spaces, the next char is `-`, not `Error`.
const PATTERNS: Pattern[] = [
    // RetriableError resource_exhausted is auto-bridgeable: cursor-agent
    // labeled the failure RetriableError, so mark transient:true. Keep the
    // `Error: T:` form (and stderr quota_exceeded mapping) non-transient —
    // those are harder quota / capacity stops, not hiccups.
    {
        test: (t) => /^[ \t]*Error: RetriableError: \[resource_exhausted\]/im.test(t),
        kind: 'quota_exhausted',
        transient: true
    },
    {
        test: (t) => /^[ \t]*Error: T: \[resource_exhausted\]/im.test(t),
        kind: 'quota_exhausted',
        transient: false
    },
    {
        test: (t) => /^[ \t]*Error: T: \[canceled\]/im.test(t)
            || /^[ \t]*Error: RetriableError: \[canceled\]/im.test(t),
        kind: 'canceled',
        transient: true
    },
    {
        test: (t) => /^[ \t]*Error: T: \[deadline_exceeded\]/im.test(t)
            || /^[ \t]*Error: RetriableError: \[deadline_exceeded\]/im.test(t),
        kind: 'deadline_exceeded',
        transient: true
    },
    {
        test: (t) => /^[ \t]*Error: T: \[unavailable\]/im.test(t)
            || /^[ \t]*Error: RetriableError: \[unavailable\]/im.test(t),
        kind: 'unavailable',
        transient: true
    },
    {
        test: (t) => /^[ \t]*Error: T: Connection stalled/im.test(t)
            || /^[ \t]*Error: RetriableError: Connection stalled/im.test(t)
            // cursor-agent's own wording for a dropped upstream stream (#2820):
            // "Stream ended without turnEnded — connection likely dropped mid-stream"
            || /^[ \t]*Error: (?:T|RetriableError): Stream ended without turnEnded/im.test(t),
        kind: 'connection_stalled',
        transient: true
    },
    // RetriableError [internal] only — Cursor labeled the failure retriable
    // (dogfood 2026-09-08: "No exec result"). Keep Error: T: [internal] on
    // the non-transient catch-all, same split as resource_exhausted.
    {
        test: (t) => /^[ \t]*Error: RetriableError: \[internal\]/im.test(t),
        kind: 'internal',
        transient: true
    },
    {
        test: (t) => /^[ \t]*Gemini prompt failed:.*token count exceeds/im.test(t),
        kind: 'context_window',
        transient: false
    },
    {
        test: (t) => /^[ \t]*Gemini prompt failed:.*exhausted your capacity/im.test(t),
        kind: 'capacity_exhausted',
        transient: false
    },
    // catch-all for unknown `Error: T:` / `Error: RetriableError:` prefixes — placed last
    {
        test: (t) => /^[ \t]*Error: T:/im.test(t)
            || /^[ \t]*Error: RetriableError:/im.test(t),
        kind: 'unknown_t_prefix',
        transient: false
    }
]

/**
 * Returns a failure descriptor when the message text matches a known
 * cursor-agent inline model error pattern, or null for benign messages.
 *
 * NOTE: this is the LAST-RESORT fallback. Prefer structural signals
 * (classifyAcpRpcRejection, mapAcpStderrToFailure) — they fire before
 * this path runs and are not subject to false positives from prose that
 * happens to match the pattern shape.
 */
/** Drop closed markdown fenced regions so quoted Error: T: examples are not
 *  classified. Tracks opener char + length (four-backtick outer ≠ closed by
 *  inner ```). Unclosed fences are restored at EOF so a truncated generation
 *  that ends with Error: T: is still classifiable. */
function stripMarkdownFences(text: string): string {
    const visible: string[] = []
    let fence: { char: '`' | '~'; length: number; buffered: string[] } | null = null
    for (const line of text.split(/\r?\n/)) {
        const match = line.match(/^[ \t]{0,3}(`{3,}|~{3,})/)
        if (!match) {
            if (fence) {
                fence.buffered.push(line)
            } else {
                visible.push(line)
            }
            continue
        }
        const marker = match[1]!
        const char = marker[0]! as '`' | '~'
        if (!fence) {
            fence = { char, length: marker.length, buffered: [line] }
            continue
        }
        fence.buffered.push(line)
        // Closers are bare markers only (no info string like ```ts).
        const close = line.match(/^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/)
        if (
            close
            && close[1]![0] === fence.char
            && close[1]!.length >= fence.length
        ) {
            fence = null
        }
    }
    if (fence) {
        visible.push(...fence.buffered)
    }
    return visible.join('\n')
}

/** Drop CommonMark indented-code lines so quoted Error: T: examples are not
 *  treated as live wire failures. Tab stops of 4: 4+ spaces, or 0–3 spaces
 *  then a tab. Keep bare 1–3 space prefixes — real ACP emits sometimes pad. */
function stripIndentedCode(text: string): string {
    return text
        .split(/\r?\n/)
        .filter((line) => !/^(?: {4,}| {0,3}\t)/.test(line))
        .join('\n')
}

export function classifyCursorAgentMessage(text: string): CursorAgentStreamFailure | null {
    const candidate = stripIndentedCode(stripMarkdownFences(text))
    for (const pattern of PATTERNS) {
        if (pattern.test(candidate)) {
            return { kind: pattern.kind, transient: pattern.transient, raw: text, source: 'text' }
        }
    }
    return null
}

/**
 * Strong failure signatures required before promoting a typed ACP stderr
 * event to modelError. The transport assigns rate_limit / authentication /
 * quota_exceeded from bare substrings ("rate limit", "authentication",
 * "quota"), so a line like "authentication provider initialized" becomes
 * type authentication. We re-check raw text here.
 */
const STRONG_STDERR_PATTERNS = {
    rate_limit: /status 429|ratelimitexceeded|rate limit (?:exceeded|reached|hit)/i,
    model_not_found: /Cannot use this model:\s*\S|status 404[^\n]*\bmodel\b|model (?:is )?not found/i,
    authentication: /status (?:401|403)|\bunauthenticated\b|authentication (?:failed|required|expired)|(?:token|credential)[^\n]{0,80}permission denied/i,
    quota_exceeded: /quota (?:exceeded|exhausted|limit reached)|resource ?exhausted/i
} as const

/**
 * Maps an AcpStderrError (typed by AcpStdioTransport.parseStderrError) to
 * a CursorAgentStreamFailure when the raw text also carries a strong
 * failure signature. Accepts a minimal AcpStderrError shape so this module
 * stays decoupled from the transport package.
 *
 * Returns null for:
 * - `unknown` (transport labels any "error"/"failed"/"exception" line)
 * - typed events whose raw text is only a weak substring match
 *
 * ACP treats stderr as logging (`Clients MAY capture, forward, or ignore`);
 * urgent model-error alerts need a definitive failure signature.
 */
export function mapAcpStderrToFailure(error: {
    type: 'rate_limit' | 'model_not_found' | 'authentication' | 'quota_exceeded' | 'unknown'
    raw: string
}): CursorAgentStreamFailure | null {
    if (error.type === 'unknown') {
        return null
    }

    if (!STRONG_STDERR_PATTERNS[error.type].test(error.raw)) {
        return null
    }

    switch (error.type) {
        case 'rate_limit':
            return { kind: 'rate_limited', transient: true, raw: error.raw, source: 'stderr' }
        case 'model_not_found':
            return { kind: 'model_not_found', transient: false, raw: error.raw, source: 'stderr' }
        case 'authentication':
            return { kind: 'auth_failed', transient: false, raw: error.raw, source: 'stderr' }
        case 'quota_exceeded':
            return { kind: 'quota_exhausted', transient: false, raw: error.raw, source: 'stderr' }
        default:
            return null
    }
}

/**
 * Inspects an Error thrown by `backend.prompt(...)` (i.e. the JSON-RPC
 * `session/prompt` call) and classifies it.
 *
 * The error sources are STRUCTURAL: thrown by either the
 * `@zed-industries/agent-client-protocol` SDK on transport close, or by
 * `AcpStdioTransport.markClosed` -> `rejectAllPending` on process exit /
 * stream close, or by the JSON-RPC layer on `error.message` from a typed
 * agent-side error response. We do match against `error.message` strings
 * here — but those strings are emitted by code we control or vendor, not
 * by free-text agent prose. The blast radius for false positives is the
 * library's stable error vocabulary, which is much smaller than "any
 * message a cursor-agent might emit."
 *
 * Returns null if the error doesn't look like a model-side failure
 * (e.g. user cancellation, programmer error in our own code) — the
 * caller should still log/surface the error but not fire modelError.
 */
export function classifyAcpRpcRejection(error: unknown): CursorAgentStreamFailure | null {
    const raw = error instanceof Error ? error.message : String(error)
    const lower = raw.toLowerCase()

    // gRPC / agent text shapes can arrive as JSON-RPC error.message (including
    // "... [canceled] Operation aborted"). Classify those BEFORE the user-abort
    // filter — a bare `aborted` substring must not swallow real model cancels.
    const textMatch = classifyCursorAgentMessage(raw)
    if (textMatch) {
        return { ...textMatch, source: 'rpc' }
    }

    // Programmer/user signals that should NOT fire modelError.
    if (
        lower.includes('aborted by user')
        || lower.includes('user cancelled')
        || lower.includes('user canceled')
    ) {
        return null
    }

    // Transport-level closure: WritableIterable closed, ACP transport closed,
    // or process exited. All come through markClosed() -> rejectAllPending().
    // Not bridgeable: Bridge reuses the same backend.prompt path, and a closed
    // AcpStdioTransport rejects every subsequent sendRequest until reconnect.
    if (
        lower.includes('writableiterable is closed') ||
        lower.includes('acp transport is closed') ||
        lower.includes('acp transport closed') ||
        lower.includes('acp process exited')
    ) {
        return { kind: 'transport_closed', transient: false, raw, source: 'rpc' }
    }

    // Process error during spawn / IO failure during write.
    // Same as transport_closed: no reconnect/reload yet, so Bridge cannot recover.
    if (lower.includes('failed to spawn') || lower.includes('epipe') || lower.includes('ecanceled')) {
        return { kind: 'agent_crashed', transient: false, raw, source: 'rpc' }
    }

    // Request-level timeout (DEFAULT_TIMEOUT_MS in AcpStdioTransport).
    if (lower.includes('timed out after') || lower.includes('timeout')) {
        return { kind: 'rpc_timeout', transient: true, raw, source: 'rpc' }
    }

    // Plain JSON-RPC error.message (no [rate_limit] brackets). Same signatures
    // as stderr promotion so Bridge can retry structural 429s.
    if (STRONG_STDERR_PATTERNS.rate_limit.test(raw)) {
        return { kind: 'rate_limited', transient: true, raw, source: 'rpc' }
    }

    // Catch-all: the prompt rejected for SOME reason. Conservative:
    // fire modelError as 'prompt_failed' (non-transient) so the operator
    // sees the turn was degraded.
    return { kind: 'prompt_failed', transient: false, raw, source: 'rpc' }
}

const PRIOR_DONE_PATTERNS = [
    /^done(?:[.!:]|\s|$)/,
    /^all done(?:[.!:]|\s|$)/,
    /^committed(?:[.!:]|\s|$)/,
    /^fixed(?:[.!:]|\s|$)/,
    /^complete(?:d)?(?:[.!:]|\s|$)/,
    /^successfully\s+(?:completed|fixed|committed)\b/
]

/**
 * Returns true when the text looks like the agent claimed task completion
 * (e.g. "Done.", "All done.", "Successfully completed.").
 * Word-boundary patterns — not startsWith — so "Completely unable…" and
 * "Successfully reproduced…" do not falsely set priorAssistantClaimsDone.
 */
export function isCompletionClaim(text: string): boolean {
    const lower = text.trim().toLowerCase()
    return PRIOR_DONE_PATTERNS.some((pattern) => pattern.test(lower))
}

const TEXT_ERROR_MARKER = /^[ \t]*(?:Error: (?:T|RetriableError):|Gemini prompt failed:)/gim

/**
 * Prefer the matched error marker when slicing rawSnippet so "View raw error"
 * shows the failure, not the preceding assistant prose when Error: T: is
 * appended after a long response.
 *
 * Use the LAST marker: classifyCursorAgentMessage strips closed fences /
 * indented code before matching, so an earlier quoted example in raw text
 * must not steal the snippet from the real appended failure.
 */
export function rawSnippetForFailure(failure: CursorAgentStreamFailure, maxLen = 400): string {
    let start = 0
    if (failure.source === 'text') {
        const matches = Array.from(failure.raw.matchAll(TEXT_ERROR_MARKER))
        const last = matches.at(-1)
        if (typeof last?.index === 'number') {
            start = last.index
        }
    }
    return failure.raw.slice(start, start + maxLen)
}
