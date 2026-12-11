import { afterEach, describe, expect, it } from 'vitest'
import { configuration } from '@/configuration'
import {
    HAPI_CURSOR_ORIGIN_SESSION_ID_ENV,
    HAPI_SESSION_ID_ENV,
    clearInheritedCursorOrigin,
    exportCursorOriginSessionEnv,
    exportHapiHubAuthEnv,
    exportHapiSessionEnv,
    resolveDisplayLinksOwningSessionId,
} from './hapiSessionEnv'

describe('exportHapiSessionEnv', () => {
    afterEach(() => {
        delete process.env[HAPI_SESSION_ID_ENV]
        delete process.env[HAPI_CURSOR_ORIGIN_SESSION_ID_ENV]
    })

    it('publishes HAPI_SESSION_ID for child agent shells', () => {
        exportHapiSessionEnv('session-abc')
        expect(process.env[HAPI_SESSION_ID_ENV]).toBe('session-abc')
    })

    it('does not stamp or clear Cursor ORIGIN (clear is CLI-entry only)', () => {
        process.env[HAPI_CURSOR_ORIGIN_SESSION_ID_ENV] = 'already-stamped'
        exportHapiSessionEnv('session-abc')
        expect(process.env[HAPI_CURSOR_ORIGIN_SESSION_ID_ENV]).toBe('already-stamped')
    })

    it('ignores empty session ids', () => {
        delete process.env[HAPI_SESSION_ID_ENV]
        exportHapiSessionEnv('')
        expect(process.env[HAPI_SESSION_ID_ENV]).toBeUndefined()
    })
})

describe('clearInheritedCursorOrigin', () => {
    afterEach(() => {
        delete process.env[HAPI_CURSOR_ORIGIN_SESSION_ID_ENV]
        delete process.env[HAPI_SESSION_ID_ENV]
    })

    it('drops a parent origin so a non-Cursor child does not paint into the parent chat', () => {
        process.env[HAPI_CURSOR_ORIGIN_SESSION_ID_ENV] = 'parent-cursor-chat'
        clearInheritedCursorOrigin()
        exportHapiSessionEnv('child-claude-session')
        expect(process.env[HAPI_CURSOR_ORIGIN_SESSION_ID_ENV]).toBeUndefined()
        expect(resolveDisplayLinksOwningSessionId()).toBe('child-claude-session')
    })
})

describe('exportCursorOriginSessionEnv', () => {
    afterEach(() => {
        delete process.env[HAPI_CURSOR_ORIGIN_SESSION_ID_ENV]
    })

    it('stamps ORIGIN for Cursor ACP display_links binding', () => {
        exportCursorOriginSessionEnv('session-cursor')
        expect(process.env[HAPI_CURSOR_ORIGIN_SESSION_ID_ENV]).toBe('session-cursor')
    })

    it('ignores empty session ids', () => {
        exportCursorOriginSessionEnv('')
        expect(process.env[HAPI_CURSOR_ORIGIN_SESSION_ID_ENV]).toBeUndefined()
    })
})

describe('resolveDisplayLinksOwningSessionId', () => {
    afterEach(() => {
        delete process.env[HAPI_SESSION_ID_ENV]
        delete process.env[HAPI_CURSOR_ORIGIN_SESSION_ID_ENV]
    })

    it('never falls through from origin to a worker-row HAPI_SESSION_ID', () => {
        process.env[HAPI_CURSOR_ORIGIN_SESSION_ID_ENV] = 'chat-row'
        process.env[HAPI_SESSION_ID_ENV] = 'worker-row'
        expect(resolveDisplayLinksOwningSessionId()).toBe('chat-row')
    })

    it('CLI-entry clear then Cursor stamp leaves origin winning over worker-row HAPI_SESSION_ID', () => {
        process.env[HAPI_CURSOR_ORIGIN_SESSION_ID_ENV] = 'stale-parent-origin'
        clearInheritedCursorOrigin()
        exportHapiSessionEnv('worker-row')
        exportCursorOriginSessionEnv('chat-row')
        expect(resolveDisplayLinksOwningSessionId()).toBe('chat-row')
        expect(process.env[HAPI_SESSION_ID_ENV]).toBe('worker-row')
    })
})

describe('exportHapiHubAuthEnv', () => {
    const previousUrl = process.env.HAPI_API_URL
    const previousToken = process.env.CLI_API_TOKEN
    const previousConfigUrl = configuration.apiUrl
    const previousConfigToken = configuration.cliApiToken

    afterEach(() => {
        if (previousUrl === undefined) {
            delete process.env.HAPI_API_URL
        } else {
            process.env.HAPI_API_URL = previousUrl
        }
        if (previousToken === undefined) {
            delete process.env.CLI_API_TOKEN
        } else {
            process.env.CLI_API_TOKEN = previousToken
        }
        configuration._setApiUrl(previousConfigUrl)
        configuration._setCliApiToken(previousConfigToken)
    })

    it('mirrors configured hub URL into process.env for child shells', () => {
        delete process.env.HAPI_API_URL
        delete process.env.CLI_API_TOKEN
        configuration._setApiUrl('http://remote-hub:3006')
        configuration._setCliApiToken('runner-token')

        exportHapiHubAuthEnv({ exportApiUrl: true })

        expect(process.env.HAPI_API_URL).toBe('http://remote-hub:3006')
        expect(process.env.CLI_API_TOKEN).toBeUndefined()
    })

    it('does not clear an existing CLI_API_TOKEN when exporting URL only', () => {
        process.env.HAPI_API_URL = 'http://already-set:3006'
        process.env.CLI_API_TOKEN = 'already-set-token'
        configuration._setApiUrl('http://config-hub:3006')
        configuration._setCliApiToken('settings-token')

        exportHapiHubAuthEnv({ exportApiUrl: true })

        expect(process.env.HAPI_API_URL).toBe('http://config-hub:3006')
        expect(process.env.CLI_API_TOKEN).toBe('already-set-token')
    })

    it('does not export URL or token when api URL is the implicit default', () => {
        delete process.env.HAPI_API_URL
        delete process.env.CLI_API_TOKEN
        configuration._setApiUrl('http://localhost:3006')
        configuration._setCliApiToken('local-token')

        exportHapiHubAuthEnv({ exportApiUrl: false })

        expect(process.env.HAPI_API_URL).toBeUndefined()
        expect(process.env.CLI_API_TOKEN).toBeUndefined()
    })

    it('never mirrors settings/prompt tokens into process.env', () => {
        delete process.env.HAPI_API_URL
        delete process.env.CLI_API_TOKEN
        configuration._setApiUrl('http://remote-hub:3006')
        configuration._setCliApiToken('settings-secret')

        exportHapiHubAuthEnv({ exportApiUrl: true })

        expect(process.env.CLI_API_TOKEN).toBeUndefined()
    })
})
