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

export async function fetchThroughAuthProxy(input: string, init?: RequestInit): Promise<Response> {
    const first = await fetch(input, { ...init, redirect: 'manual' })
    if (first.type !== 'opaqueredirect') {
        return first
    }

    // The hub never redirects, so the 3xx came from something in front of it. `redirect:
    // 'manual'` reports every intercepted redirect as `type: 'opaqueredirect'` -- status 0, no
    // headers -- so the real 3xx code is unreadable by design; there's no safe way to tell a
    // body-dropping redirect apart from a body-preserving one here. And "body-dropping" isn't
    // even a property of the status code alone: the Fetch spec's redirect algorithm only drops
    // the body on 301/302/303 when the ORIGINAL METHOD was POST -- for PUT/PATCH/DELETE (what
    // this credential endpoint uses), 301/302 preserve method and body exactly like 307/308 do.
    // Body presence is the only signal available and the only one that's actually sufficient: a
    // body-bearing retry resent with `redirect: 'follow'` can forward that body, secret-bearing
    // or not, to whatever the redirect points at, regardless of which 3xx code caused it.
    const redirectOrigin = new URL(input, window.location.href).origin
    if (init?.body !== undefined) {
        throw new AuthProxyRedirectError(redirectOrigin)
    }

    // A bodyless request (e.g. the GET calls in client.ts) has nothing a redirect could leak, so
    // it retries with the caller's plain init as before -- this is the ordinary gateway redirect
    // (http -> https) case this retry exists for. Only a failing retry here means the browser
    // could not follow the redirect (e.g. cross-origin without CORS).
    try {
        return await fetch(input, init)
    } catch (e) {
        if (e instanceof TypeError) {
            throw new AuthProxyRedirectError(redirectOrigin)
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
