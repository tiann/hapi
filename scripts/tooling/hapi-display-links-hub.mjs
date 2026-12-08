/** Prefer wrapper HAPI_API_URL; HAPI_HOST is only a legacy fallback. */
export function resolveDisplayLinksHubBase(env = process.env) {
    const fromApi = env.HAPI_API_URL?.trim()
    if (fromApi) return fromApi
    const fromHost = env.HAPI_HOST?.trim()
    if (fromHost) return fromHost
    return 'http://localhost:3006'
}
