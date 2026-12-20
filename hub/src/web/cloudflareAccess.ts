import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from 'jose'

export type CloudflareAccessConfig = {
    teamDomain: string
    audience: string
    allowedEmails: string[]
    keys?: JWTVerifyGetKey
}

const warnedTeamDomains = new Set<string>()

export function cloudflareAccessConfigFromEnv(env: NodeJS.ProcessEnv = process.env): CloudflareAccessConfig | null {
    const teamDomain = env.CF_ACCESS_TEAM_DOMAIN?.trim().replace(/^https?:\/\//, '').replace(/\/+$/, '')
    const audience = env.CF_ACCESS_AUD?.trim()
    const allowedEmails = (env.CF_ACCESS_ALLOWED_EMAILS ?? '')
        .split(',')
        .map((email) => email.trim().toLowerCase())
        .filter(Boolean)
    if (teamDomain && !/^[a-z0-9.-]+$/i.test(teamDomain)) {
        if (!warnedTeamDomains.has(teamDomain)) {
            warnedTeamDomains.add(teamDomain)
            console.warn('[Hub] Ignoring CF_ACCESS_TEAM_DOMAIN: expected a bare hostname like myteam.cloudflareaccess.com')
        }
        return null
    }
    if (!teamDomain || !audience || allowedEmails.length === 0) {
        return null
    }
    return { teamDomain, audience, allowedEmails }
}

const remoteKeys = new Map<string, JWTVerifyGetKey>()

function getKeys(config: CloudflareAccessConfig): JWTVerifyGetKey {
    if (config.keys) {
        return config.keys
    }
    let keys = remoteKeys.get(config.teamDomain)
    if (!keys) {
        keys = createRemoteJWKSet(new URL(`https://${config.teamDomain}/cdn-cgi/access/certs`))
        remoteKeys.set(config.teamDomain, keys)
    }
    return keys
}

export type CloudflareAccessResult = 'ok' | 'invalid' | 'forbidden' | 'unavailable'

export async function verifyCloudflareAccess(
    config: CloudflareAccessConfig,
    assertion: string | undefined
): Promise<CloudflareAccessResult> {
    if (!assertion) {
        return 'invalid'
    }
    try {
        const { payload } = await jwtVerify(assertion, getKeys(config), {
            issuer: `https://${config.teamDomain}`,
            audience: config.audience,
            requiredClaims: ['exp']
        })
        const email = typeof payload.email === 'string' ? payload.email.toLowerCase() : null
        return email && config.allowedEmails.includes(email) ? 'ok' : 'forbidden'
    } catch (error) {
        const reason = error instanceof Error ? (error as { code?: string }).code ?? error.name : 'unknown'
        console.debug('[Hub] Cloudflare Access verification failed:', reason)
        // Failing to fetch the signing keys says nothing about the assertion, so let clients retry.
        const keyFetchFailed = !(error instanceof errors.JOSEError)
            || error.code === 'ERR_JWKS_TIMEOUT'
            || error.code === 'ERR_JOSE_GENERIC'
        return keyFetchFailed ? 'unavailable' : 'invalid'
    }
}
