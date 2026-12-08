import { describe, expect, it } from 'vitest'
import { redactSettingsForDisplay } from './doctor'

describe('redactSettingsForDisplay', () => {
    it('redacts tokens and extra headers from diagnostic output', () => {
        const displaySettings = redactSettingsForDisplay({
            apiUrl: 'https://hapi.example.com',
            cliApiToken: 'cli-secret',
            extraHeaders: {
                'CF-Access-Client-Id': 'client-id',
                'CF-Access-Client-Secret': 'client-secret'
            }
        })

        expect(displaySettings).toEqual({
            apiUrl: 'https://hapi.example.com',
            cliApiToken: '***',
            extraHeaders: '***'
        })
        expect(JSON.stringify(displaySettings)).not.toContain('cli-secret')
        expect(JSON.stringify(displaySettings)).not.toContain('client-secret')
    })

    it('masks the VAPID private key but keeps the public key', () => {
        const displaySettings = redactSettingsForDisplay({
            vapidKeys: {
                publicKey: 'vapid-public',
                privateKey: 'vapid-private-secret'
            }
        })

        expect(displaySettings).toEqual({
            vapidKeys: {
                publicKey: 'vapid-public',
                privateKey: '***'
            }
        })
        expect(JSON.stringify(displaySettings)).not.toContain('vapid-private-secret')
    })

    it('masks hub secrets that share settings.json', () => {
        const displaySettings = redactSettingsForDisplay({
            telegramBotToken: 'telegram-secret',
            serverChanSendKey: 'serverchan-secret',
            relayAuthKey: 'relay-secret',
            providerCredentials: { OPENAI_API_KEY: 'provider-secret' }
        })

        const serialized = JSON.stringify(displaySettings)
        for (const secret of ['telegram-secret', 'serverchan-secret', 'relay-secret', 'provider-secret']) {
            expect(serialized).not.toContain(secret)
        }
        expect(displaySettings).toEqual({
            telegramBotToken: '***',
            serverChanSendKey: '***',
            relayAuthKey: '***',
            providerCredentials: '***'
        })
    })

    it('masks fields it does not know about', () => {
        const displaySettings = redactSettingsForDisplay({
            listenPort: 3006,
            someFutureSecret: 'future-secret'
        })

        expect(displaySettings).toEqual({
            listenPort: 3006,
            someFutureSecret: '***'
        })
    })

    it('omits unset fields', () => {
        expect(redactSettingsForDisplay({ cliApiToken: undefined, telegramBotToken: '' })).toEqual({})
    })
})
