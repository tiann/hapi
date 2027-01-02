import { describe, expect, it, vi } from 'vitest'
import {
    classifyDshTurnFailure,
    delayUnlessAborted,
    describeDshTurnFailure,
    resolveDshTurnRetries,
    turnRetryDelayMs
} from './dshTurnFailure'

/** The texts a failed turn arrives in, with what each must read as. Most are what dsh
 * 0.2.2-rc.5 answered in the lab for an injected fault (pi-ai line on all three wire
 * protocols, and the DeepSeek line) or what failed on a real machine over four days;
 * the rest are shapes written from the adapters' source. `P` is the prefix dsh puts in
 * front of all of them. */
const P = 'Internal error: turn failed: '
const SHAPE = 'a response the adapter could not read'
const UPSTREAM = 'an upstream server error'
const RETRIED_SERVER = 'an upstream server error dsh already retried'
const RETRIED_STREAM = 'a stream that broke off, which dsh already retried'
const RETRIED_CONNECTION = 'a connection problem dsh already retried'
const VERDICT = 'a provider verdict that is not transient'
const UNKNOWN = 'an error that does not look transient'

const FINAL: Array<[string, string]> = [
    // balance / limit / key: the same request fails the same way until a person acts
    [P + 'Insufficient Balance (request_id: 7c3b1e62-a1de-4a6a-9a3f-6a9d2c4b8e10)', 'balance'],
    [P + '402 insufficient_balance: Insufficient Balance', 'balance'],
    [P + 'lab API error (402): {"type":"insufficient_balance","message":"Insufficient Balance"}', 'balance'],
    [P + 'Your credit balance is too low to access the Anthropic API. You can retry after 5xx', 'balance'],
    [P + '401 authentication_error: invalid x-api-key', 'authentication'],
    [P + 'invalid x-api-key', 'authentication'],
    [P + '403 permission_error: Insufficient Balance', 'authentication'],
    [P + 'lab API error (401): {"type":"authentication_error","message":"invalid x-api-key"}', 'authentication'],
    ['{"error":{"message":"kiro upstream HTTP 402: {"message":"You have reached the limit.","reason":"MONTHLY_REQUEST_COUNT"}"}}', 'limit'],
    [P + 'Discovery Engine :streamGenerateContent 返回 HTTP 429: [429] Resource exhausted.', 'limit'],
    [P + 'Number of requests has exceeded your rate limit', 'limit'],
    // rate limits: dsh already retried these its full budget inside the turn
    [P + '429 {"error":{"type":"rate_limit_error","message":"Number of requests has exceeded your rate limit"}}', 'limit'],
    // a 4xx is final whatever upbeat words follow it
    [P + '429 {"error":{"message":"Too many requests, please try again later."}}', 'limit'],
    [P + 'HTTP 429 {"message":"Requests are throttled. Please try again later."}', 'limit'],
    // the request itself is rejected
    ['gateway-copy-3 API error (400): {"message":"***.BadRequestError: OpenAIException - {"error":{"message":"Unsupported value: \'none\' is not supported with the \'gpt-5.2\' model. Supported values are: \'low\', \'medium\', \'high\', \'xhigh\', and \'max\'.","type":"invalid_request_error","param":"reasoning.effort","code":"unsupported_value"}}}', 'rejected request'],
    [P + '400 invalid_request_error: messages: text content blocks must be non-empty', 'rejected request'],
    [P + 'lab API error (400): {"type":"invalid_request_error","message":"messages: text content blocks must be non-empty"}', 'rejected request'],
    [P + '404 not_found_error: model: lab-ok', 'rejected request'],
    [P + 'lab API error (404): {"type":"not_found_error","message":"model: lab-ok"}', 'rejected request'],
    [P + '[1210] max_tokens参数非法:限制数值范围[1,131072]', 'rejected request'],
    // digits that only look like a status
    [P + 'upstream request-id: 501a9c3e failed', UNKNOWN],
    [P + 'no available channel … retry_after: 500', UNKNOWN],
    // the conversation no longer fits
    [P + 'invalid_request_error: litellm.ContextWindowExceededError: litellm.BadRequestError: ContextWindowExceededError: Your input exceeds the context window of this model', 'context'],
    [P + 'pi-ai detected context overflow for model "gpt-5.2-sol"', 'context'],
    ['{"error":{"message":"Discovery Engine :streamGenerateContent 返回 HTTP 400: [INVALID_ARGUMENT] The input token count exceeds the maximum number of tokens allowed (131072 vs. 32768)."}}', 'rejected request'],
    [P + '400 invalid_request_error: prompt is too long: 257040 tokens > 200000 maximum', 'context'],
    [P + 'prompt is too long: 257040 tokens > 200000 maximum', 'context'],
    [P + 'lab API error (400): {"type":"invalid_request_error","message":"prompt is too long: 257040 tokens > 200000 maximum"}', 'context'],
    [P + "This model's maximum context length is 131072 tokens. However, you requested 140000 tokens.", 'context'],
    [P + 'Cannot switch to gateway-copy-3/gpt-5.2-astr: context compaction failed: {"error":{"message":"kiro upstream HTTP 402: …', 'context'],
    [P + 'ContextWindowExceededError: upstream request timed out after 300000 ms', 'context'],
    // the provider declined on policy: sending the same request again is not hapi's call
    [P + 'Response incomplete: content_filter', 'content policy'],
    [P + 'Provider finish_reason: content_filter', 'content policy'],
    [P + 'Provider stopped with: sensitive', 'content policy'],
    [P + 'Provider stopped with: PROHIBITED_CONTENT', 'content policy'],
    [P + 'PROHIBITED_CONTENT', 'content policy'],
    [P + 'The model refused to complete the request', 'content policy'],
    [P + 'DeepSeek refused to answer under its content safety review', 'content policy'],
    [P + 'DeepSeek Messages stream: unsupported stop reason sensitive', 'content policy'],
    [P + 'RECITATION', 'content policy'],
    [P + 'Google prompt blocked: SAFETY', 'content policy'],
    ['This content was flagged for possible cybersecurity risk. Please adjust your request and try again.', 'content policy'],
    // a provider token hapi does not know to be transient: not repeated
    [P + 'Provider stopped with: LANGUAGE', VERDICT],
    [P + 'Provider stopped with: NO_IMAGE', VERDICT],
    [P + 'Provider stopped with: MODEL_ARMOR', VERDICT],
    // what dsh retried its full budget inside the turn: a quoted 5xx, a broken connection
    [P + '500 {"error":{"message":"Internal Server Error"}}', RETRIED_SERVER],
    [P + '503 {"error":{"message":"The engine is currently overloaded"}}', RETRIED_SERVER],
    [P + '500: {"type":"error","error":{"type":"api_error","message":"The server had an error processing your request"}}', RETRIED_SERVER],
    [P + 'lab API error (500): {"error":{"message":"Internal Server Error"}}', RETRIED_SERVER],
    // the DeepSeek line after its five retries: the status is gone, the provider's text remains
    [P + 'The server had an error processing your request. Sorry about that! You can retry your request, or contact us through our help center at help.anthropic.com if the error persists.', RETRIED_SERVER],
    ['{"error":{"message":"Discovery Engine :streamGenerateContent 返回 HTTP 503: [500] The service is currently unavailable."}}', RETRIED_SERVER],
    [P + 'TypeError: fetch failed', RETRIED_CONNECTION],
    [P + 'fetch failed: other side closed', RETRIED_CONNECTION],
    [P + 'read ECONNRESET', RETRIED_CONNECTION],
    [P + 'Error: stream closed before response: terminated', RETRIED_CONNECTION],
    [P + 'Connection error.: connect ECONNREFUSED 127.0.0.1:1', RETRIED_CONNECTION],
    [P + 'pi-ai stream idle timeout after 300000ms', RETRIED_CONNECTION],
    [P + 'Request timed out.', RETRIED_CONNECTION],
    [P + 'Anthropic stream ended before message_stop', RETRIED_STREAM],
    [P + 'Stream ended without finish_reason', RETRIED_STREAM],
    [P + 'OpenAI Responses stream ended before a terminal response event', RETRIED_STREAM],
    // not a failed request at all
    ['Session not found: dsh-session-1', 'session gone'],
    [P + 'unknown session', 'session gone'],
    // nothing recognizable: stays final
    ['Internal error', UNKNOWN],
    [P + 'something odd happened', UNKNOWN],
    [P + 'model: lab-ok', UNKNOWN],
    [P + 'messages: text content blocks must be non-empty', UNKNOWN],
    [P + 'llm-pi-ai does not support reasoning effort "x"', UNKNOWN],
    [P + 'llm-pi-ai: no credential for provider route "lab"; its profile resolves LAB_KEY, which is not set', UNKNOWN],
    [P + 'pi-ai request aborted by caller', UNKNOWN],
]

const TRANSIENT: Array<[string, string]> = [
    // an error inside an otherwise open stream, with no status to read: what a gateway
    // having a bad minute produces, and what dsh (pi-ai line, catch-all code) does not retry
    [P + '{"type":"error","error":{"type":"api_error","message":"The server had an error processing your request. Sorry about that! You can retry your request, or contact us through our help center at help.anthropic.com if the error persists."}}', UPSTREAM],
    [P + 'api_error: The server had an error processing your request. Sorry about that! You can retry your request, or contact us through our help center at help.anthropic.com if the error persists.', UPSTREAM],
    [P + 'server_error: The server had an error processing your request. … Azure support request …', UPSTREAM],
    [P + 'The server had an error processing your request', UPSTREAM],
    [P + 'no_capacity: The system is currently experiencing high demand and cannot process your request. Your request will be retried', UPSTREAM],
    [P + 'service_unavailable: The server is overloaded or not ready yet. Please try again later.', UPSTREAM],
    [P + 'server_error: Response payload is not completed: <TransferEncodingError: 400, …>', UPSTREAM],
    // a stop reason the adapter does not know
    [P + 'Unhandled stop reason: MALFORMED_RESPONSE', SHAPE],
    [P + 'Unhandled stop reason: MALFORMED_FUNCTION_CALL', SHAPE],
    [P + 'DeepSeek Messages stream: unsupported stop reason MALFORMED_RESPONSE', SHAPE],
    [P + 'DeepSeek Messages stream: unsupported stop reason MALFORMED_FUNCTION_CALL', SHAPE],
    [P + 'Provider stopped with: MALFORMED_FUNCTION_CALL', SHAPE],
    [P + 'Provider finish_reason: MALFORMED_FUNCTION_CALL', SHAPE],
    [P + 'Provider finish_reason: network_error', SHAPE],
    [P + 'Response incomplete without a provider reason', UPSTREAM],
    // the model's own tool arguments were not JSON
    ['Internal error: turn failed: Tool call "bash": Expected \',\' or \'}\' after property value in JSON at position 31 (line 1 column 32)', SHAPE],
    [P + 'DeepSeek Messages stream: tool input is invalid JSON', SHAPE],
    // stream defects the adapters raise themselves
    [P + 'DeepSeek Messages stream: delta/stop without an open block', SHAPE],
    [P + 'DeepSeek Messages stream ended before message_stop', SHAPE],
    [P + 'pi-ai stream for model "lab-ok" ended pending', SHAPE],
    [P + 'pi-ai event stream ended without done/error', SHAPE],
]

describe('classifyDshTurnFailure', () => {
    it.each(FINAL)('leaves %s final (%s)', (message, reason) => {
        expect(classifyDshTurnFailure(message)).toEqual({ kind: 'final', reason })
    })

    it.each(TRANSIENT)('reads %s as transient (%s)', (message, reason) => {
        expect(classifyDshTurnFailure(message)).toEqual({ kind: 'transient', reason })
    })

    it('is decided on the text after the turn-failed prefix only', () => {
        expect(classifyDshTurnFailure('Unhandled stop reason: MALFORMED_RESPONSE')).toEqual({
            kind: 'transient',
            reason: SHAPE
        })
    })

    it('judges a failure by its first words when the rest quotes the model or a provider token', () => {
        // the model's own tool arguments follow the marker; words in them are not
        // an error message
        for (const tail of [
            '{"command": "echo safety first", "budget": 400}',
            '{"note": "Insufficient Balance is shown when quota is exhausted", "n": 401}',
            '{"path": "/etc/ssl/certs", "retry": true}'
        ]) {
            expect(classifyDshTurnFailure(`Internal error: turn failed: Tool call "bash": Expected ':' after property name in JSON at position 283 Received arguments: ${tail}`))
                .toEqual({ kind: 'transient', reason: SHAPE })
        }
        // a provider token that is a policy verdict stays final, the others do not
        for (const [head, kind] of [
            ['Provider stopped with: PROHIBITED_CONTENT', 'final'],
            ['Provider stopped with: SAFETY', 'final'],
            ['Provider stopped with: MALFORMED_FUNCTION_CALL', 'transient'],
            ['Provider finish_reason: content_filter', 'final'],
            ['Provider finish_reason: MALFORMED_FUNCTION_CALL', 'transient'],
            ['Response incomplete: content_filter', 'final']
        ] as Array<[string, string]>) {
            expect(classifyDshTurnFailure(head).kind).toBe(kind)
        }
    })

    it('reads a status only where the adapters quote one', () => {
        // a quoted 5xx is a failure dsh retried its full budget: final, and digits
        // inside an id or a count are not a status at all
        for (const text of [
            'Internal error: turn failed: 500: {"error":{"message":"Internal Server Error"}}',
            'Internal error: turn failed: lab API error (503): {"error":{"message":"unavailable"}}',
            'Internal error: turn failed: Discovery Engine :streamGenerateContent 返回 HTTP 503: [500] The service is currently unavailable.',
            'Internal error: turn failed: request_id: abc-503-xyz failed',
            'Internal error: turn failed: model xyz-500-notfound is not known',
            'Internal error: turn failed: asked for 5000 tokens'
        ]) {
            expect(classifyDshTurnFailure(text).kind).toBe('final')
        }
    })

    it('does not read a word inside another word', () => {
        // ECONNREFUSED is a connection error dsh retried, not a refusal
        expect(classifyDshTurnFailure(P + 'Connection error.: connect ECONNREFUSED 127.0.0.1:1')).toEqual({
            kind: 'final',
            reason: RETRIED_CONNECTION
        })
    })

    it('lets a final cause win over a transient-looking status in the same text', () => {
        expect(classifyDshTurnFailure('Internal error: turn failed: 500 {"error":{"message":"Insufficient Balance (retry after 500ms)"}}').kind).toBe('final')
        expect(classifyDshTurnFailure('Internal error: turn failed: 503 content_filter: the request was blocked').kind).toBe('final')
    })
})

describe('describeDshTurnFailure', () => {
    it('gives the failure as one line without the turn-failed prefix', () => {
        expect(describeDshTurnFailure('Internal error: turn failed: Unhandled stop reason:\n MALFORMED_RESPONSE'))
            .toBe('Unhandled stop reason: MALFORMED_RESPONSE')
    })

    it('cuts a long JSON blob', () => {
        const text = describeDshTurnFailure('Internal error: turn failed: ' + 'x'.repeat(400))
        expect(text).toHaveLength(160)
        expect(text.endsWith('…')).toBe(true)
    })
})

describe('resolveDshTurnRetries', () => {
    it('takes a non-negative integer, and falls back to the default for anything else', () => {
        expect(resolveDshTurnRetries(undefined, 2)).toBe(2)
        expect(resolveDshTurnRetries('', 2)).toBe(2)
        expect(resolveDshTurnRetries('  4 ', 2)).toBe(4)
        expect(resolveDshTurnRetries('0', 2)).toBe(0)
        for (const raw of ['-1', 'two', '1.5', '1e3', '99999999999999999999']) {
            expect(resolveDshTurnRetries(raw, 2)).toBe(2)
        }
    })
})

describe('turnRetryDelayMs', () => {
    it('waits one second before the first re-send and two before the next', () => {
        expect(turnRetryDelayMs(1)).toBe(1000)
        expect(turnRetryDelayMs(2)).toBe(2000)
        // a bigger budget than the schedule has steps: the last step repeats
        expect(turnRetryDelayMs(3)).toBe(2000)
    })
})

describe('delayUnlessAborted', () => {
    it('resolves when the time is up', async () => {
        vi.useFakeTimers()
        try {
            const controller = new AbortController()
            let done = false
            const wait = delayUnlessAborted(1000, controller.signal).then(() => { done = true })
            await vi.advanceTimersByTimeAsync(999)
            expect(done).toBe(false)
            await vi.advanceTimersByTimeAsync(1)
            await wait
            expect(done).toBe(true)
        } finally {
            vi.useRealTimers()
        }
    })

    it('ends as soon as the signal aborts', async () => {
        vi.useFakeTimers()
        try {
            const controller = new AbortController()
            // once: the listener goes away with the abort, whether the wait was
            // still pending or long over.
            const add = vi.spyOn(controller.signal, 'addEventListener')
            let done = false
            const wait = delayUnlessAborted(60_000, controller.signal).then(() => { done = true })
            expect(add).toHaveBeenCalledWith('abort', expect.any(Function), { once: true })
            await vi.advanceTimersByTimeAsync(100)
            expect(done).toBe(false)
            controller.abort()
            await vi.advanceTimersByTimeAsync(0)
            await wait
            expect(done).toBe(true)
        } finally {
            vi.useRealTimers()
        }
    })

    it('returns at once for a signal that is already aborted', async () => {
        vi.useFakeTimers()
        try {
            const controller = new AbortController()
            controller.abort()
            let done = false
            const wait = delayUnlessAborted(60_000, controller.signal).then(() => { done = true })
            await vi.advanceTimersByTimeAsync(0)
            await wait
            expect(done).toBe(true)
        } finally {
            vi.useRealTimers()
        }
    })
})
