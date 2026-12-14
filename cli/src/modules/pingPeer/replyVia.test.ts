import { describe, expect, it, vi } from 'vitest'
import { parseReplyVia, resolveReplyVia, settlePeerReply } from './replyVia'
import { SessionReceiptError } from './sessionReceipt'

/** What registerSessionReceipt throws when the hub answers 4xx (a hub without the route, a caller not allowed there). */
const refused = (status: number, detail = `HTTP ${status}`) => new SessionReceiptError(
    'rejected',
    `register reply receipt failed: ${detail}`,
    status
)
/** What a timeout, a dropped connection or a 5xx looks like: nothing definite either way. */
const unknownOutcome = () => new SessionReceiptError('failed', 'register reply receipt failed: timeout of 15000ms exceeded')

describe('parseReplyVia', () => {
    it('parses --receipt values', () => {
        expect(parseReplyVia('hub')).toBe('hub')
        expect(parseReplyVia(' CALLER ')).toBe('caller')
        expect(parseReplyVia(undefined)).toBeUndefined()
        expect(() => parseReplyVia('later')).toThrow(/hub or caller/)
    })
})

describe('resolveReplyVia', () => {
    it('gives an explicit replyVia precedence over waitForReply', () => {
        expect(resolveReplyVia({ replyVia: 'hub', waitForReply: true })).toBe('hub')
        expect(resolveReplyVia({ replyVia: 'caller', waitForReply: false })).toBe('caller')
    })

    it('maps waitForReply to the caller watch, and asks for no reply otherwise', () => {
        expect(resolveReplyVia({ waitForReply: true })).toBe('caller')
        expect(resolveReplyVia({})).toBeUndefined()
    })
})

describe('settlePeerReply', () => {
    function harness(overrides: Partial<Parameters<typeof settlePeerReply>[0]> = {}) {
        const forward = vi.fn(async () => {})
        const registerReceipt = vi.fn(async () => ({ id: 'r1' }))
        return {
            forward,
            registerReceipt,
            base: {
                via: 'hub' as const,
                task: { sessionId: 'child-1', localId: 'ping-peer-1', flavor: 'claude' },
                callerSessionId: 'home-1',
                onHubRefusal: 'forward' as const,
                flavorSupported: false,
                forward,
                registerReceipt,
                ...overrides
            }
        }
    }
    const hubNote = { mode: 'hub', forwarded: false, note: '; the hub will post its reply here when its turn ends' }

    it.each([refused(403), unknownOutcome()])('stops before fallback or retry on %s', async (failure) => {
        const controller = new AbortController()
        const { base, forward, registerReceipt } = harness({ flavorSupported: true })
        registerReceipt.mockImplementationOnce(async () => {
            controller.abort()
            throw failure
        })
        await expect(settlePeerReply({ ...base, signal: controller.signal })).rejects.toBe(controller.signal.reason)
        expect(registerReceipt).toHaveBeenCalledOnce()
        expect(forward).not.toHaveBeenCalled()
    })

    it("replyVia 'hub' registers a receipt and does not forward in-process, for any flavor", async () => {
        const h = harness()
        const result = await settlePeerReply(h.base)
        expect(h.registerReceipt).toHaveBeenCalledWith('child-1', { parentSessionId: 'home-1', taskLocalId: 'ping-peer-1' })
        expect(h.forward).not.toHaveBeenCalled()
        expect(result).toEqual(hubNote)
    })

    it('falls back to the caller watch only when the hub definitely refused, and the caller can keep one (MCP)', async () => {
        const register = vi.fn(async () => { throw refused(404) })
        const h = harness({ flavorSupported: true, registerReceipt: register })
        const result = await settlePeerReply(h.base)
        expect(register).toHaveBeenCalledTimes(1)
        expect(h.forward).toHaveBeenCalledWith({ peerSessionId: 'child-1', taskLocalId: 'ping-peer-1', callerSessionId: 'home-1' })
        expect(result.mode).toBe('caller')
        expect(result.note).toBe("; the hub would not take the receipt (register reply receipt failed: HTTP 404) — this session's hapi process watches instead: its reply will be posted here")

        // A peer that cannot report a turn's end gets no watch either; it is told so, and the hub is asked only once.
        const unsupportedRegister = vi.fn(async () => { throw refused(403, 'not allowed') })
        const unsupported = harness({ registerReceipt: unsupportedRegister })
        const r = await settlePeerReply(unsupported.base)
        expect(r.mode).toBe('unavailable')
        expect(unsupportedRegister).toHaveBeenCalledTimes(1)
        expect(unsupported.forward).not.toHaveBeenCalled()
        expect(r.note).toBe('; the hub would not take the receipt (register reply receipt failed: not allowed), so the reply will NOT be posted back — check the peer later with inspect_peer')
    })

    it('explains instead of watching when the hub refused and the caller cannot keep a watch (shell)', async () => {
        const register = vi.fn(async () => { throw refused(404) })
        const h = harness({ onHubRefusal: 'report', registerReceipt: register })
        const result = await settlePeerReply(h.base)
        expect(register).toHaveBeenCalledTimes(1)
        expect(h.forward).not.toHaveBeenCalled()
        expect(result.mode).toBe('unavailable')
        expect(result.note).toBe('; the hub would not take the receipt (register reply receipt failed: HTTP 404), so the reply will NOT be posted back — check the peer later with inspect_peer')
    })

    it('an unknown outcome (timeout, a dropped connection, 5xx) is tried once more; when that lands, nobody watches from here', async () => {
        let attempts = 0
        const register = vi.fn(async () => { attempts += 1; if (attempts === 1) throw unknownOutcome(); return { id: 'r1' } })
        const h = harness({ flavorSupported: true, registerReceipt: register })
        const result = await settlePeerReply(h.base)
        expect(register).toHaveBeenCalledTimes(2)
        expect(register).toHaveBeenLastCalledWith('child-1', { parentSessionId: 'home-1', taskLocalId: 'ping-peer-1' })
        expect(h.forward).not.toHaveBeenCalled()
        expect(result).toEqual(hubNote)
    })

    it('an unknown outcome after the second try is reported as such: never a second delivery path', async () => {
        const failures = [
            unknownOutcome(),
            new SessionReceiptError('failed', 'register reply receipt failed: HTTP 503', 503),
            new Error('socket hang up')
        ]
        for (const onHubRefusal of ['forward', 'report'] as const) {
            for (const failure of failures) {
                const register = vi.fn(async () => { throw failure })
                const h = harness({ onHubRefusal, flavorSupported: true, registerReceipt: register })
                const result = await settlePeerReply(h.base)
                expect(register, failure.message).toHaveBeenCalledTimes(2)
                // To watch from here as well would deliver the reply twice, if the hub did take it.
                expect(h.forward, `${onHubRefusal} ${failure.message}`).not.toHaveBeenCalled()
                expect(result.mode).toBe('unavailable')
                expect(result.note, failure.message).toMatch(/^; whether the hub will post its reply is unknown \(/)
                expect(result.note).toContain('inspect_peer')
            }
        }
    })

    it('keeps the outcome unknown when the retry is rejected (e.g. 429 or 4xx) instead of starting a second delivery path', async () => {
        for (const onHubRefusal of ['forward', 'report'] as const) {
            for (const second of [refused(429, 'At most 50 receipts may wait on one session at a time'), refused(404), new SessionReceiptError('auth_failed', 'exchange failed')]) {
                let attempts = 0
                const register = vi.fn(async () => { attempts += 1; if (attempts === 1) throw unknownOutcome(); throw second })
                const h = harness({ onHubRefusal, flavorSupported: true, registerReceipt: register })
                const result = await settlePeerReply(h.base)
                expect(register, onHubRefusal).toHaveBeenCalledTimes(2)
                // The first request may have been registered: to watch from here as well could deliver the reply twice.
                expect(h.forward, onHubRefusal).not.toHaveBeenCalled()
                expect(result.mode).toBe('unavailable')
                expect(result.note).toMatch(/^; whether the hub will post its reply is unknown \(/)
            }
        }
    })

    it('says so when the hub answers with a receipt that was already delivered', async () => {
        const h = harness({ registerReceipt: vi.fn(async () => ({ id: 'r1', state: 'delivered' })) })
        expect(await settlePeerReply(h.base)).toEqual({
            mode: 'hub', forwarded: false, note: '; this message was registered before and its reply was already posted here'
        })
    })

    it("replyVia 'caller' forwards for agents that report a turn's end, and lets the hub wait for the others", async () => {
        const ok = harness({ via: 'caller', flavorSupported: true })
        expect(await settlePeerReply(ok.base)).toEqual({ mode: 'caller', forwarded: true, note: '; its reply will be posted here' })
        expect(ok.forward).toHaveBeenCalledTimes(1)
        expect(ok.registerReceipt).not.toHaveBeenCalled()

        const pi = harness({ via: 'caller', flavorSupported: false, task: { sessionId: 'c', localId: 'l', flavor: 'pi' } })
        expect(await settlePeerReply(pi.base)).toEqual(hubNote)
        expect(pi.registerReceipt).toHaveBeenCalledWith('c', { parentSessionId: 'home-1', taskLocalId: 'l' })
        expect(pi.forward).not.toHaveBeenCalled()

        const register = vi.fn(async () => { throw refused(404) })
        const refusedPi = harness({ via: 'caller', flavorSupported: false, registerReceipt: register, task: { sessionId: 'c', localId: 'l', flavor: 'pi' } })
        const r = await settlePeerReply(refusedPi.base)
        expect(r.mode).toBe('unavailable')
        expect(register).toHaveBeenCalledTimes(1)
        expect(refusedPi.forward).not.toHaveBeenCalled()
    })

    it('refuses when the message could not be identified or the calling session is unknown', async () => {
        const unidentified = harness({ task: { sessionId: 'c', localId: undefined, flavor: 'claude' } })
        const r = await settlePeerReply(unidentified.base)
        expect(r.mode).toBe('unavailable')
        expect(r.note).toContain('could not be identified')
        expect(unidentified.registerReceipt).not.toHaveBeenCalled()

        const noCaller = harness({ callerSessionId: ' ' })
        const r2 = await settlePeerReply(noCaller.base)
        expect(r2.mode).toBe('unavailable')
        expect(r2.note).toContain('calling session id is unknown')
        expect(noCaller.registerReceipt).not.toHaveBeenCalled()
    })
})
