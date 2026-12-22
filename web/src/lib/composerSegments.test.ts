import { afterEach, describe, expect, it } from 'vitest'
import { applySuggestion } from '@/utils/applySuggestion'
import { findActiveWord } from '@/utils/findActiveWord'
import {
    COMPOSER_MENTION_MIRROR_CHAR,
    deleteBackwardInComposerSegments,
    insertPlainTextInComposerSegments,
    insertSegmentsInComposerSegments,
    insertSessionMentionInComposerSegments,
    isRichComposerMentionsEnabled,
    resolveComposerPlaceholderKey,
    mirrorComposerSegments,
    parseComposerSegments,
    serializeComposerSegments,
    serializeComposerSelection,
    type ComposerSegment,
} from './composerSegments'

describe('serializeComposerSegments', () => {
    it('joins text and session markdown links', () => {
        const segments: ComposerSegment[] = [
            { type: 'text', text: 'this → ' },
            { type: 'session', id: 'aaa', title: 'Peer A' },
            { type: 'text', text: ', that → ' },
            { type: 'session', id: 'bbb', title: 'Peer B' },
        ]
        expect(serializeComposerSegments(segments)).toBe(
            'this → [Peer A](/sessions/aaa), that → [Peer B](/sessions/bbb)'
        )
    })

    it('escapes brackets in titles', () => {
        const segments: ComposerSegment[] = [
            { type: 'session', id: 'x', title: 'foo [bar]' },
        ]
        expect(serializeComposerSegments(segments)).toBe('[foo \\[bar\\]](/sessions/x)')
    })

    it('puts the full session UUID in the agent prompt wire (not title alone)', () => {
        // Chip UI shows "@hub runner version governance"; send must expand to
        // markdown with the real session id so CLI/agents can resolve it.
        const sessionId = '7d55ed21-8a9f-4309-b4f8-30069df36b4b'
        const title = 'hub runner version governance'
        const wire = serializeComposerSegments([
            { type: 'text', text: 'see ' },
            { type: 'session', id: sessionId, title },
            { type: 'text', text: ' please' },
        ])
        expect(wire).toBe(
            `see [${title}](/sessions/${sessionId}) please`
        )
        expect(wire).toContain(sessionId)
        expect(wire).not.toBe(title)
        expect(wire).not.toMatch(new RegExp(`^@?${title}$`))
    })

    it('skips session atoms with empty id (never title-only wire)', () => {
        expect(serializeComposerSegments([
            { type: 'text', text: 'before ' },
            { type: 'session', id: '  ', title: 'orphan title' },
            { type: 'text', text: ' after' },
        ])).toBe('before  after')
    })

    it('keeps the 120 UTF-16-unit mention title limit without splitting an emoji', () => {
        const title = `${'a'.repeat(119)}😀x`
        const expectedTitle = 'a'.repeat(119)
        expect(serializeComposerSegments([
            { type: 'session', id: 'emoji-session', title },
        ])).toBe(`[${expectedTitle}](/sessions/emoji-session)`)

        const fittingTitle = `${'a'.repeat(118)}😀x`
        expect(serializeComposerSegments([
            { type: 'session', id: 'emoji-session', title: fittingTitle },
        ])).toBe(`[${'a'.repeat(118)}😀](/sessions/emoji-session)`)
    })
})

describe('parseComposerSegments', () => {
    it('round-trips multi-mention messages', () => {
        const source = 'this → [Peer A](/sessions/aaa), that → [Peer B](/sessions/bbb)'
        expect(serializeComposerSegments(parseComposerSegments(source))).toBe(source)
    })

    it('treats plain prose as a single text segment', () => {
        expect(parseComposerSegments('hello @world')).toEqual([
            { type: 'text', text: 'hello @world' },
        ])
    })

    it('parses BASE_URL-prefixed session paths', () => {
        expect(parseComposerSegments('[T](./app/sessions/abc)')).toEqual([
            { type: 'session', id: 'abc', title: 'T' },
        ])
    })
})

describe('insertSessionMentionInComposerSegments', () => {
    it('replaces active @query with a session atom at the caret', () => {
        const segments: ComposerSegment[] = [
            { type: 'text', text: 'see @pee for context' },
        ]
        // caret after "@pee"
        const result = insertSessionMentionInComposerSegments(
            segments,
            { start: 8, end: 8 },
            { id: 'peer-1', title: 'Peer #1' },
            ['@', '/', '$']
        )
        expect(serializeComposerSegments(result.segments)).toBe(
            'see [Peer #1](/sessions/peer-1) for context'
        )
        // caret after the mention (+ trailing space)
        expect(result.selection.start).toBeGreaterThan(4)
    })

    it('expands @ pick to markdown with full session id for the agent prompt', () => {
        const sessionId = '7d55ed21-8a9f-4309-b4f8-30069df36b4b'
        const title = 'hub runner version governance'
        const result = insertSessionMentionInComposerSegments(
            [{ type: 'text', text: 'ref @hub' }],
            { start: 8, end: 8 },
            { id: sessionId, title },
            ['@']
        )
        const wire = serializeComposerSegments(result.segments)
        expect(wire).toBe(`ref [${title}](/sessions/${sessionId}) `)
        expect(wire.includes(sessionId)).toBe(true)
        // Must not be chip-visible title alone
        expect(wire.includes(`@${title}`)).toBe(false)
    })

    it('supports mid-message second mention', () => {
        const segments = parseComposerSegments('A [Peer A](/sessions/aaa) then @b')
        const caret = mirrorComposerSegments(segments).length
        const result = insertSessionMentionInComposerSegments(
            segments,
            { start: caret, end: caret },
            { id: 'bbb', title: 'Peer B' },
            ['@']
        )
        expect(serializeComposerSegments(result.segments)).toBe(
            'A [Peer A](/sessions/aaa) then [Peer B](/sessions/bbb) '
        )
    })
})

describe('insertPlainTextInComposerSegments', () => {
    it('keeps existing session atoms when inserting a slash command', () => {
        const segments = parseComposerSegments('ref [Peer A](/sessions/aaa) /hel')
        const caret = mirrorComposerSegments(segments).length
        const result = insertPlainTextInComposerSegments(
            segments,
            { start: caret, end: caret },
            '/help',
            ['@', '/', '$']
        )
        expect(serializeComposerSegments(result.segments)).toBe(
            'ref [Peer A](/sessions/aaa) /help '
        )
    })

    it('paste/drop path does not append trailing space', () => {
        const empty = insertPlainTextInComposerSegments(
            [],
            { start: 0, end: 0 },
            'pasted',
            [],
            false
        )
        expect(serializeComposerSegments(empty.segments)).toBe('pasted')

        const mid = insertPlainTextInComposerSegments(
            [{ type: 'text', text: 'abcd' }],
            { start: 2, end: 2 },
            'X',
            [],
            false
        )
        expect(serializeComposerSegments(mid.segments)).toBe('abXcd')

        const multi = insertPlainTextInComposerSegments(
            [],
            { start: 0, end: 0 },
            'l1\nl2',
            [],
            false
        )
        expect(serializeComposerSegments(multi.segments)).toBe('l1\nl2')
    })
})

describe('skill completion in both composers', () => {
    const prefixes = ['@', '/', '$']

    function complete(draft: string, caret: number, suggestion: string, skillNames?: readonly string[]) {
        const selection = { start: caret, end: caret }
        const plain = applySuggestion(draft, selection, suggestion, prefixes, true, skillNames)
        const rich = insertPlainTextInComposerSegments(parseComposerSegments(draft), selection, suggestion, prefixes, true, skillNames)
        expect(serializeComposerSegments(rich.segments)).toBe(plain.text)
        expect(rich.selection).toEqual({ start: plain.cursorPosition, end: plain.cursorPosition })
        return plain
    }

    it.each([' ', '\t', '\u00a0'])('keeps prose through two consecutive completions before %j', (separator) => {
        const suffix = `${separator}then keep this text`
        const first = complete(`Use $rev${suffix}`, 'Use $re'.length, '$review')
        const before = first.text.slice(0, first.cursorPosition)
        const after = first.text.slice(first.cursorPosition)
        const prose = `${before}it`
        expect(findActiveWord(prose + after, { start: prose.length, end: prose.length }, prefixes)).toBeUndefined()
        const secondQuery = `${prose} $li`
        const second = complete(secondQuery + after, secondQuery.length, '$list')
        expect(second.text).toBe(`Use $review it $list ${suffix}`)
        expect(second.cursorPosition).toBe('Use $review it $list '.length)
    })

    it.each(['，继续修复', '。继续修复', '、继续修复', '！继续修复', '：继续修复'])('preserves a suffix starting with %s', (suffix) => {
        expect(complete(`$rev${suffix}`, '$rev'.length, '$review')).toEqual({
            text: `$review ${suffix}`,
            cursorPosition: '$review '.length,
        })
    })

    it.each([' ', '\t', '\u00a0'])('reuses %j at the end without growing the draft', (separator) => {
        const expected = `$review${separator}`
        expect(complete(`$rev${separator}`, '$rev'.length, '$review')).toEqual({
            text: expected,
            cursorPosition: expected.length,
        })
    })

    it('does not keep adding spaces when the suffix is already separated', () => {
        expect(complete('$rev  keep this text', '$rev'.length, '$review')).toEqual({
            text: '$review  keep this text',
            cursorPosition: '$review '.length,
        })
    })

    it('leaves the caret on the skill line before a Unicode line break', () => {
        expect(complete('$rev\u2028next line', '$rev'.length, '$review')).toEqual({
            text: '$review \u2028next line',
            cursorPosition: '$review '.length,
        })
    })

    it('completes the second adjacent skill without changing the first', () => {
        expect(complete('$rev$li', '$rev$li'.length, '$list')).toEqual({
            text: '$rev$list ',
            cursorPosition: '$rev$list '.length,
        })
    })

    it.each(['—', '.', '，'])('replaces a matching skill name containing %s before a distinct suffix', (punctuation) => {
        const name = `$review${punctuation}docs`
        const suffix = '，继续修复'
        expect(complete(name.toUpperCase() + suffix, '$review'.length, name)).toEqual({
            text: `${name} ${suffix}`,
            cursorPosition: name.length + 1,
        })
    })

    it('preserves an unmatched suffix even when it starts like the selected name', () => {
        expect(complete('$review—docsLater', '$review'.length, '$review—docs')).toEqual({
            text: '$review—docs —docsLater',
            cursorPosition: '$review—docs '.length,
        })
    })

    it.each(['$review', '$review—d'])('replaces a partial punctuated name with the caret after %s', (query) => {
        const draft = '$review—doc，继续修复'
        expect(complete(draft, query.length, '$review—docs', ['review—docs'])).toEqual({
            text: '$review—docs ，继续修复',
            cursorPosition: '$review—docs '.length,
        })
    })

    it('does not absorb a prose dash with no matching name text after it', () => {
        expect(complete('$review— continue', '$review'.length, '$review—docs')).toEqual({
            text: '$review—docs — continue',
            cursorPosition: '$review—docs '.length,
        })
    })

    it.each([['(', ')'], ['<', '>'], ['［', '］']])('preserves prose inside %s%s when a partial skill name overlaps it', (opening, closing) => {
        const suggestion = `$review${opening}quick${closing}`
        const note = `${opening}quick check${closing}`
        expect(complete(`Use $review${note}`, 'Use $review'.length, suggestion)).toEqual({
            text: `Use ${suggestion} ${note}`,
            cursorPosition: `Use ${suggestion} `.length,
        })
    })

    it('does not replace unrelated text after the caret and a skill-name separator', () => {
        expect(complete('Use $review.unrelated prose', 'Use $review.'.length, '$review.docs', ['review.docs'])).toEqual({
            text: 'Use $review.docs unrelated prose',
            cursorPosition: 'Use $review.docs '.length,
        })
    })

    it.each([' step', ', check the logs', ''])('preserves a partial dotted suffix before %j', (suffix) => {
        expect(complete(`Use $review.Next${suffix}`, 'Use $review'.length, '$review.nextjs')).toEqual({
            text: `Use $review.nextjs .Next${suffix}`,
            cursorPosition: 'Use $review.nextjs '.length,
        })
    })

    it.each([['dcos', 'd'], ['d0cs', 'd'], ['doocs', 'do'], ['dos', 'do']])('corrects %s within a punctuated skill being edited', (typed, query) => {
        expect(complete(`Use $review—${typed} before deploy`, `Use $review—${query}`.length, '$review—docs', ['review—docs'])).toEqual({
            text: 'Use $review—docs  before deploy',
            cursorPosition: 'Use $review—docs '.length,
        })
    })

    it.each([['.Next', 'review.next'], ['，继续', 'review，继续']])('retains %s when accepting a different skill before the punctuation', (suffix, name) => {
        for (const caret of ['Use $rev'.length, 'Use $review'.length]) {
            expect(complete(`Use $review${suffix} step`, caret, '$review', ['review', name])).toEqual({
                text: `Use $review ${suffix} step`,
                cursorPosition: 'Use $review '.length,
            })
        }
    })

    it.each(['.Next', '，继续', '(quick)'])('preserves %s after an unread em-dash qualifier', (suffix) => {
        const skill = 'review—docs'
        expect(complete(`Use $${skill}${suffix} step`, 'Use $review'.length, `$${skill}`, [`${skill}${suffix.toLowerCase()}`, skill])).toEqual({
            text: `Use $${skill} ${suffix} step`,
            cursorPosition: `Use $${skill} `.length,
        })
    })

    it('can replace a dotted name when the caret is already inside it', () => {
        expect(complete('Use $review.next before deploy', 'Use $review.n'.length, '$review', ['review', 'review.next'])).toEqual({
            text: 'Use $review  before deploy',
            cursorPosition: 'Use $review '.length,
        })
    })

    it.each([['(', ')'], ['<', '>'], ['［', '］']])('preserves a complete %s%s note when accepting the shorter skill', (opening, closing) => {
        const note = `${opening}quick${closing}`
        expect(complete(`Use $review${note} before deploy`, 'Use $review'.length, '$review', ['review', `review${note}`])).toEqual({
            text: `Use $review ${note} before deploy`,
            cursorPosition: 'Use $review '.length,
        })
    })

    it('can replace a bracketed name when the caret is already inside it', () => {
        expect(complete('Use $review(quick) before deploy', 'Use $review(q'.length, '$review', ['review', 'review(quick)'])).toEqual({
            text: 'Use $review  before deploy',
            cursorPosition: 'Use $review '.length,
        })
    })

    it('does not consume a different catalogued name after a bare period', () => {
        expect(complete('Use $review.Next step', 'Use $review.'.length, '$review.docs', ['review.next', 'review.docs'])).toEqual({
            text: 'Use $review.docs Next step',
            cursorPosition: 'Use $review.docs '.length,
        })
    })

    it('can reselect an exact catalogued name after a bare period', () => {
        expect(complete('Use $review.next step', 'Use $review.'.length, '$review.next', ['review.next', 'review.docs'])).toEqual({
            text: 'Use $review.next  step',
            cursorPosition: 'Use $review.next '.length,
        })
    })

    it.each(['.', '—'])('preserves a partially matching suffix after a bare %s', (separator) => {
        const query = `Use $review${separator}`
        const suggestion = `$review${separator}nextjs`
        expect(complete(`${query}Next step`, query.length, suggestion, [`review${separator}next`, suggestion.slice(1)])).toEqual({
            text: `Use ${suggestion} Next step`,
            cursorPosition: `Use ${suggestion} `.length,
        })
    })

    it('does not correct text to the right of a bare punctuation separator', () => {
        expect(complete('Use $review—d0cs before deploy', 'Use $review—'.length, '$review—docs', ['review—docs'])).toEqual({
            text: 'Use $review—docs d0cs before deploy',
            cursorPosition: 'Use $review—docs '.length,
        })
    })

    it('completes a skill immediately after a catalogued punctuated skill', () => {
        expect(complete('$review—docs$li', '$review—docs$li'.length, '$list', ['review—docs', 'list'])).toEqual({
            text: '$review—docs$list ',
            cursorPosition: '$review—docs$list '.length,
        })
    })

    it.each(['$review', '$review—d'])('replaces the longest complete catalogued reference after %s', (query) => {
        expect(complete('Use $review—docs—v2 before deploy', `Use ${query}`.length, '$review—docs', ['review—docs', 'review—docs—v2'])).toEqual({
            text: 'Use $review—docs  before deploy',
            cursorPosition: 'Use $review—docs '.length,
        })
    })

    it.each(['，', '、', '！', ','])('retains prose after %s when it only begins like a skill name', (separator) => {
        const note = `${separator}继续。`
        const name = `review${separator}继续修复`
        expect(complete(`Use $review${note}`, 'Use $review'.length, `$${name}`, [name])).toEqual({
            text: `Use $${name} ${note}`,
            cursorPosition: `Use $${name} `.length,
        })
    })

    it('does not consume an unknown suffix after a complete short skill', () => {
        expect(complete('Use $review—docs—other before deploy', 'Use $review'.length, '$review—docs', ['review—docs', 'review—docs—v2'])).toEqual({
            text: 'Use $review—docs —other before deploy',
            cursorPosition: 'Use $review—docs '.length,
        })
    })

    it('completes an explicitly typed multiword name without trimming following prose', () => {
        expect(complete('$release can please', '$release ca'.length, '$release candidate', ['release candidate'])).toEqual({
            text: '$release candidate  please',
            cursorPosition: '$release candidate '.length,
        })
    })
})

describe('findActiveWord with mention mirror atoms', () => {
    it('treats U+FFFC as a word boundary so @ after a mention still triggers', () => {
        const mirror = `${COMPOSER_MENTION_MIRROR_CHAR}@pee`
        const active = findActiveWord(mirror, { start: mirror.length, end: mirror.length }, ['@'])
        expect(active?.activeWord).toBe('@pee')
        expect(active?.offset).toBe(1)
    })
})

describe('isRichComposerMentionsEnabled', () => {
    const originalSearch = window.location.search

    afterEach(() => {
        window.localStorage.removeItem('hapi.composer.richMentions')
        window.history.replaceState({}, '', `${window.location.pathname}${originalSearch}`)
    })

    it('defaults to ON', () => {
        window.localStorage.removeItem('hapi.composer.richMentions')
        window.history.replaceState({}, '', window.location.pathname)
        expect(isRichComposerMentionsEnabled()).toBe(true)
    })

    it('kills via localStorage=0', () => {
        window.localStorage.setItem('hapi.composer.richMentions', '0')
        expect(isRichComposerMentionsEnabled()).toBe(false)
    })

    it('kills via ?richMentions=0 (not =1 force-on)', () => {
        window.history.replaceState({}, '', `${window.location.pathname}?richMentions=0`)
        expect(isRichComposerMentionsEnabled()).toBe(false)
        window.history.replaceState({}, '', `${window.location.pathname}?richMentions=1`)
        expect(isRichComposerMentionsEnabled()).toBe(true)
    })
})

describe('resolveComposerPlaceholderKey', () => {
    it('prefers continue hint over mention copy', () => {
        expect(resolveComposerPlaceholderKey({
            richMentionsEnabled: true,
            showContinueHint: true,
        })).toBe('misc.typeMessage')
    })

    it('uses mention-aware placeholder when rich composer is on', () => {
        expect(resolveComposerPlaceholderKey({
            richMentionsEnabled: true,
            showContinueHint: false,
        })).toBe('misc.typeAMessageWithMentions')
    })

    it('keeps generic placeholder when rich composer is killed', () => {
        expect(resolveComposerPlaceholderKey({
            richMentionsEnabled: false,
            showContinueHint: false,
        })).toBe('misc.typeAMessage')
    })
})

describe('serializeComposerSelection', () => {
    it('emits wire markdown with session ids for a chip selection', () => {
        const segments = parseComposerSegments('see [Peer A](/sessions/aaa) please')
        // mirror: "see \uFFFC please" — select the atom only
        const start = 'see '.length
        const end = start + 1
        expect(serializeComposerSelection(segments, { start, end })).toBe(
            '[Peer A](/sessions/aaa)'
        )
    })

    it('returns null for a caret (empty selection)', () => {
        const segments: ComposerSegment[] = [{ type: 'text', text: 'abc' }]
        expect(serializeComposerSelection(segments, { start: 1, end: 1 })).toBeNull()
    })

})

describe('insertSegmentsInComposerSegments', () => {
    it('paste of wire markdown restores session atoms (not title-only text)', () => {
        const segments: ComposerSegment[] = [{ type: 'text', text: 'before ' }]
        const pasted = parseComposerSegments('[Peer A](/sessions/aaa) after')
        const result = insertSegmentsInComposerSegments(
            segments,
            { start: 'before '.length, end: 'before '.length },
            pasted,
        )
        expect(serializeComposerSegments(result.segments)).toBe(
            'before [Peer A](/sessions/aaa) after'
        )
    })
})

describe('deleteBackwardInComposerSegments', () => {
    it('deletes a whole session token when caret is immediately after it', () => {
        const segments = parseComposerSegments('hi [Peer A](/sessions/aaa) x')
        // mirror: "hi \uFFFC x" — caret after mention
        const afterMention = 'hi '.length + 1
        const result = deleteBackwardInComposerSegments(segments, {
            start: afterMention,
            end: afterMention,
        })
        expect(serializeComposerSegments(result.segments)).toBe('hi  x')
    })

    it('deletes one character in text when not against a mention', () => {
        const segments: ComposerSegment[] = [{ type: 'text', text: 'abc' }]
        const result = deleteBackwardInComposerSegments(segments, { start: 3, end: 3 })
        expect(result.segments).toEqual([{ type: 'text', text: 'ab' }])
    })
})
