import { Hono } from 'hono'
import { z } from 'zod'
import { getConfiguration } from '../../configuration'
import {
    clearGithubCredential,
    getGithubCredentialStatus,
    GithubCredentialConflictError,
    recheckGithubCredential,
    setGithubCredential,
    type GithubCredentialStatus,
} from '../../config/githubCredential'
import type { WebAppEnv } from '../middleware/auth'

const OWNER_ONLY_ERROR = 'GitHub credential settings are only available to the hub owner'

// expectedRevision is required, not optional: an owner tab must always
// declare the revision its UI last rendered, so a stale tab replacing a
// credential it never saw is caught the same way an in-flight validation
// race is (see setGithubCredential's doc comment). Optional would make
// "the client forgot to send it" silently equivalent to "skip the check".
const setGithubCredentialSchema = z.object({
    token: z.string().trim().min(1),
    expectedRevision: z.number().int().min(0),
}).strict()

// Same requirement, carried as a query param since DELETE has no body
// convention elsewhere in this API. Not z.coerce.number() -- Number('')
// and Number('   ') both evaluate to 0, a JS coercion quirk that would
// silently treat an empty/blank value as "revision 0" instead of failing
// the same way a missing value already does. Requiring the literal shape
// (a non-empty run of decimal digits) closes that gap at the LOWER end,
// but says nothing about the upper one: a 26-digit numeral still matches
// `/^\d+$/` and still converts, just imprecisely -- Number() silently
// rounds anything past Number.MAX_SAFE_INTEGER, and `.int()` would not
// have caught it either, since Number.isInteger(1.111e25) is true despite
// the value having lost precision. Comparing that rounded value against
// the real stored revision would read as a 409 conflict (the credential
// changed) for what's actually a malformed request that never specified a
// real revision at all. The shape check validates the STRING; only
// Number.isSafeInteger validates the resulting NUMBER, which is why both
// are needed and neither is redundant with the other.
const expectedRevisionQuerySchema = z
    .string()
    .regex(/^\d+$/, 'expectedRevision must be a non-negative integer')
    .transform(Number)
    .refine(Number.isSafeInteger, 'expectedRevision is out of range')

export type GithubCredentialRouteDeps = {
    getStatus: () => Promise<GithubCredentialStatus>
    setToken: (token: string, expectedRevision: number) => Promise<GithubCredentialStatus>
    clear: (expectedRevision: number) => Promise<GithubCredentialStatus>
    recheck: () => Promise<GithubCredentialStatus>
}

function defaultDeps(dataDir: () => string): GithubCredentialRouteDeps {
    return {
        getStatus: () => getGithubCredentialStatus(dataDir()),
        setToken: (token, expectedRevision) => setGithubCredential(dataDir(), token, expectedRevision),
        clear: (expectedRevision) => clearGithubCredential(dataDir(), expectedRevision),
        // 'throw': this is the manual "Check now" caller, who's waiting on
        // THIS check's own answer, not whichever write happened to win a
        // race against it. See recheckGithubCredential's doc comment.
        recheck: async () => (await recheckGithubCredential(dataDir(), fetch, 'throw')) ?? getGithubCredentialStatus(dataDir()),
    }
}

export function createGithubCredentialRoutes(
    options: { dataDir?: string; deps?: GithubCredentialRouteDeps } = {}
): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()
    const deps = options.deps ?? defaultDeps(() => options.dataDir ?? getConfiguration().dataDir)

    app.get('/settings/github-credential', async (c) => {
        c.header('Cache-Control', 'no-store')
        if (c.get('namespace') !== 'default') {
            return c.json({ error: OWNER_ONLY_ERROR }, 403)
        }
        try {
            return c.json(await deps.getStatus())
        } catch (error) {
            // getStatus() now throws on an unreadable settings.json rather
            // than reporting configured: false -- the page's existing
            // load-error + Retry state (statusQuery.isError) is exactly
            // the right response to this, not the setup form.
            const message = error instanceof Error ? error.message : 'Failed to read credential status'
            return c.json({ error: message }, 500)
        }
    })

    app.put('/settings/github-credential', async (c) => {
        c.header('Cache-Control', 'no-store')
        if (c.get('namespace') !== 'default') {
            return c.json({ error: OWNER_ONLY_ERROR }, 403)
        }
        const json = await c.req.json().catch(() => null)
        const parsed = setGithubCredentialSchema.safeParse(json)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body — token is required' }, 400)
        }
        try {
            const status = await deps.setToken(parsed.data.token, parsed.data.expectedRevision)
            return c.json(status)
        } catch (error) {
            if (error instanceof GithubCredentialConflictError) {
                return c.json({ error: error.message, code: 'conflict', status: error.status }, 409)
            }
            const message = error instanceof Error ? error.message : 'Failed to save token'
            return c.json({ error: message }, 500)
        }
    })

    app.delete('/settings/github-credential', async (c) => {
        c.header('Cache-Control', 'no-store')
        if (c.get('namespace') !== 'default') {
            return c.json({ error: OWNER_ONLY_ERROR }, 403)
        }
        const parsed = expectedRevisionQuerySchema.safeParse(c.req.query('expectedRevision'))
        if (!parsed.success) {
            return c.json({ error: 'Invalid query — expectedRevision is required' }, 400)
        }
        try {
            return c.json(await deps.clear(parsed.data))
        } catch (error) {
            if (error instanceof GithubCredentialConflictError) {
                return c.json({ error: error.message, code: 'conflict', status: error.status }, 409)
            }
            const message = error instanceof Error ? error.message : 'Failed to remove credential'
            return c.json({ error: message }, 500)
        }
    })

    app.post('/settings/github-credential/recheck', async (c) => {
        c.header('Cache-Control', 'no-store')
        if (c.get('namespace') !== 'default') {
            return c.json({ error: OWNER_ONLY_ERROR }, 403)
        }
        try {
            return c.json(await deps.recheck())
        } catch (error) {
            if (error instanceof GithubCredentialConflictError) {
                return c.json({ error: error.message, code: 'conflict', status: error.status }, 409)
            }
            const message = error instanceof Error ? error.message : 'Failed to recheck credential'
            return c.json({ error: message }, 500)
        }
    })

    return app
}
