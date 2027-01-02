import type { MiddlewareHandler } from 'hono'
import { z } from 'zod'
import { jwtVerify } from 'jose'

export type WebAppEnv = {
    Bindings: {
        disableRequestIdleTimeout?: (request: Request) => void
    }
    Variables: {
        userId: number
        namespace: string
    }
}

const jwtPayloadSchema = z.object({
    uid: z.number(),
    ns: z.string()
})

/**
 * Claims of a web access token, or null when the token is valid but is something else, such as
 * a passkey refresh credential signed with the same secret. Throws when it does not verify.
 */
export async function verifyWebAccessToken(token: string, jwtSecret: Uint8Array) {
    const verified = await jwtVerify(token, jwtSecret, { algorithms: ['HS256'] })
    return jwtPayloadSchema.safeParse(verified.payload).data ?? null
}

export function createAuthMiddleware(jwtSecret: Uint8Array): MiddlewareHandler<WebAppEnv> {
    return async (c, next) => {
        const path = c.req.path
        if (
            path === '/api/auth'
            || path === '/api/bind'
            || path === '/api/passkey/login/verify'
        ) {
            await next()
            return
        }

        const authorization = c.req.header('authorization')
        const tokenFromHeader = authorization?.startsWith('Bearer ') ? authorization.slice('Bearer '.length) : undefined
        const tokenFromQuery = path === '/api/events' ? c.req.query().token : undefined
        const token = tokenFromHeader ?? tokenFromQuery

        if (!token) {
            return c.json({ error: 'Missing authorization token' }, 401)
        }

        try {
            const claims = await verifyWebAccessToken(token, jwtSecret)
            if (!claims) {
                return c.json({ error: 'Invalid token payload' }, 401)
            }

            c.set('userId', claims.uid)
            c.set('namespace', claims.ns)
            await next()
            return
        } catch {
            return c.json({ error: 'Invalid token' }, 401)
        }
    }
}
