import { describe, expect, it } from 'bun:test'
import type { ExternalRef } from '@hapi/protocol/types'
import {
    collectBlockerProbeText,
    isClippedNotifyNote,
    isCompleteSingleDependencyWait,
    parseBlockerReferences,
    selectAutoClearableBlockerReferences,
    type BlockerReference,
    type GithubBlockerReference
} from './blockerReference'

function githubPr(repo: string, number: number, url?: string): ExternalRef {
    return {
        kind: 'github_pr',
        repo,
        number,
        url: url ?? `https://github.com/${repo}/pull/${number}`,
        role: 'primary'
    }
}

function keysOf(refs: BlockerReference[]): string[] {
    return refs.map((ref) => {
        if (ref.kind === 'github') {
            return `${ref.owner}/${ref.repo}#${ref.number}`
        }
        if (ref.kind === 'unresolved') {
            return `unresolved:#${ref.number}`
        }
        return `session:${ref.sessionId}`
    }).sort()
}

describe('parseBlockerReferences — real AGENT_NOTIFY_SUMMARY prose', () => {
    it('extracts a fully-qualified upstream PR from census-shaped note text', () => {
        // cursor inline model-error detect — blocked on tiann/hapi#987
        const note = 'Waiting on upstream PR tiann/hapi#987 (Lane A, maintainer-only merge)'
        // Parser still extracts the cite; auto-clear requires a stricter
        // complete-match annotation whitelist (see selectAutoClearable*).
        expect(keysOf(parseBlockerReferences(note))).toEqual(['tiann/hapi#987'])
    })

    it('extracts a fork PR shorthand from census-shaped note text', () => {
        // Peer #308 MCP alwaysLoad meta — blocked on heavygee/hapi#309
        const note = 'blocked on PR heavygee/hapi#309'
        expect(keysOf(parseBlockerReferences(note))).toEqual(['heavygee/hapi#309'])
    })

    it('extracts a github.com pull URL', () => {
        const note = 'Blocked until https://github.com/tiann/hapi/pull/987 merges'
        expect(keysOf(parseBlockerReferences(note))).toEqual(['tiann/hapi#987'])
    })

    it('extracts a github.com issues URL', () => {
        const note = 'Waiting on https://github.com/tiann/hapi/issues/1996'
        expect(keysOf(parseBlockerReferences(note))).toEqual(['tiann/hapi#1996'])
    })

    it('extracts a /sessions/<uuid> peer dependency', () => {
        const note = 'Blocked on peer /sessions/96f67085-aaaa-4bbb-8ccc-ddddeeeeffff finishing the rebase'
        expect(keysOf(parseBlockerReferences(note))).toEqual([
            'session:96f67085-aaaa-4bbb-8ccc-ddddeeeeffff'
        ])
    })

    it('extracts a bare UUID only when session/peer cue surrounds it', () => {
        const uuid = '5d5d200a-1111-4222-8333-444455556666'
        expect(keysOf(parseBlockerReferences(`waiting on session ${uuid}`))).toEqual([
            `session:${uuid}`
        ])
        // Commit-ish UUID with no session cue must fail closed
        expect(keysOf(parseBlockerReferences(`rebased onto ${uuid} and still stuck`))).toEqual([])
    })

    it('drops a self-session id', () => {
        const self = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
        const note = `Blocked on /sessions/${self} somehow`
        expect(parseBlockerReferences(note, { selfSessionId: self })).toEqual([])
    })
})

describe('parseBlockerReferences — fail closed on lossy prose', () => {
    it('keeps an unqualified bare #N in a wait clause as unresolved (the #192 mis-cite case)', () => {
        // 8e8f4e6e spawn-peer remit — mis-cited as "#192" when the real PR was #1922
        const note = 'Waiting for #192 to land before continuing'
        const refs = parseBlockerReferences(note)
        expect(refs).toHaveLength(1)
        expect(refs[0]).toMatchObject({ kind: 'unresolved', number: 192 })
        expect(parseBlockerReferences(note, { externalRefs: [] })[0]).toMatchObject({
            kind: 'unresolved',
            number: 192
        })
    })

    it('keeps a non-matching bare #N as unresolved rather than guessing a linked PR', () => {
        const note = 'Waiting for #192 to merge'
        const linked = [
            githubPr('heavygee/hapi', 1922),
            githubPr('tiann/hapi', 987, 'https://github.com/tiann/hapi/pull/987')
        ]
        // #192 matches neither linked number → unresolved condition (not a silent drop)
        expect(parseBlockerReferences(note, { externalRefs: linked })[0]).toMatchObject({
            kind: 'unresolved',
            number: 192
        })
    })

    it('qualifies a bare PR #N only when exactly one linked externalRef shares the number', () => {
        const note = 'blocked on PR #309'
        const refs = [githubPr('heavygee/hapi', 309)]
        expect(keysOf(parseBlockerReferences(note, { externalRefs: refs }))).toEqual([
            'heavygee/hapi#309'
        ])
    })

    it('qualifies unprefixed bare #N after whitespace when exactly one linked ref matches', () => {
        const note = 'Waiting on #42'
        const refs = [githubPr('acme/app', 42)]
        expect(keysOf(parseBlockerReferences(note, { externalRefs: refs }))).toEqual([
            'acme/app#42'
        ])
        expect(parseBlockerReferences(note, { externalRefs: refs })[0]).toMatchObject({
            kind: 'github',
            requiresPullRequest: true
        })
    })

    it('marks linked-PR bare #N waits as requiring pull_request metadata (#2967)', () => {
        const note = 'Waiting on #42'
        const refs = parseBlockerReferences(note, {
            externalRefs: [githubPr('acme/app', 42)]
        })
        expect(refs[0]).toMatchObject({
            kind: 'github',
            number: 42,
            requiresPullRequest: true
        })
        expect(selectAutoClearableBlockerReferences(note, {
            externalRefs: [githubPr('acme/app', 42)]
        })[0]).toMatchObject({ requiresPullRequest: true })
    })

    it('does not qualify a bare #N when two linked refs share the same number on different repos', () => {
        const note = 'Waiting on #42'
        const refs = [
            githubPr('acme/one', 42),
            githubPr('acme/two', 42)
        ]
        expect(parseBlockerReferences(note, { externalRefs: refs })[0]).toMatchObject({
            kind: 'unresolved',
            number: 42
        })
    })

    it('marks a stated merge condition on the GitHub reference', () => {
        const refs = parseBlockerReferences(
            'Blocked until https://github.com/acme/app/pull/42 merges'
        )
        expect(refs).toHaveLength(1)
        expect(refs[0]).toMatchObject({
            kind: 'github',
            owner: 'acme',
            repo: 'app',
            number: 42,
            requiresMerge: true
        })
    })

    it('marks requiresMerge for prefix Waiting to land owner/repo#N', () => {
        // Bot Major: suffix "to land" already required merge; prefix must too.
        const refs = parseBlockerReferences('Waiting to land acme/app#42')
        expect(refs[0]).toMatchObject({
            kind: 'github',
            number: 42,
            requiresMerge: true,
            requiresPullRequest: true
        })
    })

    it('marks requiresMerge for prefix Depends on … merge owner/repo#N (#2967)', () => {
        // Round-14 prefix finishing was unverifiable; prefix merge must still
        // require merged_at — close≠merged for "Depends on … merge …".
        const refs = parseBlockerReferences('Depends on upstream PR merge acme/app#42')
        expect(refs[0]).toMatchObject({
            kind: 'github',
            number: 42,
            requiresMerge: true,
            requiresPullRequest: true
        })
        expect(selectAutoClearableBlockerReferences(
            'Depends on upstream PR merge acme/app#42'
        )[0]).toMatchObject({ requiresMerge: true })
    })

    it('marks requiresMerge across prefix wait-cues and merge/land gerunds (#2966)', () => {
        // Dimension check: prefix merge is not "depends on"-only. Wait cues are
        // until|when|after|once|waiting|blocked|depends on; verb position may
        // be before (prefix) or after (suffix). Gerunds count as merge/land.
        for (const note of [
            'Blocked until acme/app#42 merges',
            'Blocked until merge of acme/app#42',
            'Blocked on merge of acme/app#42',
            'Blocked on landing acme/app#42',
            'Waiting for landing of acme/app#42',
            'Waiting for the merge of acme/app#42',
            'Depends on the merge of acme/app#42',
            'Until merge of acme/app#42'
        ]) {
            const refs = parseBlockerReferences(note)
            expect(refs[0]).toMatchObject({
                kind: 'github',
                number: 42,
                requiresMerge: true
            })
        }
        // Complete-match scaffolding must admit the same gerunds (#2967).
        expect(selectAutoClearableBlockerReferences(
            'Blocked on landing acme/app#42'
        )[0]).toMatchObject({ kind: 'github', requiresMerge: true })
    })

    it('marks merge requirements stated after the reference (must be merged)', () => {
        const refs = parseBlockerReferences('acme/app#42 must be merged before rollout')
        expect(refs).toHaveLength(1)
        expect(refs[0]).toMatchObject({
            kind: 'github',
            number: 42,
            requiresMerge: true
        })
    })

    it('ignores a contextual GitHub cite that is not the wait condition', () => {
        expect(parseBlockerReferences(
            'Need operator approval before rollout. Context in acme/app#42.'
        )).toEqual([])
    })

    it('ignores a contextual peer path that is not the wait condition', () => {
        const peerId = '96f67085-aaaa-4bbb-8ccc-ddddeeeeffff'
        expect(parseBlockerReferences(
            `Need operator approval before rollout. Context in /sessions/${peerId}.`
        )).toEqual([])
    })

    it('keeps an unqualified bare number inside a wait clause as unresolved', () => {
        const refs = parseBlockerReferences('Waiting on acme/app#42 and #43')
        expect(refs.some((ref) => ref.kind === 'github' && ref.number === 42)).toBe(true)
        expect(refs.some((ref) => ref.kind === 'unresolved' && ref.number === 43)).toBe(true)
    })

    it('binds merge cues to their own clause in a compound wait', () => {
        const refs = parseBlockerReferences(
            'Waiting for acme/app#42 to close and acme/app#43 to merge'
        )
        const fortyTwo = refs.find((ref) => ref.kind === 'github' && ref.number === 42)
        const fortyThree = refs.find((ref) => ref.kind === 'github' && ref.number === 43)
        expect(fortyTwo).toMatchObject({ requiresMerge: undefined })
        expect(fortyThree).toMatchObject({ requiresMerge: true })
    })

    it('routes unclassified predicate residue to unverifiable; bare cites stay clearable (#2966)', () => {
        // Bare cite — no predicate residue — keeps clear-on-close.
        expect(parseBlockerReferences('Waiting on acme/app#42')[0]).toMatchObject({
            kind: 'github',
            number: 42,
            requiresMerge: undefined
        })
        expect(selectAutoClearableBlockerReferences('Waiting on acme/app#42')[0]).toMatchObject({
            kind: 'github',
            requiresMerge: undefined
        })
        // Bare-cite noise must not collapse into unverifiable — including
        // VS16 / ZWJ emoji that leave only invisible marks under a P/S/Z strip.
        for (const note of [
            'Waiting on acme/app#42.',
            'Waiting on acme/app#42,',
            'Waiting on acme/app#42!',
            'Waiting on acme/app#42 please',
            'Waiting on acme/app#42 thanks',
            'Waiting on acme/app#42 🙏',
            'Waiting on acme/app#42 ❤️',
            'Waiting on acme/app#42 👨‍👩‍👧',
            'Waiting on acme/app#42  ',
            'Waiting on acme/app#42\n'
        ]) {
            expect(selectAutoClearableBlockerReferences(note)[0]).toMatchObject({
                kind: 'github',
                number: 42,
                requiresMerge: undefined
            })
        }
        // Predicate present but unclassified — fourth state, not "nothing".
        for (const note of [
            'Waiting until acme/app#42 ships',
            'Blocked until acme/app#42 hits main',
            'Waiting for acme/app#42 to go in',
            // Mixed-language: English wait-cue + CJK predicate must not erase
            // to a bare cite and clear on closed-unmerged.
            'Waiting on acme/app#42 需要合并后',
            'Waiting on acme/app#42 マージ後'
        ]) {
            expect(parseBlockerReferences(note)).toEqual([
                expect.objectContaining({
                    kind: 'unresolved',
                    reason: 'unverifiable_condition',
                    number: 42
                })
            ])
            expect(selectAutoClearableBlockerReferences(note)).toEqual([])
        }
        // Explicit close still clears without merge evidence.
        expect(parseBlockerReferences('Waiting for acme/app#42 to close')[0]).toMatchObject({
            kind: 'github',
            requiresMerge: undefined
        })
    })

    it('treats finish/complete/done GitHub waits as unverifiable (#2967)', () => {
        for (const note of [
            'Waiting for acme/app#42 to complete',
            'Waiting for PR acme/app#42 to finish',
            'Blocked until acme/app#42 is done',
            'Depends on finishing acme/app#42'
        ]) {
            const refs = parseBlockerReferences(note)
            expect(refs).toEqual([
                expect.objectContaining({
                    kind: 'unresolved',
                    reason: 'unverifiable_condition',
                    number: 42
                })
            ])
            expect(selectAutoClearableBlockerReferences(note)).toEqual([])
        }
    })

    it('still clears merge waits when finish appears only as a peer cue elsewhere', () => {
        const refs = parseBlockerReferences('Waiting for acme/app#42 to merge')
        expect(refs[0]).toMatchObject({
            kind: 'github',
            number: 42,
            requiresMerge: true
        })
    })

    it('applies a shared trailing merge predicate to every item in the list', () => {
        const refs = parseBlockerReferences(
            'Waiting for acme/app#42 and acme/app#43 to merge'
        )
        expect(refs.filter((ref) => ref.kind === 'github')).toHaveLength(2)
        expect(refs.every((ref) => ref.kind === 'github' && ref.requiresMerge === true)).toBe(true)
    })

    it('applies a shared merge predicate across comma-separated cite lists', () => {
        const refs = parseBlockerReferences(
            'Waiting for acme/app#42, acme/app#43, and acme/app#44 to merge'
        )
        const github = refs.filter((ref) => ref.kind === 'github')
        expect(github).toHaveLength(3)
        expect(github.every((ref) => ref.kind === 'github' && ref.requiresMerge === true)).toBe(true)
    })

    it('keeps operator sign-off as an unresolved sibling of a GitHub wait', () => {
        const refs = parseBlockerReferences(
            'Waiting on acme/app#42 and operator sign-off'
        )
        expect(refs.some((ref) => ref.kind === 'github' && ref.number === 42)).toBe(true)
        expect(refs.some((ref) =>
            ref.kind === 'unresolved' && ref.reason === 'unverifiable_condition'
        )).toBe(true)
    })

    it('keeps possessive operator sign-off as unresolved in a compound wait', () => {
        const refs = parseBlockerReferences(
            "Waiting on acme/app#42 and the operator's sign-off"
        )
        expect(refs.some((ref) => ref.kind === 'github' && ref.number === 42)).toBe(true)
        expect(refs.some((ref) =>
            ref.kind === 'unresolved' && ref.reason === 'unverifiable_condition'
        )).toBe(true)
    })

    it('applies shared merge to prefixed PR # cites in a linked list', () => {
        const refs = parseBlockerReferences(
            'Waiting for PR #42 and PR #43 to merge',
            {
                externalRefs: [
                    githubPr('acme/app', 42),
                    { ...githubPr('acme/app', 43), role: 'secondary' }
                ]
            }
        )
        const github = refs.filter((ref) => ref.kind === 'github')
        expect(github).toHaveLength(2)
        expect(github.every((ref) => ref.kind === 'github' && ref.requiresMerge === true)).toBe(true)
    })

    it('does not treat operator-approval waits as GitHub dependencies', () => {
        expect(parseBlockerReferences(
            'Waiting for operator approval on acme/app#42'
        )).toEqual([])
    })

    it('keeps unsupported-host PR URLs in a wait clause as unresolved', () => {
        const refs = parseBlockerReferences(
            'Waiting on acme/app#42 and https://github.example/acme/app/pull/43'
        )
        expect(refs.some((ref) => ref.kind === 'github' && ref.number === 42)).toBe(true)
        expect(refs.some((ref) =>
            ref.kind === 'unresolved'
            && ref.reason === 'unsupported_host'
            && ref.number === 43
        )).toBe(true)
    })

    it('keeps GHES / non-github.com URLs as unresolved (Variant A host scope)', () => {
        const note = 'Blocked on https://lhs.ghe.com/lockhouse/infra/pull/491'
        expect(parseBlockerReferences(note)[0]).toMatchObject({
            kind: 'unresolved',
            reason: 'unsupported_host',
            number: 491
        })
    })

    it('ignores operator-action prose with no resolvable reference', () => {
        const note = 'needs operator to run opunlock and confirm the CTO checkboxes'
        expect(parseBlockerReferences(note)).toEqual([])
    })

    it('does not treat a fully-qualified owner/repo#N as a bare number needing externalRefs', () => {
        const note = 'Waiting on tiann/hapi#987'
        // No externalRefs required
        expect(keysOf(parseBlockerReferences(note))).toEqual(['tiann/hapi#987'])
    })

    it('dedupes the same PR cited as URL and as owner/repo#N', () => {
        const note = 'Waiting on https://github.com/tiann/hapi/pull/987 and tiann/hapi#987'
        expect(keysOf(parseBlockerReferences(note))).toEqual(['tiann/hapi#987'])
    })
})

describe('selectAutoClearableBlockerReferences — complete-match single dependency', () => {
    it('accepts a single explicitly stated GitHub wait', () => {
        expect(keysOf(selectAutoClearableBlockerReferences(
            'Waiting on upstream PR tiann/hapi#987'
        ))).toEqual(['tiann/hapi#987'])
    })

    it('rejects any parenthetical — no annotation allowlist', () => {
        // (#N) / Lane A / bare tags all smuggled waits across rounds.
        expect(selectAutoClearableBlockerReferences(
            'Waiting on acme/app#42 (#2966)'
        )).toEqual([])
        expect(selectAutoClearableBlockerReferences(
            'Waiting for PR acme/app#42 (#2966) to merge'
        )).toEqual([])
        expect(selectAutoClearableBlockerReferences(
            'Waiting on upstream PR tiann/hapi#987 (Lane A)'
        )).toEqual([])
        expect(selectAutoClearableBlockerReferences(
            'Waiting on acme/app#42 (approval)'
        )).toEqual([])
        expect(selectAutoClearableBlockerReferences(
            'Waiting on acme/app#42 (ops flips the flag at 0600)'
        )).toEqual([])
    })

    it('rejects residual free-form conditions (smoke tests)', () => {
        expect(selectAutoClearableBlockerReferences(
            'Waiting on acme/app#42\nStaging smoke tests must also pass before rollout'
        )).toEqual([])
    })

    it('marks explicit PR waits with requiresPullRequest', () => {
        const refs = parseBlockerReferences('Waiting on PR acme/app#42')
        expect(refs[0]).toMatchObject({
            kind: 'github',
            number: 42,
            requiresPullRequest: true
        })
        const urlRefs = parseBlockerReferences(
            'Waiting on https://github.com/acme/app/pull/42'
        )
        expect(urlRefs[0]).toMatchObject({
            kind: 'github',
            requiresPullRequest: true
        })
        const inlineRefs = parseBlockerReferences('Waiting on acme/app#PR 42')
        expect(inlineRefs[0]).toMatchObject({
            kind: 'github',
            number: 42,
            requiresPullRequest: true
        })
    })

    it('rejects all peer waits from auto-clear (#2992)', () => {
        // Named work, bare path, and finish scaffolding all stay manual-ack.
        const id = '96f67085-aaaa-4bbb-8ccc-ddddeeeeffff'
        expect(selectAutoClearableBlockerReferences(
            `Blocked on peer /sessions/${id} finishing the rebase`
        )).toEqual([])
        expect(selectAutoClearableBlockerReferences(
            `Blocked on peer /sessions/${id}`
        )).toEqual([])
        expect(selectAutoClearableBlockerReferences(
            `Blocked on peer /sessions/${id} finishing`
        )).toEqual([])
    })

    it('rejects peer waits that require merge or land', () => {
        const id = '96f67085-aaaa-4bbb-8ccc-ddddeeeeffff'
        expect(selectAutoClearableBlockerReferences(
            `Waiting for peer /sessions/${id} to merge`
        )).toEqual([])
        expect(selectAutoClearableBlockerReferences(
            `Waiting for peer /sessions/${id} to land`
        )).toEqual([])
        // GitHub merge waits still clearable.
        expect(keysOf(selectAutoClearableBlockerReferences(
            'Waiting for acme/app#42 to merge'
        ))).toEqual(['acme/app#42'])
    })

    it('requires merge evidence for landed waits (#2967)', () => {
        const refs = parseBlockerReferences('Blocked until acme/app#42 landed')
        expect(refs).toHaveLength(1)
        expect(refs[0]).toMatchObject({
            kind: 'github',
            number: 42,
            requiresMerge: true
        })
        expect(keysOf(selectAutoClearableBlockerReferences(
            'Blocked until acme/app#42 landed'
        ))).toEqual(['acme/app#42'])
    })

    it('requires merge evidence for to-land waits', () => {
        const refs = parseBlockerReferences('Waiting for PR acme/app#42 to land')
        expect(refs).toHaveLength(1)
        expect(refs[0]).toMatchObject({
            kind: 'github',
            number: 42,
            requiresMerge: true
        })
    })

    it('keeps merge evidence when whitespace pads the predicate', () => {
        const padded = `Waiting for acme/app#42${' '.repeat(72)}to merge`
        const refs = parseBlockerReferences(padded)
        expect(refs[0]).toMatchObject({
            kind: 'github',
            number: 42,
            requiresMerge: true
        })
        expect(selectAutoClearableBlockerReferences(padded)).toHaveLength(1)
        expect(selectAutoClearableBlockerReferences(padded)[0]).toMatchObject({
            requiresMerge: true
        })
    })

    it('does not qualify explicit issue #N against a linked github_pr', () => {
        const refs = parseBlockerReferences('Waiting on issue #42', {
            externalRefs: [githubPr('acme/app', 42)]
        })
        expect(refs[0]).toMatchObject({
            kind: 'unresolved',
            reason: 'unqualified_bare',
            number: 42
        })
    })

    it('does not resolve bare #N when GHES and github.com both link that number', () => {
        const refs = parseBlockerReferences('Waiting on #42', {
            externalRefs: [
                githubPr('acme/app', 42, 'https://github.example.com/acme/app/pull/42'),
                githubPr('acme/app', 42, 'https://github.com/acme/app/pull/42')
            ]
        })
        expect(refs[0]).toMatchObject({
            kind: 'unresolved',
            reason: 'unqualified_bare',
            number: 42
        })
    })

    it('does not resolve bare #N against a sole GHES link', () => {
        const refs = parseBlockerReferences('Waiting on #42', {
            externalRefs: [
                githubPr('acme/app', 42, 'https://github.example.com/acme/app/pull/42')
            ]
        })
        expect(refs[0]).toMatchObject({
            kind: 'unresolved',
            reason: 'unqualified_bare',
            number: 42
        })
    })

    it('keeps owner/repo#N unresolved when a linked GHES PR shares that identity', () => {
        // Bot Major: shorthand must not assume github.com while a linked
        // enterprise forge owns the same slug#N.
        const refs = parseBlockerReferences('Waiting on acme/app#42', {
            externalRefs: [
                githubPr('acme/app', 42, 'https://github.example.com/acme/app/pull/42')
            ]
        })
        expect(refs[0]).toMatchObject({
            kind: 'unresolved',
            reason: 'unqualified_bare',
            number: 42
        })
        expect(selectAutoClearableBlockerReferences('Waiting on acme/app#42', {
            externalRefs: [
                githubPr('acme/app', 42, 'https://github.example.com/acme/app/pull/42')
            ]
        })).toEqual([])
    })

    it('still accepts an explicit github.com URL when a GHES link shares slug#N', () => {
        const refs = parseBlockerReferences(
            'Waiting on https://github.com/acme/app/pull/42',
            {
                externalRefs: [
                    githubPr('acme/app', 42, 'https://github.example.com/acme/app/pull/42')
                ]
            }
        )
        expect(refs[0]).toMatchObject({
            kind: 'github',
            owner: 'acme',
            repo: 'app',
            number: 42,
            host: 'github.com'
        })
    })

    it('rejects free-prose parentheticals even when census-shaped', () => {
        // Former census annotation — not a whitelisted shape; keep the badge.
        expect(selectAutoClearableBlockerReferences(
            'Waiting on upstream PR tiann/hapi#987 (Lane A, maintainer-only merge)'
        )).toEqual([])
    })

    it('rejects multi-dependency waits without spending parse ambiguity', () => {
        expect(selectAutoClearableBlockerReferences(
            'Waiting on acme/one#1 and acme/two#2'
        )).toEqual([])
    })

    it('rejects operator sign-off siblings', () => {
        expect(selectAutoClearableBlockerReferences(
            'Waiting on acme/app#42 and operator sign-off'
        )).toEqual([])
    })

    it('does not auto-clear a single peer path wait (#2992)', () => {
        // Peer auto-clear deferred — manual acknowledgement only until a
        // durable completion↔work link exists.
        const id = '96f67085-aaaa-4bbb-8ccc-ddddeeeeffff'
        expect(selectAutoClearableBlockerReferences(
            `Blocked on peer /sessions/${id}`
        )).toEqual([])
    })

    it('isCompleteSingleDependencyWait requires supported scaffolding', () => {
        const ref: GithubBlockerReference = {
            kind: 'github',
            owner: 'acme',
            repo: 'app',
            number: 42,
            host: 'github.com'
        }
        expect(isCompleteSingleDependencyWait('Waiting on acme/app#42', ref)).toBe(true)
        expect(isCompleteSingleDependencyWait(
            'Waiting on acme/app#42\nStaging smoke tests must also pass',
            ref
        )).toBe(false)
    })
})

describe('collectBlockerProbeText', () => {
    it('joins non-empty parts and drops blanks', () => {
        expect(collectBlockerProbeText([
            '  waiting on tiann/hapi#987  ',
            null,
            undefined,
            '',
            'also peer /sessions/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
        ])).toBe(
            'waiting on tiann/hapi#987\nalso peer /sessions/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
        )
    })
})

describe('isClippedNotifyNote', () => {
    it('detects the U+2026 ellipsis clampNotifyNote appends', () => {
        expect(isClippedNotifyNote('Waiting on acme/app#192…')).toBe(true)
        expect(isClippedNotifyNote('Waiting on acme/app#1922')).toBe(false)
        expect(isClippedNotifyNote(null)).toBe(false)
    })
})
