import { describe, expect, it } from 'vitest'
import { DEFAULT_CHAT_SHORTCUTS, matchesChatShortcut, parseChatShortcuts } from './chatShortcuts'

describe('session navigation shortcuts', () => {
    it.each([
        ['sessionSearch', 'k'],
        ['nextUnreadSession', 'g'],
    ] as const)('recognizes Ctrl or Command with %s default key %s', (action, key) => {
        for (const ctrlKey of [true, false]) {
            expect(matchesChatShortcut({
                key,
                altKey: false,
                shiftKey: false,
                ctrlKey,
                metaKey: !ctrlKey,
            }, DEFAULT_CHAT_SHORTCUTS[action])).toBe(true)
        }
    })

    it.each(['sessionSearch', 'nextUnreadSession'] as const)('preserves an older binding on the %s default', (action) => {
        const result = parseChatShortcuts(JSON.stringify({
            send: DEFAULT_CHAT_SHORTCUTS[action],
            model: 'mod+shift+m',
        }))

        expect(result.send).toBe(DEFAULT_CHAT_SHORTCUTS[action])
        expect(result.model).toBe('mod+shift+m')
        expect(result[action]).toBeNull()
    })
})
