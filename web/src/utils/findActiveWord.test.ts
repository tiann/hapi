import { describe, expect, it } from 'vitest'
import { findActiveWord } from './findActiveWord'

describe('findActiveWord', () => {
    it('does not let active words span newlines', () => {
        expect(findActiveWord('@foo\nbar', { start: 8, end: 8 }, ['@', '/'])).toBeUndefined()
        expect(findActiveWord('/help\nsome', { start: 10, end: 10 }, ['@', '/'])).toBeUndefined()
        // Cold-review regression: line-2 caret must not pull @ from line 1.
        expect(
            findActiveWord('@abc\ndef', { start: 8, end: 8 }, ['@', '/', '$'])
        ).toBeUndefined()
    })

    it('treats U+FFFC mention atoms as hard boundaries', () => {
        const afterChip = findActiveWord('\uFFFC@pee', { start: 5, end: 5 }, ['@', '/'])
        expect(afterChip?.activeWord).toBe('@pee')
        expect(afterChip?.offset).toBe(1)

        // Prefix before a chip must not swallow the atom when caret is after it.
        expect(
            findActiveWord('@foo\uFFFCbar', { start: 8, end: 8 }, ['@', '/'])
        ).toBeUndefined()
    })

    it('still finds @ after a space on the same line', () => {
        const hit = findActiveWord('see @peer', { start: 9, end: 9 }, ['@', '/'])
        expect(hit?.activeWord).toBe('@peer')
        expect(hit?.offset).toBe(4)
    })

    it.each([' ', '\t', '\u00a0'])('does not include prose after a skill and %j', (separator) => {
        const token = 'Use $review'
        const draft = `${token}${separator}it`
        expect(findActiveWord(draft, { start: draft.length, end: draft.length }, ['@', '/', '$'])).toBeUndefined()
        expect(findActiveWord(draft, { start: token.length, end: token.length }, ['@', '/', '$'])?.word).toBe('$review')
    })

    it.each([' ', '\t', '\u00a0'])('finds a fresh skill after prose and %j', (separator) => {
        const draft = `$review it with${separator}$li`
        expect(findActiveWord(draft, { start: draft.length, end: draft.length }, ['@', '/', '$'])?.activeWord).toBe('$li')
    })

    it.each(['@Project active', '/review it', '/review\t$ops', '@team\u00a0$ops'])('preserves multiword queries for %s', (query) => {
        expect(findActiveWord(query, { start: query.length, end: query.length }, ['@', '/', '$'])?.activeWord).toBe(query)
    })

    it('ends a skill query at Chinese punctuation without changing skill qualifiers', () => {
        const token = '$plugin:review'
        const draft = `${token}，继续`
        expect(findActiveWord(draft, { start: token.length, end: token.length }, ['$'])?.word).toBe(token)
        expect(findActiveWord(draft, { start: draft.length, end: draft.length }, ['$'])).toBeUndefined()
    })

    it('does not replace a following explicit skill reference', () => {
        expect(findActiveWord('$rev$lint', { start: 4, end: 4 }, ['$'])?.word).toBe('$rev')
    })

    it.each(['$rev$li', 'Use $rev$list$li'])('finds the last adjacent skill in %s', (draft) => {
        const caret = draft.length
        expect(findActiveWord(draft, { start: caret, end: caret }, ['@', '/', '$'])).toMatchObject({
            word: '$li', activeWord: '$li', offset: caret - '$li'.length, endOffset: caret,
        })
    })

    it('does not treat dollar signs inside an ordinary word as a skill chain', () => {
        const draft = 'file$rev$li'
        expect(findActiveWord(draft, { start: draft.length, end: draft.length }, ['@', '/', '$'])).toBeUndefined()
    })

    it.each(['—', '.', '，'])('finds a catalogued skill prefix containing %s', (punctuation) => {
        const names = [`review${punctuation}docs`]
        const query = `$review${punctuation}D`
        const prose = `$review${punctuation}continue`
        expect(findActiveWord(query, { start: query.length, end: query.length }, ['$'], names)?.activeWord).toBe(query)
        expect(findActiveWord(prose, { start: prose.length, end: prose.length }, ['$'], names)).toBeUndefined()
    })

    it.each([['$review—dcos', 'review—docs'], ['$review—dcos—v2', 'review—docs—v2'], ['$reveiw—docs', 'review—docs'], ['$reveiw—doc', 'review—docs']])('passes a typo in %s through to skill search', (query, name) => {
        expect(findActiveWord(query, { start: query.length, end: query.length }, ['$'], [name])?.activeWord).toBe(query)
    })

    it.each([['.Next', 'review.text'], ['，继续', 'review，连读'], ['—docs.Next', 'review—docs.text']])('does not fuzzy-match prose %s after a complete skill', (suffix, candidate) => {
        const name = suffix.startsWith('—') ? 'review—docs' : 'review'
        const draft = `Use $review${suffix} step`
        const caret = `Use $review${suffix}`.length
        for (const catalog of [[candidate], [name, candidate]]) {
            expect(findActiveWord(draft, { start: caret, end: caret }, ['@', '/', '$'], catalog)).toBeUndefined()
        }
    })

    it('keeps literal dotted prefixes and qualified typos searchable when the short skill is installed', () => {
        for (const query of ['$review.te', '$review—dcos']) {
            expect(findActiveWord(query, { start: query.length, end: query.length }, ['$'], ['review', 'review.text', 'review—docs'])?.activeWord).toBe(query)
        }
    })

    it.each(['$review—docs$li', '$review—docs$check.v2$li'])('finds the active reference after a catalogued chain in %s', (draft) => {
        expect(findActiveWord(draft, { start: draft.length, end: draft.length }, ['$'], ['review—docs', 'check.v2'])?.activeWord).toBe('$li')
    })

    it('does not extend a dollar chain through unmatched punctuation or unanchored text', () => {
        for (const draft of ['$review—other$li', 'file$review—docs$li']) {
            expect(findActiveWord(draft, { start: draft.length, end: draft.length }, ['$'], ['review—docs'])).toBeUndefined()
        }
    })

    it('recognizes a multiword catalog prefix without treating arbitrary prose as a query', () => {
        const query = '$release can'
        const prose = '$release can you check'
        expect(findActiveWord(query, { start: query.length, end: query.length }, ['$'], ['release candidate'])?.activeWord).toBe(query)
        expect(findActiveWord(prose, { start: prose.length, end: prose.length }, ['$'], ['release candidate'])).toBeUndefined()
        expect(findActiveWord(query, { start: query.length, end: query.length }, ['$'], ['release', 'release candidate'])).toBeUndefined()
    })
})
