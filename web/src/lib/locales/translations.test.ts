import { describe, expect, it } from 'vitest'
import { en, ja, ru, uk, zhCN } from '@/lib/locales'

describe('Ukrainian web locale', () => {
    it('covers the English catalog and preserves interpolation placeholders', () => {
        expect(Object.keys(uk).sort()).toEqual(Object.keys(en).sort())
        for (const [key, english] of Object.entries(en)) {
            const translated = uk[key as keyof typeof uk]
            expect(translated.trim(), key).not.toBe('')
            // English carries a legacy plural suffix that the Ukrainian phrasing does not use.
            const source = key === 'misc.newMessage' ? english.replace('{s}', '') : english
            expect(translated.match(/\{\w+\}/g)?.sort() ?? [], key).toEqual(
                source.match(/\{\w+\}/g)?.sort() ?? []
            )
        }
    })
})

describe('question card locale strings', () => {
    it('localizes tool.waitingForReply in every shipped locale', () => {
        for (const [locale, dict] of [['zh-CN', zhCN], ['ru', ru], ['ja', ja], ['uk', uk]] as const) {
            expect(dict['tool.waitingForReply'], `${locale} should define the key`).toBeTruthy()
            expect(dict['tool.waitingForReply'], `${locale} should not ship the English copy`).not.toBe(en['tool.waitingForReply'])
        }
    })
})
describe('Markdown image failure locale strings', () => {
    const keys = [
        'markdownImage.loading',
        'markdownImage.unavailable',
        'markdownImage.untitled',
        'markdownImage.retrying',
        'markdownImage.retryImage',
        'markdownImage.failure.notFound',
        'markdownImage.failure.tooLarge',
        'markdownImage.failure.tooLargeWithSize',
        'markdownImage.failure.tooLargeLimit',
        'markdownImage.failure.notRegularFile',
        'markdownImage.failure.fileChanged',
        'markdownImage.failure.accessDenied',
        'markdownImage.failure.pathNotAllowed',
        'markdownImage.failure.sessionUnavailable',
        'markdownImage.failure.unsupportedFormat',
        'markdownImage.failure.decodeFailed',
        'markdownImage.failure.remoteLoadFailed',
        'markdownImage.failure.readFailed',
    ] as const

    it('defines localized copy in every shipped locale', () => {
        for (const [locale, dict] of [['zh-CN', zhCN], ['ru', ru], ['ja', ja], ['uk', uk]] as const) {
            for (const key of keys) {
                expect(dict[key], `${locale} should define ${key}`).toBeTruthy()
                expect(dict[key], `${locale} should localize ${key}`).not.toBe(en[key])
            }
        }
    })

    it('keeps the visible retry label inside the accessible retry name', () => {
        // WCAG 2.5.3: the accessible name of a control has to contain its visible text, so a
        // localized "Retry {file}" label must still carry the localized button word.
        for (const [locale, dict] of [['en', en], ['zh-CN', zhCN], ['ru', ru], ['ja', ja], ['uk', uk]] as const) {
            const accessibleName = dict['markdownImage.retryImage'].replace('{fileName}', 'chart.png')
            expect(accessibleName, `${locale} should include ${dict['button.retry']}`).toContain(dict['button.retry'])
        }
    })
})