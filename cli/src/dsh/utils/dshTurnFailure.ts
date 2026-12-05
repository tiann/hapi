/**
 * Says whether a DSH turn that failed may simply be sent again.
 *
 * When a turn fails, `session/prompt` rejects with `Internal error: turn failed: …` and
 * nothing usable besides: dsh answers every failed turn with JSON-RPC code -32603 and
 * no data, so the failure code it routed on internally (PI_AI_ERROR, SERVER, AUTH, …)
 * never reaches the client. The message text is the only identity available — the same
 * position the session-gone detection in the launcher is in.
 *
 * dsh retries the failures its own policy names — server errors, rate limits, timeouts,
 * transport breaks — inside the turn, up to five times. Two things follow:
 *
 * - a turn that still ended on one of those classes outlasted that budget (about 17 s
 *   for five attempts). Sending it again is another 17 s per try for the same result.
 *   Final.
 * - what dsh does not retry by default is the pi-ai adapter's catch-all class: an
 *   error event inside an otherwise open stream, a stop reason it does not know, tool
 *   arguments that are not JSON. Those end the turn at once, and on a gateway that has
 *   a bad minute they end turn after turn until someone re-sends by hand. Transient:
 *   sending the same prompt again is all it takes.
 *
 * So the launcher sends the prompt again itself, a bounded number of times, when the
 * failure reads as transient (this file's judgement on the text) and the failed attempt
 * issued no tool call — nothing happened in the world that a second run would repeat
 * (the launcher tracks that).
 *
 * The judgement is deliberately narrow. An error that is not recognised is final: a
 * retried permanent failure only delays the message the user needs to see.
 */

export type DshTurnFailure =
    | { kind: 'transient'; reason: string }
    | { kind: 'final'; reason: string }

type Rule = [pattern: RegExp, reason: string]

/** Failures that repeat identically until a person changes something: the route is out
 * of budget, the key is wrong, the request itself is rejected, the conversation no longer
 * fits, or the provider declined on policy. Checked before everything else that reads
 * words, so that an upbeat phrase or a status inside their text cannot read as transient
 * (the shape rules above them aside). */
const FINAL_RULES: Rule[] = [
    [/authentication_error|permission_error|invalid[\s-]*(?:api[\s-]*)?key|x-api-key|unauthenticated|unauthorized|permission denied/i, 'authentication'],
    [/insufficient[\s_-]*(?:balance|quota|credits?)|insufficient_user_credits|out of credits|(?:credit )?balance is too low|\bbilling\b|payment required/i, 'balance'],
    [/\bquota\b|usage[\s_-]*limit|reached the (?:rate[\s-]*)?limit|exceeded your (?:current[\s-]*)?(?:rate[\s-]*)?limit|rate.?limit/i, 'limit'],
    [/context[\s_-]*(?:window|length)|contextwindow|context overflow|prompt is too long|too many tokens|compaction failed|token limit/i, 'context'],
    [/content_filter|prohibited_content|recitation|\brefused\b|\bflagged\b|safety|content management policy|blocked by|prompt blocked|\bsensitive\b|blocklist|\bspii\b/i, 'content policy'],
    [/session (?:not found|expired|is closed|already closed)|unknown session|no such session/i, 'session gone'],
    [/invalid_request_error|not_found_error|\binvalid[\s-]*(?:parameter|request|argument)\b|\[1210\]|max_tokens/i, 'rejected request'],
]

/** A server error as the adapters quote it: leading (`500 {…}`, `500: {…}`), in
 * `HTTP 503`, `status code 503`, or in `API error (500)`. A number anywhere else —
 * inside a request id, a count, a hex digest — is not a status. */
const SERVER_STATUS = /(?:^|\bHTTP |\bstatus |\()5\d\d(?!\w|-)/i

/** Failures of the classes dsh retries inside the turn. A turn that still ended on one
 * of them used up that budget; a client error was never worth retrying to begin with. */
const OUTLASTED_RULES: Rule[] = [
    [SERVER_STATUS, 'an upstream server error dsh already retried'],
    // the DeepSeek line strips the status and hands over the provider's message
    [/^the server had an error processing your request\. sorry about that!/i, 'an upstream server error dsh already retried'],
    [/\b4\d\d\b/, 'rejected request'],
    [/(?:anthropic|openai|google) stream ended|^stream ended (?:before|without)|before a terminal response event|without (?:a )?finish_reason/i, 'a stream that broke off, which dsh already retried'],
    [/ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|ENOTFOUND|fetch failed|socket hang up|other side closed|premature close|stream (?:closed|error)|\bterminated\b|\bconnection\b|\bnetwork\b|\bsocket\b|HTTP\/2|timed? ?out|timeout/i, 'a connection problem dsh already retried'],
]

const SHAPE_REASON = 'a response the adapter could not read'
const UPSTREAM_REASON = 'an upstream server error'

/** An error the upstream reported inside an open stream (HTTP 200, then an error): no
 * status to read, and on the pi-ai line dsh files it under the catch-all code it does
 * not retry. These are the ones a gateway having a bad minute produces. */
const TRANSIENT_RULES: Rule[] = [
    [/overloaded|server_error|service_unavailable|no_capacity|high demand|temporarily unavailable|internal server error|server had an error|error processing your request|\bapi_error\b|bad gateway|gateway time-?out|upstream (?:error|failure|connect|timeout)|please (?:retry|try again)|try again later|transferencodingerror|^response incomplete\b/i, UPSTREAM_REASON],
]

/** How much of the message is kept for the status line: the raw text is often a JSON
 * blob several hundred characters long. */
const REASON_TEXT_LIMIT = 160

function failureText(message: string): string {
    return message.replace(/^internal error: turn failed:\s*/i, '').replace(/\s+/g, ' ').trim()
}

/** The model's tool arguments were not valid JSON. The rest of the line quotes them. */
const TOOL_CALL_SHAPE = /^tool call "/i
/** An upstream's own error code, as the OpenAI Responses line relays a `response.failed`
 * event: `server_error: …`, `no_capacity: …`. No status anywhere. */

const INBAND_CODE_SHAPE = /^(?:server_error|no_capacity|service_unavailable|overloaded_error|internal_error|temporarily_unavailable):/
/** Stream defects the adapters raise themselves, under codes outside dsh's default retry
 * set: `pi-ai stream for model "…" ended pending`, `pi-ai event stream ended without
 * done/error`, the DeepSeek line's frame-order and JSON complaints and a stream that
 * ended before its closing event. */
const ADAPTER_STREAM_SHAPE = /^(?:pi-ai (?:stream|event stream|deferred)|deepseek messages stream\b(?!: unsupported stop reason))/i
/** A stop reason or finish reason the adapter did not know, and that reason. */
const TOKEN_SHAPE = /\b(?:unhandled|unsupported) stop reason[:\s]+([a-z_]+)|(?:provider stopped with:|provider finish_reason:|response incomplete:)\s*([a-z_]+)/i
/** What a provider calls declining on policy. */
const POLICY_TOKEN = /content_filter|prohibited|safety|sensitive|blocklist|recitation|spii|escalation/i
/** Finish reasons that describe the moment rather than the request. The vocabulary is
 * closed; anything else a provider puts there — a language it does not speak, an image
 * it did not make — is not read as transient. */
const TRANSIENT_FINISH_REASON = /malformed|unexpected_tool_call|too_many_tool_calls|missing_thought_signature|finish_reason_unspecified|network_error|server_error|overload|timeout|temporar|unavailable|no_capacity|try_again|internal/i
const TIMEOUT_WORD = /timed? ?out|timeout/i

/**
 * Failures whose first words already say what kind they are, or null. Decided before
 * any keyword rule, because what follows those words is not an error message: it is a
 * provider's token or the model's own output quoted back, and a word in it —
 * "safety", "quota", "400" — says nothing about the request.
 */
function classifyByShape(text: string): DshTurnFailure | null {
    // dsh retries timeouts its full budget; a slow failure is not this file's business.
    if (TIMEOUT_WORD.test(text)) return null
    if (TOOL_CALL_SHAPE.test(text) || ADAPTER_STREAM_SHAPE.test(text)) {
        return { kind: 'transient', reason: SHAPE_REASON }
    }
    if (INBAND_CODE_SHAPE.test(text)) {
        return { kind: 'transient', reason: UPSTREAM_REASON }
    }
    const match = TOKEN_SHAPE.exec(text)
    if (match === null) return null
    const stopReason = match[1]
    const finishReason = match[2]
    if (POLICY_TOKEN.test(stopReason ?? finishReason ?? '')) {
        return { kind: 'final', reason: 'content policy' }
    }
    // a stop reason is whatever the provider sent; a finish reason is from a closed vocabulary
    if (finishReason !== undefined && !TRANSIENT_FINISH_REASON.test(finishReason)) {
        return { kind: 'final', reason: 'a provider verdict that is not transient' }
    }
    return { kind: 'transient', reason: SHAPE_REASON }
}

/**
 * Classify the message of a failed `session/prompt`. `message` is the Error message as
 * the launcher received it (the `Internal error: turn failed: ` prefix may or may not be
 * there; tests pass both shapes).
 */
export function classifyDshTurnFailure(message: string): DshTurnFailure {
    const text = failureText(message)
    const byShape = classifyByShape(text)
    if (byShape !== null) return byShape
    for (const [pattern, reason] of FINAL_RULES) {
        if (pattern.test(text)) return { kind: 'final', reason }
    }
    if (/\b429\b/.test(text)) return { kind: 'final', reason: 'limit' }
    for (const [pattern, reason] of OUTLASTED_RULES) {
        if (pattern.test(text)) return { kind: 'final', reason }
    }
    for (const [pattern, reason] of TRANSIENT_RULES) {
        if (pattern.test(text)) return { kind: 'transient', reason }
    }
    return { kind: 'final', reason: 'an error that does not look transient' }
}

/** A one-line form of the failure for the transcript. */
export function describeDshTurnFailure(message: string): string {
    const text = failureText(message)
    return text.length > REASON_TEXT_LIMIT ? `${text.slice(0, REASON_TEXT_LIMIT - 1)}…` : text
}

/** How many times a transiently failed turn is sent again unless `HAPI_DSH_TURN_RETRIES`
 * (or the launcher's `turnRetries` option) says otherwise. */
export const DSH_DEFAULT_TURN_RETRIES = 2

/** A failed attempt that already ran this long is not repeated. dsh retries a hung
 * request its full budget inside the turn — six attempts against a 300 s idle
 * watchdog is half an hour — and sending that again twice would hold the session
 * for an hour and a half before the failure shows. A transient failure on the first
 * step surfaces within seconds. */
export const DSH_TURN_RETRY_MAX_ATTEMPT_MS = 120_000

/** Delay before each re-send; the last value repeats. Short on purpose: dsh already
 * spent its own retry budget on the failures it retries, and a gateway that is
 * simply down should not hold the session for long before the failure shows. */
const TURN_RETRY_DELAYS_MS = [1000, 2000]

/** Delay before the `retry`-th re-send of a turn (1-based). */
export function turnRetryDelayMs(retry: number): number {
    return TURN_RETRY_DELAYS_MS[Math.min(Math.max(retry, 1), TURN_RETRY_DELAYS_MS.length) - 1]
}

/** Resolve after `ms` — or as soon as `signal` aborts, so that a stop never sits
 * out the wait. An already-aborted signal resolves at once. */
export function delayUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
        const onAbort = () => { clearTimeout(timer); resolve() }
        const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, ms)
        if (signal.aborted) { onAbort(); return }
        signal.addEventListener('abort', onAbort, { once: true })
    })
}

/** Read `HAPI_DSH_TURN_RETRIES` (how many times a transient failure is sent again;
 * 0 turns the retry off). Anything but a non-negative integer falls back to the default. */
export function resolveDshTurnRetries(raw: string | undefined, fallback: number): number {
    if (raw === undefined || raw.trim() === '') return fallback
    if (!/^\d+$/.test(raw.trim())) return fallback
    const value = Number(raw.trim())
    if (!Number.isSafeInteger(value)) return fallback
    return value
}
