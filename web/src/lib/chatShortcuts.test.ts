import { describe, expect, it } from 'vitest'
import { DEFAULT_CHAT_SHORTCUTS, matchesChatShortcut, parseChatShortcuts } from './chatShortcuts'

describe('session search shortcut', () => {
    it.each([{ ctrlKey: true, metaKey: false }, { ctrlKey: false, metaKey: true }])(
        'recognizes Ctrl or Command with K as the default',
        (modifiers) => {
            expect(matchesChatShortcut({
                key: 'k',
                altKey: false,
                shiftKey: false,
                ...modifiers,
            }, DEFAULT_CHAT_SHORTCUTS.sessionSearch)).toBe(true)
        },
    )

    it('preserves an older binding that already uses the new default', () => {
        const result = parseChatShortcuts(JSON.stringify({
            send: DEFAULT_CHAT_SHORTCUTS.sessionSearch,
            model: 'mod+shift+m',
        }))

        expect(result.send).toBe(DEFAULT_CHAT_SHORTCUTS.sessionSearch)
        expect(result.model).toBe('mod+shift+m')
        expect(result.sessionSearch).toBeNull()
    })
})
