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

    // The hub never redirects, so the 3xx came from something in front of it. A bodyless
    // request (the GET calls below) is safe to retry with the caller's plain init regardless of
    // the real status: an ordinary gateway redirect (http -> https) is 301/302, which drops any
    // body anyway, so there's nothing a 307/308 could do here that a 301/302 couldn't.
    //
    // A request carrying a body is a different case. `redirect: 'manual'` reports this as
    // `type: 'opaqueredirect'` -- status 0, no headers -- so the real 3xx code is unreadable by
    // design; there's no way to confirm it was a body-dropping 301/302 rather than a
    // body-preserving 307/308. A 307/308 retry resent with `redirect: 'follow'` would forward
    // that body, secret-bearing or not, to whatever the redirect points at. Refuse the retry
    // outright instead of risking it -- a bodyless redirect never needed this path anyway, and a
    // body-bearing one failing loudly here is the safe direction to be wrong in.
    if (init?.body !== undefined) {
        throw new AuthProxyRedirectError(new URL(input, window.location.href).origin)
    }

    // Only a failing retry means the browser could not follow the redirect (e.g. cross-origin
    // without CORS).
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
