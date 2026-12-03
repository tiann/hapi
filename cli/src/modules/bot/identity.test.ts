import { describe, expect, it } from 'vitest'
import {
    appendWorkerContract,
    assertTaskSessionAllowed,
    botIdFromEnv,
    botNameFromEnv,
    countCodeFences,
    formatWorkerContract,
    isBotSession,
    requireWriteFromSessionId,
    resolveBotId,
    workerContractIdentityFromEnv
} from './identity'
import { resolveReplyVia } from '@/modules/pingPeer/replyVia'

describe('bot identity', () => {
    it('reads botId and botName from env and gives explicit id priority', () => {
        expect(botIdFromEnv({})).toBeUndefined()
        expect(botIdFromEnv({ HAPI_BOT_ID: '  ' })).toBeUndefined()
        expect(botIdFromEnv({ HAPI_BOT_ID: ' bot-1 ' })).toBe('bot-1')
        expect(botNameFromEnv({})).toBeNull()
        expect(botNameFromEnv({ HAPI_BOT_NAME: ' Ops ' })).toBe('Ops')
        expect(resolveBotId('explicit', { HAPI_BOT_ID: 'env-bot' })).toBe('explicit')
        expect(resolveBotId(undefined, { HAPI_BOT_ID: 'env-bot' })).toBe('env-bot')
        expect(isBotSession(undefined, {})).toBe(false)
        expect(isBotSession('bot-1', {})).toBe(true)
        expect(isBotSession(undefined, { HAPI_BOT_ID: 'bot-1' })).toBe(true)
    })

    it('refuses a ledger write inside a bot session when HAPI_SESSION_ID is absent', () => {
        expect(requireWriteFromSessionId({})).toBeUndefined()
        expect(requireWriteFromSessionId({ HAPI_SESSION_ID: 'home-1', HAPI_BOT_ID: 'bot-1' })).toBe('home-1')
        expect(() => requireWriteFromSessionId({ HAPI_BOT_ID: 'bot-1' })).toThrow(/HAPI_SESSION_ID/)
    })

    it('lets a bot schedule only its own conversation, and anyone else any session', () => {
        // Outside a bot session the command is everyone's: any session, or none named.
        expect(() => assertTaskSessionAllowed('other-1', { HAPI_SESSION_ID: 'home-1' })).not.toThrow()
        expect(() => assertTaskSessionAllowed(undefined, { HAPI_BOT_ID: 'bot-1' })).not.toThrow()
        expect(() => assertTaskSessionAllowed('home-1', { HAPI_SESSION_ID: 'home-1', HAPI_BOT_ID: 'bot-1' })).not.toThrow()
        // Inside one, another session is refused by name, before anything is sent.
        expect(() => assertTaskSessionAllowed('other-1', { HAPI_SESSION_ID: 'home-1', HAPI_BOT_ID: 'bot-1' }))
            .toThrow(/a bot schedules only itself/)
    })

    it('defaults replyVia to hub inside a bot home chat while explicit flags still win', () => {
        expect(resolveReplyVia({ botId: 'bot-1' })).toBe('hub')
        expect(resolveReplyVia({ env: { HAPI_BOT_ID: 'bot-1' } })).toBe('hub')
        expect(resolveReplyVia({ botId: 'bot-1', waitForReply: true })).toBe('caller')
        expect(resolveReplyVia({ botId: 'bot-1', replyVia: 'caller' })).toBe('caller')
        expect(resolveReplyVia({ env: {} })).toBeUndefined()
    })
})

describe('worker contract', () => {
    it('names the bot and closes an unclosed code fence before appending', () => {
        const text = formatWorkerContract({ botId: 'bot-1', botName: 'Ops' })
        expect(text).toContain('## Worker contract')
        expect(text).toContain('"Ops" (id bot-1)')
        expect(formatWorkerContract({ botId: 'bot-1', botName: null })).toContain('HAPI bot bot-1')

        expect(countCodeFences('```ts\nconst x = 1')).toBe(1)
        const appended = appendWorkerContract('Fix this:\n```ts\nconst x = 1', { botId: 'bot-1', botName: 'Ops' })
        expect(appended).toContain('const x = 1\n```\n\n## Worker contract')
        expect(countCodeFences(appended) % 2).toBe(0)

        expect(workerContractIdentityFromEnv({})).toBeNull()
        expect(workerContractIdentityFromEnv({ HAPI_BOT_ID: 'bot-1', HAPI_BOT_NAME: 'Ops' })).toEqual({ botId: 'bot-1', botName: 'Ops' })
    })
})
