import { randomId } from '@/lib/randomId'

/**
 * True when `url` is neither HTTPS nor loopback -- the one shape of origin that's too exposed
 * for a long-lived, hub-unrevocable third-party credential (the GitHub PAT) to touch, per the
 * asymmetry documented on {@link fetchCredentialThroughAuthProxy}. Loopback is exempt because
 * that traffic never leaves the machine, so there's no network (or, for a page served from
 * loopback, no untrusted origin) to observe it from. Shared by every guard derived from that
 * asymmetry: `ApiClient.requestCredential`'s submit-time destination check (client.ts), and the
 * Settings -> GitHub page's own serving-context check (github.tsx) -- the former asks the
 * question of the request's destination, the latter of the page's own origin; each passes a
 * different `URL` in, but the predicate is the one fact, stated once.
 */
export function isCleartextOrigin(url: URL): boolean {
    // URL.hostname returns IPv6 addresses bracketed ('[::1]', not '::1') -- checking both forms
    // matches the convention already used for this exact pitfall elsewhere in this codebase
    // (cli/src/usageQuery/execute.ts's isLoopbackHostname).
    const isLoopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '::1' || url.hostname === '[::1]'
    return url.protocol !== 'https:' && !isLoopback
}

const TIMEOUT_MS = 15_000
const probeInit = (): RequestInit => ({ cache: 'no-store', signal: AbortSignal.timeout(TIMEOUT_MS) })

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
    if (init?.cache === 'no-store' && (init.method ?? 'GET').toUpperCase() === 'GET' && globalThis.navigator?.serviceWorker?.controller) {
        const url = new URL(input, window.location.href)
        url.searchParams.append('hapi_request', randomId())
        input = url.href
    }

    const first = await fetch(input, { ...init, redirect: 'manual' })
    if (first.type !== 'opaqueredirect') {
        return first
    }

    // The hub never redirects, so the 3xx came from something in front of it. A gateway that
    // redirects before forwarding has not passed the request on, so one retry with the caller's
    // init is safe and lets ordinary redirects (http -> https) succeed. Only a failing retry
    // means the browser could not follow the redirect (e.g. cross-origin without CORS).
    // The page behind the redirect may also just not answer, hence the limit until the headers arrive.
    const controller = new AbortController()
    const cancel = () => controller.abort(init?.signal?.reason)
    if (init?.signal?.aborted) cancel()
    init?.signal?.addEventListener('abort', cancel, { once: true })
    const deadline = setTimeout(() => controller.abort(new DOMException('Redirect timed out', 'TimeoutError')), TIMEOUT_MS)
    try {
        const response = await fetch(input, { ...init, signal: controller.signal })
        // It could follow one to a sign-in page. The API itself never answers with HTML.
        if (response.redirected && /html/i.test(response.headers.get('content-type') ?? '')) {
            throw new AuthProxyRedirectError(new URL(input, window.location.href).origin)
        }
        return response
    } catch (e) {
        if (e instanceof TypeError || (e instanceof DOMException && e.name === 'TimeoutError')) {
            throw new AuthProxyRedirectError(new URL(input, window.location.href).origin)
        }
        throw e
    } finally {
        clearTimeout(deadline)
    }
}

/**
 * Stops a signed-in client from repeating requests that get redirected. A sign-in gateway starts a
 * login for every one of them. The cookies it sets for those logins pile up until the gateway
 * refuses the user's own login for having too many headers.
 */
export class AuthProxyGate {
    private held: AuthProxyRedirectError | null = null
    private resumes = 0
    private checking: Promise<void> | null = null
    private probing: Promise<void> | null = null
    private readonly listeners = new Set<() => void>()

    constructor(readonly options: {
        /** Must not be a URL that the service worker answers from its cache. */
        probeUrl: string
        /** Runs after a successful probe. Requests stay held back unless it returns true. */
        beforeResume?: () => Promise<boolean>
    }) {}

    readonly isRedirected = (): boolean => this.held !== null

    readonly subscribe = (listener: () => void): (() => void) => {
        this.listeners.add(listener)
        return () => { this.listeners.delete(listener) }
    }

    throwIfRedirected(): void {
        if (this.held) throw this.held
    }

    readonly fetch: typeof fetchThroughAuthProxy = async (input, init) => {
        this.throwIfRedirected()
        const resumes = this.resumes
        try {
            return await fetchThroughAuthProxy(input, init)
        } catch (error) {
            // A request from before the last sign-in says nothing about the time after it.
            if (error instanceof AuthProxyRedirectError && !this.held && resumes === this.resumes) {
                this.setHeld(error)
            }
            throw error
        }
    }

    /** For a connection that failed without saying why: holds requests back if it was redirected. */
    check(): Promise<void> {
        this.checking ??= this.fetch(this.options.probeUrl, probeInit())
            .then(() => {}, () => {})
            .finally(() => { this.checking = null })
        return this.checking
    }

    /** Checks whether requests still are redirected, and resumes them if not. `onForwarded` runs before the work that precedes resuming. */
    probe(onForwarded?: () => void): Promise<void> {
        this.probing ??= this.runProbe(onForwarded).finally(() => { this.probing = null })
        return this.probing
    }

    private async runProbe(onForwarded?: () => void): Promise<void> {
        if (!this.held) return
        try {
            // Not through fetchThroughAuthProxy: its retry would start a second login.
            const response = await fetch(this.options.probeUrl, probeInit())
            // The hub refuses the probe for its missing token. Anything else, also another 401, comes from
            // the gateway or from a sign-in page that the browser was allowed to read.
            if (response.status !== 401 || (await response.json()).error !== 'Missing authorization token') return
        } catch {
            return
        }
        onForwarded?.()
        if (this.options.beforeResume && !await this.options.beforeResume()) return
        this.resumes += 1
        this.setHeld(null)
    }

    private setHeld(held: AuthProxyRedirectError | null): void {
        this.held = held
        for (const listener of [...this.listeners]) listener()
    }
}

/**
 * Like {@link fetchThroughAuthProxy}, but for requests carrying a long-lived
 * third-party credential (the GitHub PAT) -- refuses outright on any
 * intercepted redirect, never retries. A leaked PAT works against GitHub
 * indefinitely and HAPI cannot revoke it; that's a materially different
 * risk than a hub session token or an ordinary request body, both scoped
 * to the hub, already behind its own auth, and revocable by the hub
 * itself. **This is the asymmetry behind every GitHub-credential-specific
 * guard in this feature** -- the same reasoning also gates
 * `ApiClient.requestCredential`'s transport check (client.ts), which
 * refuses to send the PAT over the documented cleartext-LAN path at all.
 * It's why the refusal lives in a separate, narrowly named function
 * rather than a flag on the shared helper: routing a call through THIS
 * function is the declaration that it carries that kind of credential,
 * not an optional parameter a future caller could forget to set. Only
 * `setGithubCredential`'s PUT -- the one request that actually carries
 * the raw PAT -- routes through it; clearing or rechecking the
 * credential sends no body at all, so they stay on the ordinary path.
 *
 * This protects the PAT specifically. The general problem -- a
 * body-bearing retry can forward its body across origins for ANY caller,
 * not just this one -- remains open for this client's other ~88 write
 * call sites. Exploiting it needs more than a remote attacker alone: a
 * JSON body isn't a CORS-simple request, so a cross-origin retry-with-follow
 * triggers a preflight first, and the redirect target also has to answer
 * that preflight permissively. In practice this needs a misconfigured or
 * hostile gateway in front of the hub. This function does not claim to
 * close that broader case -- only the one credential this feature adds.
 */
export async function fetchCredentialThroughAuthProxy(input: string, init?: RequestInit): Promise<Response> {
    const first = await fetch(input, { ...init, redirect: 'manual' })
    if (first.type !== 'opaqueredirect') {
        return first
    }
    throw new AuthProxyRedirectError(new URL(input, window.location.href).origin)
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
