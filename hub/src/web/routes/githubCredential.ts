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

export type GithubCredentialRouteDeps = {
    getStatus: () => Promise<GithubCredentialStatus>
    setToken: (token: string, expectedRevision: number) => Promise<GithubCredentialStatus>
    clear: () => Promise<GithubCredentialStatus>
    recheck: () => Promise<GithubCredentialStatus>
}

function defaultDeps(dataDir: () => string): GithubCredentialRouteDeps {
    return {
        getStatus: () => getGithubCredentialStatus(dataDir()),
        setToken: (token, expectedRevision) => setGithubCredential(dataDir(), token, expectedRevision),
        clear: () => clearGithubCredential(dataDir()),
        recheck: async () => (await recheckGithubCredential(dataDir())) ?? getGithubCredentialStatus(dataDir()),
    }
}

export function createGithubCredentialRoutes(
    options: { dataDir?: string; deps?: GithubCredentialRouteDeps } = {}
): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()
    const deps = options.deps ?? defaultDeps(() => options.dataDir ?? getConfiguration().dataDir)

    app.get('/settings/github-credential', async (c) => {
        if (c.get('namespace') !== 'default') {
            return c.json({ error: OWNER_ONLY_ERROR }, 403)
        }
        return c.json(await deps.getStatus())
    })

    app.put('/settings/github-credential', async (c) => {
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
        if (c.get('namespace') !== 'default') {
            return c.json({ error: OWNER_ONLY_ERROR }, 403)
        }
        return c.json(await deps.clear())
    })

    app.post('/settings/github-credential/recheck', async (c) => {
        if (c.get('namespace') !== 'default') {
            return c.json({ error: OWNER_ONLY_ERROR }, 403)
        }
        return c.json(await deps.recheck())
    })

    return app
}
