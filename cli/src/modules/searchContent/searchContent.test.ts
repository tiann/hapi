import { describe, expect, it, vi } from 'vitest'
import {
    SearchContentError,
    exitCodeForSearchContentError,
    searchSessionContent,
    formatSearchContentMatches,
    _test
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
    it('labels real empty differently from failure copy', () => {
        const text = formatSearchContentMatches(
            { matches: [], total: 0, hasPotentiallyIncompleteResults: false },
            { query: 'xyzzy' }
        )
        expect(text).toContain('real empty result')
        expect(text).toContain(_test.TRIGRAM_HINT)
    })

    it('flags a hub-side search cap distinctly from local row truncation', () => {
        const text = formatSearchContentMatches(
            { matches: [], total: 0, hasPotentiallyIncompleteResults: true },
            { query: 'xyzzy' }
        )
        expect(text).toContain('hub search hit its internal cap')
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
            post: vi.fn(async () => ({ status: 200, data: { token: 'jwt-ok' } })),
            get: vi.fn(async () => ({ status: 401, data: { error: 'token expired' } }))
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
            post: vi.fn(async () => ({ status: 200, data: { token: 'jwt-ok' } })),
            get: vi.fn(async () => ({ status: 404, data: { error: 'Not Found' } }))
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
            post: vi.fn(async () => ({ status: 200, data: { token: 'jwt-ok' } })),
            get: vi.fn(async () => ({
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
            }))
        }

        const result = await searchSessionContent({
            query: 'distinctiveterm',
            apiUrl: 'http://hub.test',
            accessToken: 'fake-token',
            http: http as never
        })
        expect(result.matches).toHaveLength(1)
        expect(result.matches[0]?.snippet).toContain('distinctiveterm')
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

    it('prefers POST when scoping more than one sessionId', async () => {
        const http = {
            post: vi.fn(async (url: string) => {
                if (url.endsWith('/api/auth')) return { status: 200, data: { token: 'jwt-ok' } }
                return { status: 200, data: { results: [] } }
            }),
            get: vi.fn(async () => ({ status: 200, data: { results: [] } }))
        }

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
