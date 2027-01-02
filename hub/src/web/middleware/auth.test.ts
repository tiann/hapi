import { expect, test } from 'bun:test'
import { signPasskeySession, signWebJwt } from '../authTokens'
import { verifyWebAccessToken } from './auth'

test('accepts a web access token and refuses a passkey refresh credential', async () => {
    const secret = new TextEncoder().encode('test-secret')
    expect(await verifyWebAccessToken(await signWebJwt(secret, 1, 'default'), secret)).toEqual({ uid: 1, ns: 'default' })
    expect(await verifyWebAccessToken(await signPasskeySession(secret, 'credential', 'default'), secret)).toBeNull()
})
