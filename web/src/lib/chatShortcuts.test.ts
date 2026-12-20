import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_CHAT_SHORTCUTS, matchesChatShortcut, matchesSessionSearchShortcut, parseChatShortcuts } from './chatShortcuts'

describe('session navigation shortcuts', () => {
    it('recognizes Ctrl or Command for the next-session binding', () => {
        for (const ctrlKey of [true, false]) {
            expect(matchesChatShortcut({
                key: 'g',
                altKey: false,
                shiftKey: false,
                ctrlKey,
                metaKey: !ctrlKey,
            }, DEFAULT_CHAT_SHORTCUTS.nextUnreadSession)).toBe(true)
        }
    })

    it.each([
        ['Macintosh', true], ['Windows', false], ['Linux', false],
    ])('uses the platform modifier for default search on %s', (userAgent, useCommand) => {
        vi.stubGlobal('navigator', { userAgent, maxTouchPoints: 0 })
        try {
            const event = { key: 'k', altKey: false, shiftKey: false, metaKey: useCommand, ctrlKey: !useCommand }
            expect(matchesSessionSearchShortcut(event, DEFAULT_CHAT_SHORTCUTS.sessionSearch)).toBe(true)
            expect(matchesSessionSearchShortcut({ ...event, metaKey: !useCommand, ctrlKey: useCommand },
                DEFAULT_CHAT_SHORTCUTS.sessionSearch)).toBe(false)
        } finally {
            vi.unstubAllGlobals()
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
