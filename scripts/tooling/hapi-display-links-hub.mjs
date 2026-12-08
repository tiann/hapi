/**
 * Match CLI `configuration.apiUrl`: HAPI_API_URL or implicit localhost.
 * Do not honor HAPI_HOST — a stale helper env must not send the current CLI
 * access token to another hub when the wrapper left HAPI_API_URL unset.
 */
export function resolveDisplayLinksHubBase(env = process.env) {
    const fromApi = env.HAPI_API_URL?.trim()
    if (fromApi) return fromApi
    return 'http://localhost:3006'
}
