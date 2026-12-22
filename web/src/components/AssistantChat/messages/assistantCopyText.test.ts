import { describe, expect, it } from 'vitest'
import type { ThreadAssistantMessagePart } from '@assistant-ui/react'
import { getAssistantCopyText } from '@/components/AssistantChat/messages/assistantCopyText'

describe('getAssistantCopyText', () => {
    it('joins assistant text parts and ignores non-text parts', () => {
        const parts = [
            { type: 'text', text: 'First paragraph.' },
            { type: 'reasoning', text: 'Hidden chain of thought' },
            { type: 'tool-call', toolCallId: 'tool-1', toolName: 'search', args: {}, argsText: '{}' },
            { type: 'text', text: 'Second paragraph.' }
        ] satisfies ThreadAssistantMessagePart[]

        expect(getAssistantCopyText(parts)).toBe('First paragraph.\n\nSecond paragraph.')
    })

    it('returns empty string when no assistant text exists', () => {
        const parts = [
            { type: 'reasoning', text: 'Thinking' },
            { type: 'tool-call', toolCallId: 'tool-1', toolName: 'search', args: {}, argsText: '{}' }
        ] satisfies ThreadAssistantMessagePart[]

        expect(getAssistantCopyText(parts)).toBe('')
    })

    it('includes DisplayLinks artifacts with full hrefs in copy text', () => {
        const linkOnly = [
            {
                type: 'tool-call',
                toolCallId: 'links-1',
                toolName: 'DisplayLinks',
                args: {},
                argsText: '',
                artifact: {
                    kind: 'display-links',
                    id: 'links-1',
                    urls: [
                        { href: 'https://example.com/a', title: 'Alpha' },
                        { href: 'https://example.com/b' },
                    ],
                },
            },
        ] as unknown as ThreadAssistantMessagePart[]
        expect(getAssistantCopyText(linkOnly)).toBe(
            'Alpha: https://example.com/a\nhttps://example.com/b',
        )

        const mixed = [
            { type: 'text', text: 'See also:' },
            {
                type: 'tool-call',
                toolCallId: 'links-2',
                toolName: 'DisplayLinks',
                args: {},
                argsText: '',
                artifact: {
                    kind: 'display-links',
                    id: 'links-2',
                    urls: [{ href: 'https://example.com/report' }],
                },
            },
        ] as unknown as ThreadAssistantMessagePart[]
        expect(getAssistantCopyText(mixed)).toBe('See also:\n\nhttps://example.com/report')
    })

    it('strips trailing AGENT_NOTIFY_SUMMARY when stripNotifySummary is on', () => {
        const parts = [
            {
                type: 'text',
                text: 'Did the work.\n\nAGENT_NOTIFY_SUMMARY {"summary":"Done","status":"done"}'
            }
        ] satisfies ThreadAssistantMessagePart[]

        expect(getAssistantCopyText(parts, { stripNotifySummary: true })).toBe('Did the work.')
        expect(getAssistantCopyText(parts)).toContain('AGENT_NOTIFY_SUMMARY')
    })
})
