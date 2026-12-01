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
// A missing key falls back to English silently; nothing else in the suite would notice.
describe('stop notice and parked row copy', () => {
    const english: Record<string, string> = en
    const dictionaries: Array<[string, Record<string, string>]> = [['zh-CN', zhCN], ['ru', ru], ['ja', ja]]
    const keys = Object.keys(english).filter((key) => key.startsWith('stopNotice.')
        || ['queuedMessages.parked', 'queuedMessages.sendParked', 'queuedMessages.resumeAndSend'].includes(key))
    const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort()

    it('ships every key in every locale, with the same placeholders', () => {
        expect(keys.length).toBeGreaterThanOrEqual(16)
        for (const [locale, dict] of dictionaries) {
            const missing = keys.filter((key) => !(key in dict))
            expect(missing, `${locale} is missing keys`).toEqual([])
            for (const key of keys) {
                expect(placeholders(dict[key] ?? ''), `${locale} ${key}`).toEqual(placeholders(english[key]))
            }
        }
    })
})
