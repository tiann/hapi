import { describe, expect, it } from 'bun:test'
import {
    AI_SEARCH_MAX_PROMPT_CHARACTERS,
    RunAiSearchPromptRequestSchema,
    buildAiSearchPrompt,
    packAiSearchPrompt,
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

    it('keeps ranked sessions when optional fields are null or empty', () => {
        const raw = JSON.stringify({
            results: [
                { sessionId: 'sess-1', messageId: 'msg-1', score: 0.9, reason: 'cited' },
                { sessionId: 'sess-2', messageId: null, score: 0.8, reason: 'null citation' },
                { sessionId: 'sess-3', messageId: '', score: 0.7, reason: 'empty citation' },
                { sessionId: 'sess-4', score: null, reason: null }
            ]
        })
        const sessions = new Set(['sess-1', 'sess-2', 'sess-3', 'sess-4'])
        expect(parseAiSearchModelResponse(raw, sessions, new Map([['sess-1', new Set(['msg-1'])]]), 10)).toEqual([
            { sessionId: 'sess-1', messageId: 'msg-1', score: 0.9, reason: 'cited' },
            { sessionId: 'sess-2', score: 0.8, reason: 'null citation' },
            { sessionId: 'sess-3', score: 0.7, reason: 'empty citation' },
            { sessionId: 'sess-4', score: 0.5, reason: '' }
        ])
    })

    it('skips malformed rows but rejects a reply with no usable row', () => {
        const malformed = [{ sessionId: null }, { sessionId: ' ' }, { score: 0.9 }, null, 'sess-1']
        const parse = (results: unknown[]) =>
            parseAiSearchModelResponse(JSON.stringify({ results }), new Set(['sess-1']), new Map(), 10)

        expect(parse([...malformed, { sessionId: 'sess-1', score: 0.9, reason: 'valid' }])).toEqual([
            { sessionId: 'sess-1', score: 0.9, reason: 'valid' }
        ])
        expect(parse(malformed)).toBeNull()
        expect(parse([])).toEqual([])
    })

    it('returns null on non-JSON responses', () => {
        // A reason may quote a fence, with or without an outer one.
        const quoted = JSON.stringify({
            results: [{ sessionId: 'sess-1', score: 0.9, reason: 'ran ```json {"a":1}``` there' }]
        })
        for (const reply of [quoted, `Here you go:\n${quoted}`, '```json\n' + quoted + '\n```']) {
            expect(parseAiSearchModelResponse(reply, new Set(['sess-1']), new Map(), 5)?.[0]?.sessionId).toBe('sess-1')
        }
        // Braces in the surrounding prose still leave the fenced block usable.
        const prose = 'For {query}:\n```json\n{"results":[{"sessionId":"sess-1"}]}\n```\nSee {above}.'
        expect(parseAiSearchModelResponse(prose, new Set(['sess-1']), new Map(), 5)).toHaveLength(1)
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

describe('packAiSearchPrompt', () => {
    it('fits a full candidate set into the runner request schema', () => {
        const id = (index: number) => `${String(index).padStart(8, '0')}-1111-4222-8333-444444444444`
        const input = {
            query: 'q'.repeat(500),
            limit: 20,
            sessions: Array.from({ length: 180 }, (_, index) => ({
                id: id(index), title: 't'.repeat(200), summary: 's'.repeat(300),
                flavor: 'f'.repeat(24), project: 'p'.repeat(60), updatedAt: '2026-01-01', active: true
            })),
            contentMatches: Array.from({ length: 60 }, (_, index) => ({
                sessionId: id(index), messageId: id(1_000 + index), role: 'assistant' as const, snippet: 'x'.repeat(400)
            }))
        }
        expect(buildAiSearchPrompt(input).length).toBeGreaterThan(AI_SEARCH_MAX_PROMPT_CHARACTERS)

        const packed = packAiSearchPrompt(input)
        expect(RunAiSearchPromptRequestSchema.safeParse({ agent: 'pi', prompt: packed.prompt }).success).toBe(true)
        expect(packed.contentMatches).toHaveLength(60)
        expect(packed.sessions.length).toBeGreaterThan(100)
        // Highest-priority rows survive, and only returned rows are in the prompt.
        expect(packed.sessions).toEqual(input.sessions.slice(0, packed.sessions.length))
        expect(packed.prompt).not.toContain(id(packed.sessions.length))
    })
})

describe('extractAiSearchKeywords in other scripts', () => {
    it('extracts words from Russian and accented Latin queries', () => {
        expect(extractAiSearchKeywords('найди сессию про таймаут')).toEqual(['найди сессию про таймаут', 'таймаут'])
        expect(extractAiSearchKeywords('régression du déploiement hier soir')).toContain('déploiement')
    })

    it('keeps identifiers separate from adjacent Han text', () => {
        expect(extractAiSearchKeywords('修复timeout竞态的会话 ERR-9041')).toEqual(
            expect.arrayContaining(['timeout', 'ERR-9041'])
        )
    })
})
