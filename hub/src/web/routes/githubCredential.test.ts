import { describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import type { WebAppEnv } from '../middleware/auth'
import { GithubCredentialConflictError, type GithubCredentialStatus } from '../../config/githubCredential'
import { createGithubCredentialRoutes, type GithubCredentialRouteDeps } from './githubCredential'

const NOT_CONFIGURED: GithubCredentialStatus = {
    configured: false,
    hint: null,
    broadScopeWarning: false,
    check: null,
    confirmedExpiresAt: null,
    revision: 0,
}

function createApp(deps: Partial<GithubCredentialRouteDeps>, namespace = 'default') {
    const app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => {
        c.set('namespace', namespace)
        await next()
    })
    const fullDeps: GithubCredentialRouteDeps = {
        getStatus: async () => NOT_CONFIGURED,
        setToken: async () => {
            throw new Error('should not write')
        },
        clear: async () => NOT_CONFIGURED,
        recheck: async () => NOT_CONFIGURED,
        ...deps,
    }
    app.route('/api', createGithubCredentialRoutes({ deps: fullDeps }))
    return app
}

describe('github credential routes', () => {
    it('returns the current status on GET', async () => {
        const app = createApp({ getStatus: async () => NOT_CONFIGURED })
        const response = await app.request('/api/settings/github-credential')
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual(NOT_CONFIGURED)
    })

    it('marks every credential response no-store (GET/PUT/DELETE/recheck) — this reflects live, owner-specific credential state, same convention as the other settings/credential routes', async () => {
        const app = createApp({
            getStatus: async () => NOT_CONFIGURED,
            setToken: async () => NOT_CONFIGURED,
            clear: async () => NOT_CONFIGURED,
            recheck: async () => NOT_CONFIGURED,
        })

        const getResponse = await app.request('/api/settings/github-credential')
        expect(getResponse.headers.get('cache-control')).toBe('no-store')

        const putResponse = await app.request('/api/settings/github-credential', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ token: 'github_pat_abcdef', expectedRevision: 0 }),
        })
        expect(putResponse.headers.get('cache-control')).toBe('no-store')

        const deleteResponse = await app.request('/api/settings/github-credential?expectedRevision=0', { method: 'DELETE' })
        expect(deleteResponse.headers.get('cache-control')).toBe('no-store')

        const recheckResponse = await app.request('/api/settings/github-credential/recheck', { method: 'POST' })
        expect(recheckResponse.headers.get('cache-control')).toBe('no-store')
    })

    it('maps an unreadable settings.json on GET to 500, not a silent not-configured response', async () => {
        const app = createApp({
            getStatus: async () => {
                throw new Error('Cannot read /tmp/settings.json. Please fix or remove the file and restart.')
            },
        })
        const response = await app.request('/api/settings/github-credential')
        expect(response.status).toBe(500)
        const body = await response.json() as { error?: string }
        expect(body.error).toMatch(/cannot read/i)
    })

    it('validates and saves a token on PUT', async () => {
        const saved: GithubCredentialStatus = {
            configured: true,
            hint: '••••cdef',
            broadScopeWarning: false,
            check: {
                result: 'valid',
                login: 'octocat',
                expiresAt: null,
                expiredReason: null,
                visibleRepoCount: 1,
                visibleRepos: ['octocat/hello-world'],
                hasMoreRepos: false,
                visibleReposError: null,
                classicScopes: null,
                error: null,
                checkedAt: '2026-01-01T00:00:00.000Z',
            },
            confirmedExpiresAt: null,
            revision: 1,
        }
        let receivedToken: string | null = null
        let receivedExpectedRevision: number | null = null
        const app = createApp({
            setToken: async (token, expectedRevision) => {
                receivedToken = token
                receivedExpectedRevision = expectedRevision
                return saved
            },
        })

        const response = await app.request('/api/settings/github-credential', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ token: 'github_pat_abcdef', expectedRevision: 0 }),
        })

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual(saved)
        expect(receivedToken as string | null).toBe('github_pat_abcdef')
        expect(receivedExpectedRevision as number | null).toBe(0)
    })

    it('rejects an empty-body PUT', async () => {
        const app = createApp({})
        const response = await app.request('/api/settings/github-credential', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({}),
        })
        expect(response.status).toBe(400)
    })

    it('rejects a PUT missing expectedRevision — optional would make "forgot to send it" silently skip the conflict check', async () => {
        const app = createApp({})
        const response = await app.request('/api/settings/github-credential', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ token: 'github_pat_abcdef' }),
        })
        expect(response.status).toBe(400)
    })

    it('rejects a whitespace-only token at the schema level (400), not deeper as a 500', async () => {
        const app = createApp({})
        const response = await app.request('/api/settings/github-credential', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ token: '   \n\t  ', expectedRevision: 0 }),
        })
        expect(response.status).toBe(400)
    })

    it('surfaces setToken failures as 500 without leaking internals beyond the message', async () => {
        const app = createApp({
            setToken: async () => {
                throw new Error('Token is required')
            },
        })
        const response = await app.request('/api/settings/github-credential', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ token: 'x', expectedRevision: 0 }),
        })
        expect(response.status).toBe(500)
        expect(await response.json()).toEqual({ error: 'Token is required' })
    })

    it('maps a discarded save to 409, not 200 — a conflict must never read as success', async () => {
        const winningStatus: GithubCredentialStatus = {
            configured: true,
            hint: '••••aaaa',
            broadScopeWarning: false,
            check: null,
            confirmedExpiresAt: null,
            revision: 2,
        }
        const app = createApp({
            setToken: async () => {
                throw new GithubCredentialConflictError(winningStatus)
            },
        })
        const response = await app.request('/api/settings/github-credential', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ token: 'token-b', expectedRevision: 0 }),
        })
        expect(response.status).toBe(409)
        const body = await response.json() as { code?: string; status?: GithubCredentialStatus }
        expect(body.code).toBe('conflict')
        expect(body.status).toEqual(winningStatus)
    })

    it('clears the credential on DELETE, passing the expectedRevision query param through', async () => {
        let receivedExpectedRevision: number | null = null
        const app = createApp({
            clear: async (expectedRevision) => {
                receivedExpectedRevision = expectedRevision
                return NOT_CONFIGURED
            },
        })
        const response = await app.request('/api/settings/github-credential?expectedRevision=3', { method: 'DELETE' })
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual(NOT_CONFIGURED)
        expect(receivedExpectedRevision as number | null).toBe(3)
    })

    it('rejects a DELETE missing expectedRevision — a stale tab must not be able to clear a replacement credential it never saw', async () => {
        const app = createApp({
            clear: async () => {
                throw new Error('should not clear')
            },
        })
        const response = await app.request('/api/settings/github-credential', { method: 'DELETE' })
        expect(response.status).toBe(400)
    })

    it.each(['', '   ', '\t'])(
        'rejects a DELETE with an empty/whitespace expectedRevision (%j) instead of coercing it to 0 -- Number(%j) === 0 is a JS coercion quirk, not a real revision',
        async (value) => {
            const app = createApp({
                clear: async () => {
                    throw new Error('should not clear')
                },
            })
            const response = await app.request(`/api/settings/github-credential?expectedRevision=${encodeURIComponent(value)}`, { method: 'DELETE' })
            expect(response.status).toBe(400)
        }
    )

    it('rejects a DELETE with an expectedRevision beyond JS safe-integer range as 400, not as a 409 conflict -- Number() silently rounds it, and comparing a rounded value against the real stored revision is a malformed request, not evidence the credential changed', async () => {
        const app = createApp({
            clear: async () => {
                throw new Error('should not clear')
            },
        })
        const response = await app.request('/api/settings/github-credential?expectedRevision=99999999999999999999999999', { method: 'DELETE' })
        expect(response.status).toBe(400)
    })

    it('maps a discarded DELETE to 409, not 200 — same discard-must-not-read-as-success rule as a discarded save', async () => {
        const winningStatus: GithubCredentialStatus = {
            configured: true,
            hint: '••••bbbb',
            broadScopeWarning: false,
            check: null,
            confirmedExpiresAt: null,
            revision: 5,
        }
        const app = createApp({
            clear: async () => {
                throw new GithubCredentialConflictError(winningStatus)
            },
        })
        const response = await app.request('/api/settings/github-credential?expectedRevision=1', { method: 'DELETE' })
        expect(response.status).toBe(409)
        const body = await response.json() as { code?: string; status?: GithubCredentialStatus }
        expect(body.code).toBe('conflict')
        expect(body.status).toEqual(winningStatus)
    })

    it('triggers a recheck on POST .../recheck', async () => {
        let rechecked = false
        const app = createApp({
            recheck: async () => {
                rechecked = true
                return NOT_CONFIGURED
            },
        })
        const response = await app.request('/api/settings/github-credential/recheck', { method: 'POST' })
        expect(response.status).toBe(200)
        expect(rechecked).toBe(true)
    })

    it('maps a discarded manual recheck to 409 — the owner must not be shown a concurrent write\'s result as their own', async () => {
        const winningStatus: GithubCredentialStatus = {
            configured: true,
            hint: '••••cccc',
            broadScopeWarning: false,
            check: null,
            confirmedExpiresAt: null,
            revision: 3,
        }
        const app = createApp({
            recheck: async () => {
                throw new GithubCredentialConflictError(winningStatus)
            },
        })
        const response = await app.request('/api/settings/github-credential/recheck', { method: 'POST' })
        expect(response.status).toBe(409)
        const body = await response.json() as { code?: string; status?: GithubCredentialStatus }
        expect(body.code).toBe('conflict')
        expect(body.status).toEqual(winningStatus)
    })

    it('rejects every verb for non-default namespaces (hub-owner-only credential)', async () => {
        const app = createApp({}, 'tenant')

        const getResponse = await app.request('/api/settings/github-credential')
        expect(getResponse.status).toBe(403)

        const putResponse = await app.request('/api/settings/github-credential', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ token: 'x' }),
        })
        expect(putResponse.status).toBe(403)

        const deleteResponse = await app.request('/api/settings/github-credential', { method: 'DELETE' })
        expect(deleteResponse.status).toBe(403)

        const recheckResponse = await app.request('/api/settings/github-credential/recheck', { method: 'POST' })
        expect(recheckResponse.status).toBe(403)
    })
})
