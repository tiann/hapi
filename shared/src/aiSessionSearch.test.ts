import { describe, expect, it } from 'bun:test'
import {
    buildAiSearchPrompt,
    extractAiSearchKeywords,
    normalizeAiSearchModel,
    normalizeAiSearchModels,
    parseAiSearchModelResponse
} from './aiSessionSearch'

describe('aiSessionSearch shared helpers', () => {
    it('extracts ASCII identifiers and CJK terms while stripping boilerplate', () => {
        const keywords = extractAiSearchKeywords('帮我找一下上次修 agy 后台任务超时的那个会话')
        expect(keywords).toContain('agy')
        expect(keywords.some((term) => term.includes('后台任务') || term.includes('超时'))).toBe(true)
        expect(keywords).not.toContain('帮我找一下')
    })

    it('keeps concise literal queries ahead of split tokens', () => {
        const keywords = extractAiSearchKeywords('PR #2561 timeout')
        expect(keywords[0]).toBe('PR #2561 timeout')
        expect(keywords).toContain('2561')
        expect(keywords).toContain('timeout')
    })

    it('builds a compact prompt with untrusted-data tags', () => {
        const prompt = buildAiSearchPrompt({
            query: 'fix agy timeout',
            limit: 5,
            sessions: [{
                id: 'sess-1',
                title: 'Fix AGY background timeout',
                flavor: 'agy',
                project: 'hapi',
                active: true
            }],
            contentMatches: [{
                sessionId: 'sess-1',
                messageId: 'msg-1',
                role: 'assistant',
                snippet: 'Resolved the timeout race condition.'
            }]
        })
        expect(prompt).toContain('<query>fix agy timeout</query>')
        expect(prompt).toContain('sess-1 | [agy] | (active) | proj=hapi | title=Fix AGY background timeout')
        expect(prompt).toContain('sess-1 | msg=msg-1 | assistant | Resolved the timeout race condition.')
    })

    it('parses fenced JSON, drops hallucinated IDs, deduplicates, and clamps scores', () => {
        const allowedSessions = new Set(['sess-1', 'sess-2'])
        const allowedMessages = new Map([
            ['sess-1', new Set(['msg-1'])]
        ])
        const raw = [
            'Sure, here is the result:',
            '```json',
            JSON.stringify({
                results: [
                    { sessionId: 'sess-fake', score: 0.99, reason: 'hallucinated' },
                    { sessionId: 'sess-1', messageId: 'msg-1', score: 1.5, reason: 'Matched timeout fix' },
                    { sessionId: 'sess-1', messageId: 'msg-1', score: 0.4, reason: 'duplicate' },
                    { sessionId: 'sess-2', messageId: 'msg-nope', score: -0.2, reason: 'Related PR discussion' }
                ]
            }),
            '```'
        ].join('\n')

        const parsed = parseAiSearchModelResponse(raw, allowedSessions, allowedMessages, 10)
        expect(parsed).toEqual([
            { sessionId: 'sess-1', messageId: 'msg-1', score: 1, reason: 'Matched timeout fix' },
            { sessionId: 'sess-2', score: 0, reason: 'Related PR discussion' }
        ])
    })

    it('returns null on non-JSON responses', () => {
        expect(parseAiSearchModelResponse('no json here', new Set(['sess-1']), new Map(), 5)).toBeNull()
    })

    it('normalizes valid per-agent model IDs and rejects empty or flag-like values', () => {
        expect(normalizeAiSearchModel('  haiku  ')).toBe('haiku')
        expect(normalizeAiSearchModel('')).toBeUndefined()
        expect(normalizeAiSearchModel('--danger')).toBeUndefined()
        expect(normalizeAiSearchModel('bad model')).toBeUndefined()
        expect(normalizeAiSearchModels({ provider: 'gpt-4.1-mini', claude: 'sonnet', pi: '--bad' })).toEqual({
            provider: 'gpt-4.1-mini',
            claude: 'sonnet'
        })
    })
})
