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
/** The sentence of a key, with its parameters filled in as the app's `t` does. */
function translate(dict: Record<string, string>) {
    return (key: string, params?: Record<string, string | number>) => {
        const template = dict[key]
        if (template === undefined) throw new Error(`missing key ${key}`)
        return template.replace(/\{(\w+)\}/g, (_match, name: string) => (params && params[name] !== undefined ? String(params[name]) : `{${name}}`))
    }
}

describe('waiting messages copy', () => {
    const english: Record<string, string> = en
    const dictionaries: Array<[string, Record<string, string>]> = [['zh-CN', zhCN], ['ru', ru], ['ja', ja]]

    it('says in every locale where a message stands behind the first in line, not the English copy', () => {
        const key = 'queuedMessages.queuedPosition'
        expect(english[key], 'en should define the key').toBeTruthy()
        const every: Array<[string, Record<string, string>]> = [...dictionaries, ['en', english]]
        for (const [locale, dict] of every) {
            expect(dict[key], `${locale} should define ${key}`).toBeTruthy()
            // The place is a number of the sentence, not something stuck on after it.
            const sentence = translate(dict)(key, { position: 3 })
            expect(sentence, locale).toMatch(/3/)
            expect(sentence, locale).not.toContain('{position}')
        }
        for (const [locale, dict] of dictionaries) {
            expect(dict[key], `${locale} should not ship the English copy`).not.toBe(english[key])
        }
    })
})
