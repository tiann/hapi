import { describe, expect, it, mock } from 'bun:test'
import type { SessionEndReason } from '@hapi/protocol'
import type { Session } from '../sync/syncEngine'
import { VisibilityTracker } from '../visibility/visibilityTracker'
import { ServerChanChannel, resolveServerChanUrl } from './channel'

function createSession(overrides: Partial<Session> = {}): Session {
    return {
        id: 'session-1',
        namespace: 'default',
        seq: 1,
        createdAt: 0,
        updatedAt: 0,
        active: true,
        activeAt: 0,
        metadata: {
            path: 'F:\\develop\\code\\usdt',
            host: 'DESKTOP'
        },
        metadataVersion: 0,
        agentState: null,
        agentStateVersion: 0,
        thinking: false,
        thinkingAt: 0,
        model: null,
        modelReasoningEffort: null,
        effort: null,
        serviceTier: null,
        ...overrides
    }
}

describe('ServerChanChannel', () => {
    it('sends session completion notifications', async () => {
        const fetchMock = mock(async () => new Response('ok', { status: 200 }))
        const originalFetch = globalThis.fetch
        globalThis.fetch = fetchMock as unknown as typeof fetch

        try {
            const channel = new ServerChanChannel('SCT_TEST', 'https://hapi.example.com')
            await channel.sendSessionCompletion(createSession({
                id: 'session-complete',
                metadata: {
                    path: 'F:\\develop\\code\\usdt',
                    host: 'DESKTOP',
                    name: 'USDT review'
                }
            }), 'completed' satisfies SessionEndReason)

            expect(fetchMock).toHaveBeenCalledTimes(1)
            const call = fetchMock.mock.calls[0] as unknown[] | undefined
            const url = call?.[0]
            const init = call?.[1] as RequestInit | undefined
            expect(String(url)).toContain('https://sctapi.ftqq.com/SCT_TEST.send')
            expect((init?.body as URLSearchParams).get('title')).toBe('HAPI Session completed')
        } finally {
            globalThis.fetch = originalFetch
        }
    })

    it('suppresses every notification when the namespace has a visible connection', async () => {
        const fetchMock = mock(async () => new Response('ok', { status: 200 }))
        const originalFetch = globalThis.fetch
        globalThis.fetch = fetchMock as unknown as typeof fetch

        try {
            const visibilityTracker = new VisibilityTracker()
            visibilityTracker.registerConnection('visible-1', 'default', 'visible')
            const channel = new ServerChanChannel(
                'SCT_TEST',
                'https://hapi.example.com',
                visibilityTracker,
                true
            )

            await channel.sendReady(createSession())
            await channel.sendPermissionRequest(createSession())
            await channel.sendSessionCompletion(createSession(), 'completed' satisfies SessionEndReason)

            expect(fetchMock).not.toHaveBeenCalled()
        } finally {
            globalThis.fetch = originalFetch
        }
    })

    it('keeps sending when background-only mode is disabled', async () => {
        const fetchMock = mock(async () => new Response('ok', { status: 200 }))
        const originalFetch = globalThis.fetch
        globalThis.fetch = fetchMock as unknown as typeof fetch

        try {
            const visibilityTracker = new VisibilityTracker()
            visibilityTracker.registerConnection('visible-1', 'default', 'visible')
            const channel = new ServerChanChannel(
                'SCT_TEST',
                'https://hapi.example.com',
                visibilityTracker,
                false
            )

            await channel.sendReady(createSession())

            expect(fetchMock).toHaveBeenCalledTimes(1)
        } finally {
            globalThis.fetch = originalFetch
        }
    })

    it('sends when the namespace has no visible connection', async () => {
        const fetchMock = mock(async () => new Response('ok', { status: 200 }))
        const originalFetch = globalThis.fetch
        globalThis.fetch = fetchMock as unknown as typeof fetch

        try {
            const visibilityTracker = new VisibilityTracker()
            visibilityTracker.registerConnection('hidden-1', 'default', 'hidden')
            const channel = new ServerChanChannel(
                'SCT_TEST',
                'https://hapi.example.com',
                visibilityTracker,
                true
            )

            await channel.sendReady(createSession())

            expect(fetchMock).toHaveBeenCalledTimes(1)
        } finally {
            globalThis.fetch = originalFetch
        }
    })

    it('only considers visible connections in the same namespace', async () => {
        const fetchMock = mock(async () => new Response('ok', { status: 200 }))
        const originalFetch = globalThis.fetch
        globalThis.fetch = fetchMock as unknown as typeof fetch

        try {
            const visibilityTracker = new VisibilityTracker()
            visibilityTracker.registerConnection('visible-1', 'other-namespace', 'visible')
            const channel = new ServerChanChannel(
                'SCT_TEST',
                'https://hapi.example.com',
                visibilityTracker,
                true
            )

            await channel.sendReady(createSession())

            expect(fetchMock).toHaveBeenCalledTimes(1)
        } finally {
            globalThis.fetch = originalFetch
        }
    })

    describe('resolveServerChanUrl', () => {
        it('routes ServerChan Max (scx-) keys with case preserved and trims whitespace', () => {
            expect(resolveServerChanUrl('scx-12345-AbCdEfGhIjKlMnOpQrStUvWx')).toBe(
                'https://12345.max.ft07.com/scx-12345-AbCdEfGhIjKlMnOpQrStUvWx.send'
            )
            expect(resolveServerChanUrl('  scx-12345-AbCdEfGhIjKlMnOpQrStUvWx \n')).toBe(
                'https://12345.max.ft07.com/scx-12345-AbCdEfGhIjKlMnOpQrStUvWx.send'
            )
            expect(resolveServerChanUrl('scx-12345678901234567890-TokenCase')).toBe(
                'https://12345678901234567890.max.ft07.com/scx-12345678901234567890-TokenCase.send'
            )
        })

        it('routes ServerChan 3 (sctp) keys and trims whitespace', () => {
            expect(resolveServerChanUrl('sctp12345tAbCdEf')).toBe(
                'https://12345.push.ft07.com/send/sctp12345tAbCdEf.send'
            )
            expect(resolveServerChanUrl('  sctp12345tAbCdEf  ')).toBe(
                'https://12345.push.ft07.com/send/sctp12345tAbCdEf.send'
            )
        })

        it('routes ServerChan Turbo (SCT) keys and trims whitespace', () => {
            expect(resolveServerChanUrl('SCT12345TAbCdEf')).toBe(
                'https://sctapi.ftqq.com/SCT12345TAbCdEf.send'
            )
            expect(resolveServerChanUrl('  SCT12345TAbCdEf  ')).toBe(
                'https://sctapi.ftqq.com/SCT12345TAbCdEf.send'
            )
        })

        it('rejects invalid scx- keys without fallback or leaking the SendKey', () => {
            const invalidKeys = [
                'scx-0-abc',
                'scx-01-abc',
                'scx-abc-def',
                'scx-1-',
                'scx-1',
                'scx-',
                'scx-123456789012345678901-toolong'
            ]

            for (const invalidKey of invalidKeys) {
                let thrown: Error | null = null
                try {
                    resolveServerChanUrl(invalidKey)
                } catch (error) {
                    thrown = error as Error
                }
                expect(thrown).not.toBeNull()
                expect(thrown?.message).not.toContain(invalidKey)
                expect(thrown?.message).not.toContain('sctapi.ftqq.com')
            }
        })

        it('rejects invalid sctp keys without fallback or leaking the SendKey', () => {
            const invalidKeys = ['sctp', 'sctpabc', 'sctp12345', 'sctp12345t', 'sctptAbCdEf']

            for (const invalidKey of invalidKeys) {
                let thrown: Error | null = null
                try {
                    resolveServerChanUrl(invalidKey)
                } catch (error) {
                    thrown = error as Error
                }
                expect(thrown).not.toBeNull()
                expect(thrown?.message).not.toContain(invalidKey)
                expect(thrown?.message).not.toContain('sctapi.ftqq.com')
            }
        })

        it('rejects empty or whitespace-only SendKeys', () => {
            expect(() => resolveServerChanUrl('')).toThrow()
            expect(() => resolveServerChanUrl('   \t\n  ')).toThrow()
        })
    })

    it('sends POST requests to the routed endpoint for Max, SC3, and Turbo SendKeys', async () => {
        const cases = [
            {
                sendKey: 'scx-12345-AbCdEfGhIjKlMnOpQrStUvWx',
                expectedUrl: 'https://12345.max.ft07.com/scx-12345-AbCdEfGhIjKlMnOpQrStUvWx.send'
            },
            {
                sendKey: 'sctp12345tAbCdEf',
                expectedUrl: 'https://12345.push.ft07.com/send/sctp12345tAbCdEf.send'
            },
            {
                sendKey: 'SCT12345TAbCdEf',
                expectedUrl: 'https://sctapi.ftqq.com/SCT12345TAbCdEf.send'
            }
        ]

        const originalFetch = globalThis.fetch

        try {
            for (const testCase of cases) {
                const fetchMock = mock(async () => new Response(JSON.stringify({ code: 0, message: 'ok', data: {} }), {
                    status: 200,
                    headers: { 'content-type': 'application/json' }
                }))
                globalThis.fetch = fetchMock as unknown as typeof fetch

                const channel = new ServerChanChannel(testCase.sendKey, 'https://hapi.example.com')
                await channel.sendReady(createSession({
                    id: 'session-route',
                    metadata: {
                        path: '/repo/app',
                        host: 'devbox',
                        name: 'Route test'
                    }
                }))

                expect(fetchMock).toHaveBeenCalledTimes(1)
                const call = fetchMock.mock.calls[0] as unknown[] | undefined
                const url = call?.[0]
                const init = call?.[1] as RequestInit | undefined
                expect(url).toBe(testCase.expectedUrl)
                expect(init?.method).toBe('POST')
                expect((init?.headers as Record<string, string>)['content-type']).toBe('application/x-www-form-urlencoded')
                const body = init?.body as URLSearchParams
                expect(body.get('title')).toBe('HAPI Ready for input')
                expect(body.get('desp')).toContain('Route test')
                expect(body.get('desp')).toContain('https://hapi.example.com/sessions/session-route')
            }
        } finally {
            globalThis.fetch = originalFetch
        }
    })

    it('rejects invalid scx- and sctp SendKeys before making any HTTP request and never leaks the key', async () => {
        const fetchMock = mock(async () => new Response('ok', { status: 200 }))
        const originalFetch = globalThis.fetch
        globalThis.fetch = fetchMock as unknown as typeof fetch

        try {
            for (const invalidKey of ['scx-0-abc', 'scx-abc-def', 'scx-1-', 'scx-1', 'sctpabc', 'sctp12345', 'sctp12345t']) {
                const channel = new ServerChanChannel(invalidKey, 'https://hapi.example.com')
                let thrown: Error | null = null
                try {
                    await channel.sendReady(createSession())
                } catch (error) {
                    thrown = error as Error
                }
                expect(thrown).not.toBeNull()
                expect(thrown?.message).not.toContain(invalidKey)
                expect(thrown?.message).not.toContain('sctapi.ftqq.com')
            }
            expect(fetchMock).not.toHaveBeenCalled()
        } finally {
            globalThis.fetch = originalFetch
        }
    })

    it('does not leak the SendKey in HTTP error messages even when the response body or statusText echoes the URL', async () => {
        const sendKey = 'scx-12345-AbCdEfGhIjKlMnOpQrStUvWx'
        const echoedUrl = `https://12345.max.ft07.com/${sendKey}.send`
        const fetchMock = mock(async () => new Response(`upstream failed for ${echoedUrl}`, {
            status: 401,
            statusText: `Unauthorized for ${echoedUrl}`
        }))
        const originalFetch = globalThis.fetch
        globalThis.fetch = fetchMock as unknown as typeof fetch

        try {
            const channel = new ServerChanChannel(sendKey, 'https://hapi.example.com')
            let thrown: Error | null = null
            try {
                await channel.sendReady(createSession())
            } catch (error) {
                thrown = error as Error
            }
            expect(thrown).not.toBeNull()
            expect(thrown?.message).toContain('HTTP 401')
            expect(thrown?.message).not.toContain(sendKey)
            expect(thrown?.message).not.toContain('12345.max.ft07.com')
        } finally {
            globalThis.fetch = originalFetch
        }
    })

    it('throws a sanitized error when reading or parsing an HTTP 200 response fails for Max or SC3', async () => {
        const cases = [
            { sendKey: 'scx-12345-AbCdEfGhIjKlMnOpQrStUvWx', edition: 'ServerChan Max' },
            { sendKey: 'sctp12345tAbCdEf', edition: 'ServerChan 3' }
        ]
        const originalFetch = globalThis.fetch

        try {
            for (const testCase of cases) {
                const bodyReadError = Object.assign(
                    new Error(`Connection reset while reading ${testCase.sendKey}`),
                    { code: 'ECONNRESET', path: `https://12345.max.ft07.com/${testCase.sendKey}.send` }
                )
                const brokenResponse = {
                    ok: true,
                    status: 200,
                    statusText: 'OK',
                    text: async () => {
                        throw bodyReadError
                    }
                } as unknown as Response
                globalThis.fetch = mock(async () => brokenResponse) as unknown as typeof fetch

                const channel = new ServerChanChannel(testCase.sendKey, 'https://hapi.example.com')
                let thrown: (Error & { path?: unknown; cause?: unknown }) | null = null
                try {
                    await channel.sendReady(createSession())
                } catch (error) {
                    thrown = error as Error & { path?: unknown; cause?: unknown }
                }
                expect(thrown).not.toBeNull()
                expect(thrown?.message).toContain(testCase.edition)
                expect(thrown?.message).toContain('ECONNRESET')
                expect(thrown?.message).not.toContain(testCase.sendKey)
                expect(thrown?.path).toBeUndefined()
                expect(thrown?.cause).toBeUndefined()

                // Non-JSON 200 response for Max / SC3 should also reject cleanly
                globalThis.fetch = mock(async () => new Response('<html>unexpected</html>', { status: 200 })) as unknown as typeof fetch
                let parseThrown: Error | null = null
                try {
                    await channel.sendReady(createSession())
                } catch (error) {
                    parseThrown = error as Error
                }
                expect(parseThrown).not.toBeNull()
                expect(parseThrown?.message).toContain(testCase.edition)
                expect(parseThrown?.message).not.toContain(testCase.sendKey)
            }
        } finally {
            globalThis.fetch = originalFetch
        }
    })

    it('sanitizes transport errors that carry the request URL in error.path or error.message', async () => {
        const sendKey = 'scx-12345-AbCdEfGhIjKlMnOpQrStUvWx'
        const targetUrl = `https://12345.max.ft07.com/${sendKey}.send`
        const bunError = Object.assign(new Error(`Unable to connect to ${targetUrl}`), {
            code: 'ConnectionRefused',
            path: targetUrl
        })
        const fetchMock = mock(async () => {
            throw bunError
        })
        const originalFetch = globalThis.fetch
        globalThis.fetch = fetchMock as unknown as typeof fetch

        try {
            const channel = new ServerChanChannel(sendKey, 'https://hapi.example.com')
            let thrown: (Error & { path?: unknown; cause?: unknown }) | null = null
            try {
                await channel.sendReady(createSession())
            } catch (error) {
                thrown = error as Error & { path?: unknown; cause?: unknown }
            }
            expect(thrown).not.toBeNull()
            expect(thrown?.message).toContain('ServerChan Max')
            expect(thrown?.message).toContain('ConnectionRefused')
            expect(thrown?.message).not.toContain(sendKey)
            expect(thrown?.message).not.toContain('12345.max.ft07.com')
            expect(thrown?.path).toBeUndefined()
            expect(thrown?.cause).toBeUndefined()
        } finally {
            globalThis.fetch = originalFetch
        }
    })

    it('throws a sanitized error when HTTP 200 returns a nonzero JSON API code', async () => {
        const cases = [
            { sendKey: 'sctp12345tAbCdEf', edition: 'ServerChan 3' },
            { sendKey: 'scx-12345-AbCdEfGhIjKlMnOpQrStUvWx', edition: 'ServerChan Max' }
        ]
        const originalFetch = globalThis.fetch

        try {
            for (const testCase of cases) {
                const fetchMock = mock(async () => new Response(JSON.stringify({
                    code: 40001,
                    message: `invalid sendkey ${testCase.sendKey}`
                }), {
                    status: 200,
                    headers: { 'content-type': 'application/json' }
                }))
                globalThis.fetch = fetchMock as unknown as typeof fetch

                const channel = new ServerChanChannel(testCase.sendKey, 'https://hapi.example.com')
                let thrown: Error | null = null
                try {
                    await channel.sendReady(createSession())
                } catch (error) {
                    thrown = error as Error
                }
                expect(thrown).not.toBeNull()
                expect(thrown?.message).toContain(testCase.edition)
                expect(thrown?.message).toContain('40001')
                expect(thrown?.message).not.toContain(testCase.sendKey)
            }
        } finally {
            globalThis.fetch = originalFetch
        }
    })
})
