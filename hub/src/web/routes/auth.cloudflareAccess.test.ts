import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { createLocalJWKSet, decodeJwt, errors, exportJWK, generateKeyPair, SignJWT } from 'jose'
import { createConfiguration, resetConfigurationForTests } from '../../configuration'
import { Store } from '../../store'
import type { WebAppEnv } from '../middleware/auth'
import { cloudflareAccessConfigFromEnv, type CloudflareAccessConfig } from '../cloudflareAccess'
import { createAuthRoutes } from './auth'

const TEAM = 'team.cloudflareaccess.com'
const AUD = 'aud-tag'
const JWT_SECRET = new Uint8Array(randomBytes(32))

let homeDir = ''
let previousHapiHome: string | undefined
let config: CloudflareAccessConfig
let privateKey: CryptoKey
let otherKey: CryptoKey

async function sign(options: { email?: string; aud?: string; iss?: string; exp?: string | null; key?: CryptoKey } = {}) {
    const jwt = new SignJWT({ email: options.email ?? 'me@example.com' })
        .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
        .setIssuer(options.iss ?? `https://${TEAM}`)
        .setAudience(options.aud ?? AUD)
    if (options.exp !== null) jwt.setExpirationTime(options.exp ?? '5m')
    return await jwt.sign(options.key ?? privateKey)
}

function auth(assertion?: string, enabled = true, accessConfig: CloudflareAccessConfig = config) {
    const app = new Hono<WebAppEnv>()
    app.route('/api', createAuthRoutes(JWT_SECRET, new Store(':memory:'), () => (enabled ? accessConfig : null)))
    return app.request('/api/auth', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(assertion ? { 'Cf-Access-Jwt-Assertion': assertion } : {}) },
        body: JSON.stringify({ cloudflareAccess: true })
    })
}

beforeAll(async () => {
    previousHapiHome = process.env.HAPI_HOME
    homeDir = mkdtempSync(join(tmpdir(), 'hapi-cfaccess-test-'))
    process.env.HAPI_HOME = homeDir
    resetConfigurationForTests()
    await createConfiguration()
    const pair = await generateKeyPair('RS256')
    privateKey = pair.privateKey
    otherKey = (await generateKeyPair('RS256')).privateKey
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256' }
    config = { teamDomain: TEAM, audience: AUD, allowedEmails: ['me@example.com'], keys: createLocalJWKSet({ keys: [jwk] }) }
})
afterAll(() => {
    if (previousHapiHome === undefined) delete process.env.HAPI_HOME
    else process.env.HAPI_HOME = previousHapiHome
    resetConfigurationForTests(homeDir)
    rmSync(homeDir, { recursive: true, force: true })
})

describe('POST /api/auth with Cloudflare Access', () => {
    it('issues a default-namespace session for an allowed email (case-insensitive)', async () => {
        const res = await auth(await sign({ email: 'Me@Example.com' }))
        expect(res.status).toBe(200)
        const body = await res.json() as { token: string }
        expect(decodeJwt(body.token).ns).toBe('default')
    })

    it('rejects wrong audience, issuer, expired and badly signed assertions', async () => {
        for (const assertion of [
            await sign({ aud: 'other' }),
            await sign({ iss: 'https://evil.cloudflareaccess.com' }),
            await sign({ exp: '-1m' }),
            await sign({ exp: null }),
            await sign({ key: otherKey })
        ]) {
            expect((await auth(assertion)).status).toBe(401)
        }
    })

    it('answers 503, not 401, when the signing keys cannot be fetched', async () => {
        const assertion = await sign()
        for (const failure of [new errors.JWKSTimeout(), new TypeError('fetch failed')]) {
            const keys = (async () => { throw failure }) as unknown as CloudflareAccessConfig['keys']
            expect((await auth(assertion, true, { ...config, keys })).status).toBe(503)
        }
    })

    it('rejects a verified email that is not allowed', async () => {
        expect((await auth(await sign({ email: 'other@example.com' }))).status).toBe(403)
    })

    it('refuses a missing header and a disabled feature', async () => {
        expect((await auth()).status).toBe(401)
        expect((await auth(await sign(), false)).status).toBe(401)
    })

    it('is enabled only when team domain, audience and emails are all set', () => {
        const env = { CF_ACCESS_TEAM_DOMAIN: `https://${TEAM}/`, CF_ACCESS_AUD: AUD, CF_ACCESS_ALLOWED_EMAILS: ' A@x.com, ,b@x.com' }
        expect(cloudflareAccessConfigFromEnv(env)).toEqual({ teamDomain: TEAM, audience: AUD, allowedEmails: ['a@x.com', 'b@x.com'] })
        expect(cloudflareAccessConfigFromEnv({ ...env, CF_ACCESS_AUD: '' })).toBeNull()
    })

    it('rejects a team domain that is not a bare hostname', () => {
        const env = { CF_ACCESS_AUD: AUD, CF_ACCESS_ALLOWED_EMAILS: 'a@x.com' }
        for (const domain of [`${TEAM}/cdn-cgi`, `${TEAM}:8443`, 'my team']) {
            expect(cloudflareAccessConfigFromEnv({ ...env, CF_ACCESS_TEAM_DOMAIN: domain })).toBeNull()
        }
    })

    it('warns once per distinct bad team domain', () => {
        const warn = spyOn(console, 'warn').mockImplementation(() => {})
        try {
            const env = { CF_ACCESS_AUD: AUD, CF_ACCESS_ALLOWED_EMAILS: 'a@x.com', CF_ACCESS_TEAM_DOMAIN: 'warn once.example' }
            expect(cloudflareAccessConfigFromEnv(env)).toBeNull()
            expect(cloudflareAccessConfigFromEnv(env)).toBeNull()
            expect(warn).toHaveBeenCalledTimes(1)
            expect(cloudflareAccessConfigFromEnv({ ...env, CF_ACCESS_TEAM_DOMAIN: 'another bad.example' })).toBeNull()
            expect(warn).toHaveBeenCalledTimes(2)
        } finally {
            warn.mockRestore()
        }
    })
})
