import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PUSH_AUDIENCE_MESSAGE_TYPE, postPushAudience, pushAudienceFromToken } from './pushAudience'

describe('postPushAudience', () => {
    let originalServiceWorkerDescriptor: PropertyDescriptor | undefined

    beforeEach(() => {
        originalServiceWorkerDescriptor = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker')
    })

    afterEach(() => {
        if (originalServiceWorkerDescriptor) {
            Object.defineProperty(navigator, 'serviceWorker', originalServiceWorkerDescriptor)
        } else {
            Reflect.deleteProperty(navigator, 'serviceWorker')
        }
    })

    function stubServiceWorker(value: unknown): void {
        Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value })
    }

    it('posts through the ready registration when there is no controller', async () => {
        const activePostMessage = vi.fn()
        stubServiceWorker({
            controller: null,
            ready: Promise.resolve({ active: { postMessage: activePostMessage } })
        })

        postPushAudience({ ns: 'default', sub: 'alice-sub' })

        await vi.waitFor(() => expect(activePostMessage).toHaveBeenCalledWith({
            type: PUSH_AUDIENCE_MESSAGE_TYPE,
            audience: { ns: 'default', sub: 'alice-sub' }
        }))
    })

    it('falls back to the ready registration when the controller refuses the message', async () => {
        const controllerPostMessage = vi.fn(() => { throw new Error('controller busy') })
        const activePostMessage = vi.fn()
        stubServiceWorker({
            controller: { postMessage: controllerPostMessage },
            ready: Promise.resolve({ active: { postMessage: activePostMessage } })
        })

        postPushAudience(null)

        expect(controllerPostMessage).toHaveBeenCalledTimes(1)
        await vi.waitFor(() => expect(activePostMessage).toHaveBeenCalledWith({
            type: PUSH_AUDIENCE_MESSAGE_TYPE,
            audience: null
        }))
    })

    it('decodes UTF-8 non-ASCII namespaces from Cloudflare Access JWTs for audience matching', () => {
        const encodeUtf8Base64Url = (value: unknown) => {
            const bytes = new TextEncoder().encode(JSON.stringify(value))
            let binary = ''
            for (const byte of bytes) binary += String.fromCharCode(byte)
            return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
        }
        const token = `${encodeUtf8Base64Url({ alg: 'HS256', typ: 'JWT' })}.${encodeUtf8Base64Url({
            uid: 1,
            ns: '작업-팀',
            authMethod: 'cloudflareAccess',
            cfAccessSub: 'alice-sub',
            cfAccessEmail: 'alice@example.com',
        })}.sig`

        expect(pushAudienceFromToken(token)).toEqual({ ns: '작업-팀', sub: 'alice-sub' })
    })
})
