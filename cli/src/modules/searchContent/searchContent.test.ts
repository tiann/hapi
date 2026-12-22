import { describe, expect, it, vi } from 'vitest'
import {
    SearchContentError,
    exitCodeForSearchContentError,
    searchSessionContent,
    formatSearchContentMatches,
    _test,
    type SearchContentMatch
} from './searchContent'

describe('parseContentSearchBody', () => {
    it('parses hub { results: [{ session, match }] } shape', () => {
        const result = _test.parseContentSearchBody({
            results: [{
                session: {
                    id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
                    metadata: { name: 'Transcript search', path: '/work/example', flavor: 'cursor' }
                },
                match: {
                    messageId: 'msg-1',
                    role: 'assistant',
                    seq: 12,
                    createdAt: 1_700_000_000_000,
                    snippet: 'build ran clean'
                }
            }]
        })
        expect(result.total).toBe(1)
        expect(result.matches[0]?.sessionId).toBe('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')
        expect(result.matches[0]?.name).toBe('Transcript search')
        expect(result.matches[0]?.snippet).toContain('build ran clean')
    })

    it('refuses bare success without results[] (no silent empty)', () => {
        expect(() => _test.parseContentSearchBody({ ok: true })).toThrow(SearchContentError)
        expect(() => _test.parseContentSearchBody([])).toThrow(SearchContentError)
        expect(() => _test.parseContentSearchBody(null)).toThrow(SearchContentError)
    })

    it('accepts explicit empty results as a real empty corpus', () => {
        const result = _test.parseContentSearchBody({ results: [] })
        expect(result.matches).toEqual([])
        expect(result.total).toBe(0)
        expect(result.hasPotentiallyIncompleteResults).toBe(false)
    })

    it('carries hasPotentiallyIncompleteResults through, defaulting to false', () => {
        expect(_test.parseContentSearchBody({ results: [] }).hasPotentiallyIncompleteResults).toBe(false)
        expect(_test.parseContentSearchBody({ results: [], hasPotentiallyIncompleteResults: true }).hasPotentiallyIncompleteResults).toBe(true)
        // Not a boolean — do not coerce a truthy non-boolean into a capped-search claim.
        expect(_test.parseContentSearchBody({ results: [], hasPotentiallyIncompleteResults: 'yes' }).hasPotentiallyIncompleteResults).toBe(false)
    })
})

describe('formatSearchContentMatches', () => {
    const makeMatch = (overrides: Partial<SearchContentMatch> = {}): SearchContentMatch => ({
        sessionId: '11111111-2222-3333-4444-555555555555',
        name: 'Peer',
        path: null,
        flavor: null,
        agentSessionId: null,
        messageId: 'm1',
        role: 'user',
        seq: 1,
        createdAt: 1,
        snippet: 'hello',
        truncated: false,
        ...overrides
    })

    it('labels real empty differently from failure copy', () => {
        const text = formatSearchContentMatches(
            { matches: [], total: 0, hasPotentiallyIncompleteResults: false, requestedLimit: 50 },
            { query: 'xyzzy' }
        )
        expect(text).toContain('real empty result')
        expect(text).toContain(_test.TRIGRAM_HINT)
    })

    it('explains index truncation (not a scan cap) on a hasPotentiallyIncompleteResults page, with no "raise limit" advice', () => {
        const text = formatSearchContentMatches(
            { matches: [], total: 0, hasPotentiallyIncompleteResults: true, requestedLimit: 50 },
            { query: 'xyzzy' }
        )
        expect(text).toContain('truncated search index')
        expect(text).not.toContain('raise limit')
    })

    it('reserves "raise limit" advice for a genuinely full page, not index truncation', () => {
        const matches = [makeMatch()]
        const text = formatSearchContentMatches(
            { matches, total: 1, hasPotentiallyIncompleteResults: false, requestedLimit: 1 },
            { query: 'hello' }
        )
        expect(text).toContain('raise limit')
        expect(text).toContain('does not report a true total')
    })

    it('does not claim a full page when matches are fewer than requestedLimit', () => {
        const text = formatSearchContentMatches(
            { matches: [makeMatch()], total: 1, hasPotentiallyIncompleteResults: false, requestedLimit: 50 },
            { query: 'hello' }
        )
        expect(text).not.toContain('raise limit')
        expect(text).not.toContain('does not report a true total')
    })

    it('prints the full session id, not a truncated prefix, so it can be pasted into inspect_peer', () => {
        const sessionId = '11111111-2222-3333-4444-555555555555'
        const text = formatSearchContentMatches(
            {
                matches: [makeMatch({ sessionId })],
                total: 1,
                hasPotentiallyIncompleteResults: false,
                requestedLimit: 50
            },
            { query: 'hello' }
        )
        expect(text).toContain(`id=${sessionId}`)
        expect(text).not.toContain(`id=${sessionId.slice(0, 8)}…`)
    })

    it('strips terminal control sequences from an untrusted transcript snippet', () => {
        const text = formatSearchContentMatches(
            {
                // A clear-screen CSI sequence and a bare BEL, embedded in
                // otherwise normal text. The VT stripper's exact handling of
                // text adjacent to an escape sequence isn't this test's
                // concern — only that no raw control byte reaches a
                // terminal, and that plain text outside any sequence
                // survives.
                matches: [makeMatch({ snippet: 'before\x1b[2Jmiddle text\x07end' })],
                total: 1,
                hasPotentiallyIncompleteResults: false,
                requestedLimit: 50
            },
            { query: 'before' }
        )
        expect(text).not.toContain('\x1b')
        expect(text).not.toContain('\x07')
        expect(text).toContain('before')
        expect(text).toContain('end')
    })

    it('describes the count as matching sessions, not a message count', () => {
        const text = formatSearchContentMatches(
            { matches: [makeMatch()], total: 1, hasPotentiallyIncompleteResults: false, requestedLimit: 50 },
            { query: 'hello' }
        )
        expect(text).toContain('matching session')
    })

    it('labels the shown count distinctly from the total when maxRows cuts the page short', () => {
        const text = formatSearchContentMatches(
            {
                matches: [makeMatch({ sessionId: 'a' }), makeMatch({ sessionId: 'b' })],
                total: 2,
                hasPotentiallyIncompleteResults: false,
                requestedLimit: 50
            },
            { query: 'hello', maxRows: 1 }
        )
        expect(text).toContain('Found 2 matching session(s)')
        expect(text).toContain('showing 1')
    })

    it('does not add a shown-count qualifier when every match is listed', () => {
        const text = formatSearchContentMatches(
            { matches: [makeMatch()], total: 1, hasPotentiallyIncompleteResults: false, requestedLimit: 50 },
            { query: 'hello' }
        )
        expect(text).not.toContain('showing')
    })

    it('flags a per-row truncated index and explains it once in the footer', () => {
        const text = formatSearchContentMatches(
            {
                matches: [makeMatch({ truncated: true })],
                total: 1,
                hasPotentiallyIncompleteResults: false,
                requestedLimit: 50
            },
            { query: 'hello' }
        )
        expect(text).toContain('[index truncated]')
        expect(text).toContain('search index was truncated')
    })

    it('does not mention index truncation when no match was truncated', () => {
        const text = formatSearchContentMatches(
            { matches: [makeMatch({ truncated: false })], total: 1, hasPotentiallyIncompleteResults: false, requestedLimit: 50 },
            { query: 'hello' }
        )
        expect(text).not.toContain('[index truncated]')
        expect(text).not.toContain('search index was truncated')
    })
})

describe('searchSessionContent', () => {
    it('refuses under HAPI_DISABLE_PEER_TOOLS before any request', async () => {
        process.env.HAPI_DISABLE_PEER_TOOLS = '1'
        const http = { post: vi.fn(), get: vi.fn() }
        try {
            await expect(searchSessionContent({
                query: 'distinctiveterm',
                apiUrl: 'http://hub.test',
                accessToken: 'x',
                http: http as never
            })).rejects.toMatchObject({ code: 'disabled' })
            expect(http.post).not.toHaveBeenCalled()
            expect(http.get).not.toHaveBeenCalled()
        } finally {
            delete process.env.HAPI_DISABLE_PEER_TOOLS
        }
    })

    it('throws auth_failed on JWT exchange failure — never returns []', async () => {
        const http = {
            post: vi.fn(async () => ({ status: 401, data: { error: 'unauthorized' } })),
            get: vi.fn(async () => ({ status: 200, data: { results: [] } }))
        }

        await expect(searchSessionContent({
            query: 'distinctiveterm',
            apiUrl: 'http://hub.test',
            accessToken: 'fake-token',
            http: http as never
        })).rejects.toMatchObject({
            name: 'SearchContentError',
            code: 'auth_failed'
        })
        expect(http.get).not.toHaveBeenCalled()
    })

    it('throws auth_failed when content-search returns 401 after JWT', async () => {
        const http = {
            post: vi.fn(async (url: string) => url.endsWith('/api/auth')
                ? { status: 200, data: { token: 'jwt-ok' } }
                : { status: 401, data: { error: 'token expired' } }),
            get: vi.fn()
        }

        await expect(searchSessionContent({
            query: 'distinctiveterm',
            apiUrl: 'http://hub.test',
            accessToken: 'fake-token',
            http: http as never
        })).rejects.toMatchObject({
            code: 'auth_failed'
        })
    })

    it('throws unavailable when hub lacks the route (404)', async () => {
        const http = {
            post: vi.fn(async (url: string) => url.endsWith('/api/auth')
                ? { status: 200, data: { token: 'jwt-ok' } }
                : { status: 404, data: { error: 'Not Found' } }),
            get: vi.fn()
        }

        await expect(searchSessionContent({
            query: 'distinctiveterm',
            apiUrl: 'http://hub.test',
            accessToken: 'fake-token',
            http: http as never
        })).rejects.toMatchObject({
            code: 'unavailable'
        })
    })

    it('returns matches on success', async () => {
        const http = {
            post: vi.fn(async (url: string) => url.endsWith('/api/auth')
                ? { status: 200, data: { token: 'jwt-ok' } }
                : {
                    status: 200,
                    data: {
                        results: [{
                            session: { id: '11111111-2222-3333-4444-555555555555', metadata: { name: 'Peer' } },
                            match: {
                                messageId: 'm1',
                                role: 'user',
                                seq: 1,
                                createdAt: 1,
                                snippet: 'hello distinctiveterm'
                            }
                        }]
                    }
                }),
            get: vi.fn()
        }

        const result = await searchSessionContent({
            query: 'distinctiveterm',
            apiUrl: 'http://hub.test',
            accessToken: 'fake-token',
            limit: 17,
            http: http as never
        })
        expect(result.matches).toHaveLength(1)
        expect(result.matches[0]?.snippet).toContain('distinctiveterm')
        expect(http.get).not.toHaveBeenCalled()
        // Carried through so formatSearchContentMatches can tell a full page
        // (ambiguous — hub reports no true total) from a short one.
        expect(result.requestedLimit).toBe(17)
    })

    it('flags a full page on the default limit too, not only an explicit one — 50 of 50, no explicit limit passed', async () => {
        const fiftyResults = Array.from({ length: 50 }, (_, i) => ({
            session: { id: `11111111-2222-3333-4444-${String(i).padStart(12, '0')}`, metadata: { name: `Peer ${i}` } },
            match: { messageId: `m${i}`, role: 'user', seq: 1, createdAt: 1, snippet: 'distinctiveterm' }
        }))
        const http = {
            post: vi.fn(async (url: string) => url.endsWith('/api/auth')
                ? { status: 200, data: { token: 'jwt-ok' } }
                : { status: 200, data: { results: fiftyResults } }),
            get: vi.fn()
        }

        const result = await searchSessionContent({
            query: 'distinctiveterm',
            apiUrl: 'http://hub.test',
            accessToken: 'fake-token',
            // No `limit` — exercising the default (50), not an explicit one.
            http: http as never
        })
        expect(result.matches).toHaveLength(50)
        expect(result.requestedLimit).toBe(50)

        const text = formatSearchContentMatches(result, { query: 'distinctiveterm' })
        expect(text).toContain('raise limit')
        expect(text).toContain('does not report a true total')
    })

    it('rejects empty query before any request', async () => {
        const http = { post: vi.fn(), get: vi.fn() }
        await expect(searchSessionContent({
            query: '  ',
            accessToken: 'x',
            apiUrl: 'http://hub.test',
            http: http as never
        })).rejects.toMatchObject({ code: 'bad_args' })
        expect(http.post).not.toHaveBeenCalled()
        expect(http.get).not.toHaveBeenCalled()
    })

    it('rejects a single-character query (trigram floor)', async () => {
        await expect(searchSessionContent({
            query: 'a',
            accessToken: 'x',
            apiUrl: 'http://hub.test'
        })).rejects.toMatchObject({ code: 'bad_args' })
    })

    it('rejects a single astral emoji — 2 UTF-16 units but 1 code point, under the real floor', async () => {
        // '😀'.length === 2 (surrogate pair); a .length-based floor would
        // wrongly accept this as "2 characters" when the hub's own floor
        // (code points) sees exactly 1.
        await expect(searchSessionContent({
            query: '😀',
            accessToken: 'x',
            apiUrl: 'http://hub.test'
        })).rejects.toMatchObject({ code: 'bad_args' })
    })

    it('accepts a query over 200 UTF-16 units that is under 200 code points', async () => {
        // 150 astral characters: 300 UTF-16 units, 150 code points. A
        // .length-based cap (UTF-16 units) would wrongly reject this; the
        // hub's own cap (code points) accepts it.
        const query = '😀'.repeat(150)
        expect(query.length).toBe(300)
        expect(Array.from(query).length).toBe(150)
        const http = {
            post: vi.fn(async (url: string) => url.endsWith('/api/auth')
                ? { status: 200, data: { token: 'jwt-ok' } }
                : { status: 200, data: { results: [] } }),
            get: vi.fn()
        }
        await expect(searchSessionContent({
            query,
            accessToken: 'x',
            apiUrl: 'http://hub.test',
            http: http as never
        })).resolves.toMatchObject({ matches: [] })
    })

    it('always POSTs the query in the body, never as a GET param — keeps it out of hub access logs', async () => {
        const http = {
            post: vi.fn(async (url: string, body?: unknown) => {
                if (url.endsWith('/api/auth')) return { status: 200, data: { token: 'jwt-ok' } }
                expect(body).toMatchObject({ query: 'distinctiveterm' })
                return { status: 200, data: { results: [] } }
            }),
            get: vi.fn()
        }

        await searchSessionContent({
            query: 'distinctiveterm',
            apiUrl: 'http://hub.test',
            accessToken: 'fake-token',
            http: http as never
        })

        expect(http.get).not.toHaveBeenCalled()
        expect(http.post).toHaveBeenCalledTimes(2) // JWT exchange + content-search

        http.post.mockClear()
        await searchSessionContent({
            query: 'distinctiveterm',
            apiUrl: 'http://hub.test',
            accessToken: 'fake-token',
            sessionIds: ['session-a', 'session-b'],
            http: http as never
        })

        expect(http.get).not.toHaveBeenCalled()
        expect(http.post).toHaveBeenCalledTimes(2) // JWT exchange + content-search
    })

    it('rejects a blank sessionId instead of silently widening to every session', async () => {
        const http = { post: vi.fn(), get: vi.fn() }
        await expect(searchSessionContent({
            query: 'distinctiveterm',
            apiUrl: 'http://hub.test',
            accessToken: 'x',
            sessionId: '   ',
            http: http as never
        })).rejects.toMatchObject({ code: 'bad_args' })
        // Scope is validated before any request, including the JWT exchange.
        expect(http.post).not.toHaveBeenCalled()
    })

    it('rejects a blank entry inside sessionIds the same way', async () => {
        const http = { post: vi.fn(), get: vi.fn() }
        await expect(searchSessionContent({
            query: 'distinctiveterm',
            apiUrl: 'http://hub.test',
            accessToken: 'x',
            sessionIds: ['11111111-2222-3333-4444-555555555555', '  '],
            http: http as never
        })).rejects.toMatchObject({ code: 'bad_args' })
    })

    it('rejects a query over the hub\'s 200-character cap instead of silently truncating it', async () => {
        const http = {
            post: vi.fn(async (url: string) => url.endsWith('/api/auth')
                ? { status: 200, data: { token: 'jwt-ok' } }
                : { status: 200, data: { results: [] } }),
            get: vi.fn()
        }
        await expect(searchSessionContent({
            query: 'x'.repeat(201),
            apiUrl: 'http://hub.test',
            accessToken: 'fake-token',
            http: http as never
        })).rejects.toMatchObject({ code: 'bad_args' })
        // Query length is validated before any request, including the JWT exchange.
        expect(http.post).not.toHaveBeenCalled()
    })
})

describe('exit codes', () => {
    it('maps auth_failed → 3 and unavailable → 4', () => {
        expect(exitCodeForSearchContentError(new SearchContentError('auth_failed', 'x'))).toBe(3)
        expect(exitCodeForSearchContentError(new SearchContentError('unavailable', 'x'))).toBe(4)
        expect(exitCodeForSearchContentError(new SearchContentError('bad_args', 'x'))).toBe(2)
        expect(exitCodeForSearchContentError(new SearchContentError('disabled', 'x'))).toBe(2)
        expect(exitCodeForSearchContentError(new SearchContentError('backend_failed', 'x'))).toBe(5)
    })

    it('duck-types SearchContentError across module copies', () => {
        const impostor = Object.assign(new Error('auth boom'), {
            name: 'SearchContentError',
            code: 'auth_failed'
        })
        expect(_test.isSearchContentError(impostor)).toBe(true)
        expect(_test.isSearchContentError(new Error('nope'))).toBe(false)
    })
})
