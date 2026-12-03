import { describe, expect, it } from 'vitest'
import { en, ja, ru, zhCN } from '@/lib/locales'

describe('question card locale strings', () => {
    it('localizes tool.waitingForReply in every shipped locale', () => {
        for (const [locale, dict] of [['zh-CN', zhCN], ['ru', ru], ['ja', ja]] as const) {
            expect(dict['tool.waitingForReply'], `${locale} should define the key`).toBeTruthy()
            expect(dict['tool.waitingForReply'], `${locale} should not ship the English copy`).not.toBe(en['tool.waitingForReply'])
        }
    })
})
describe('a request that did not get done', () => {
    const english: Record<string, string> = en
    const dictionaries: Array<[string, Record<string, string>]> = [['zh-CN', zhCN], ['ru', ru], ['ja', ja]]
    const keys = ['request.noAnswer', 'request.unreachable', 'queuedMessages.cancelFailed', 'tool.requestGone', 'session.configChange.unconfirmed']
    const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort()

    it('says it in the page\'s words in every locale, with the seconds of the wait in the sentence', () => {
        const translate = (dict: Record<string, string>) => (key: string, params?: Record<string, string | number>) => (
            (dict[key] ?? key).replace(/\{(\w+)\}/g, (_match: string, name: string) => String(params?.[name] ?? `{${name}}`))
        )
        for (const [locale, dict] of [...dictionaries, ['en', english]] as Array<[string, Record<string, string>]>) {
            for (const key of keys) {
                expect(dict[key], `${locale} should define ${key}`).toBeTruthy()
                expect(placeholders(dict[key] ?? ''), `${locale} ${key}`).toEqual(placeholders(english[key] ?? ''))
            }
            expect(translate(dict)('request.noAnswer', { seconds: 30 }), locale).toMatch(/30/)
            expect(translate(dict)('request.noAnswer', { seconds: 30 }), locale).not.toContain('{seconds}')
        }
        for (const [locale, dict] of dictionaries) {
            for (const key of keys) {
                // "Failed to fetch" and the HTTP status line are for the console.
                expect(dict[key], `${locale} should not ship the English copy`).not.toBe(english[key])
            }
        }
    })
})
