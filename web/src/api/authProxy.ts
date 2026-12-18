/** Message of AuthProxyRedirectError; the login screen keys its redirect notice on it. */
export const AUTH_PROXY_REDIRECT_MESSAGE = 'Request was redirected'

export class AuthProxyRedirectError extends Error {
    readonly hubOrigin: string

    constructor(hubOrigin: string) {
        super(AUTH_PROXY_REDIRECT_MESSAGE)
        this.name = 'AuthProxyRedirectError'
        this.hubOrigin = hubOrigin
    }
}

export async function fetchThroughAuthProxy(
    input: string,
    init?: RequestInit,
    options?: {
        /**
         * Opt-OUT of the default refusal below, not opt-in to safety: a
         * body-bearing retry is refused unless a call site explicitly says
         * it accepts the risk. A future caller that adds a new body-bearing
         * request and does nothing inherits the safe behavior automatically
         * -- the unsafe path requires a deliberate, reviewable statement at
         * the call site, not the other way around.
         */
        allowBodyRedirectRetry?: boolean
    }
): Promise<Response> {
    const first = await fetch(input, { ...init, redirect: 'manual' })
    if (first.type !== 'opaqueredirect') {
        return first
    }

    // The hub never redirects, so the 3xx came from something in front of it. `redirect:
    // 'manual'` reports every intercepted redirect as `type: 'opaqueredirect'` -- status 0, no
    // headers -- so the real 3xx code is unreadable by design; there's no safe way to tell a
    // body-dropping redirect apart from a body-preserving one here. And "body-dropping" isn't
    // even a property of the status code alone: the Fetch spec's redirect algorithm only drops
    // the body on 301/302/303 when the ORIGINAL METHOD was POST -- for PUT/PATCH/DELETE, 301/302
    // preserve method and body exactly like 307/308 do. Body presence is the only signal
    // available, and refusing by default is the only safe response to it: a body-bearing retry
    // resent with `redirect: 'follow'` can forward that body to whatever the redirect points at,
    // regardless of which 3xx code caused it.
    if (init?.body !== undefined && !options?.allowBodyRedirectRetry) {
        throw new AuthProxyRedirectError(new URL(input, window.location.href).origin)
    }

    // A bodyless request (e.g. the GET calls in client.ts) has nothing a redirect could leak, so
    // it retries with the caller's plain init as before -- this is the ordinary gateway redirect
    // (http -> https) case this retry exists for. The same is true for a body-bearing request
    // whose call site passed `allowBodyRedirectRetry: true` -- see that flag's own call sites for
    // why each one accepts the risk; none of them are claiming the body is harmless, only that
    // the flow cannot function behind a proxy without this retry. Only a failing retry here means
    // the browser could not follow the redirect (e.g. cross-origin without CORS).
    try {
        return await fetch(input, init)
    } catch (e) {
        if (e instanceof TypeError) {
            throw new AuthProxyRedirectError(new URL(input, window.location.href).origin)
        }
        throw e
    }
}

export function buildAuthProxyReauthUrl(hubOrigin: string, now?: number): string {
    return `${hubOrigin}/?hapi_reauth=${now ?? Date.now()}`
}

export function openAuthProxySignIn(hubOrigin: string, win: Window = window): void {
    const url = buildAuthProxyReauthUrl(hubOrigin)
    if (hubOrigin === win.location.origin) {
        win.location.assign(url)
        return
    }
    win.open(url, '_blank', 'noopener,noreferrer')
}
