import { describe, it, expect } from 'vitest'
import { ApiClient } from './client'

function accessToken(sub: string, email: string): string {
    const encode = (value: unknown) => btoa(JSON.stringify(value))
        .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({
        uid: 7, ns: 'default', authMethod: 'cloudflareAccess',
        cfAccessSub: sub, cfAccessEmail: email,
        exp: Math.floor(Date.now() / 1000) + 3600
    })}.signature`
}

describe('ApiClient read-state scope', () => {
    it('separates two Access accounts in the same namespace', () => {
        const alice = new ApiClient(accessToken('alice-sub', 'alice@example.com'), { baseUrl: 'https://hub.test' })
        const bob = new ApiClient(accessToken('bob-sub', 'bob@example.com'), { baseUrl: 'https://hub.test' })

        expect(alice.getReadStateScope()).not.toBe(bob.getReadStateScope())
    })

    it('keeps the same scope across a token refresh for one account', () => {
        const before = new ApiClient(accessToken('alice-sub', 'alice@example.com'), { baseUrl: 'https://hub.test' })
        const after = new ApiClient(accessToken('alice-sub', 'ALICE@EXAMPLE.COM'), { baseUrl: 'https://hub.test' })

        expect(after.getReadStateScope()).toBe(before.getReadStateScope())
    })
})
