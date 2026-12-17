import { describe, expect, it } from 'bun:test'
import type { Session } from '../../sync/syncEngine'
import {
    normalizeSessionSearchQuery,
    scoreSessionSearchMatch,
    sessionSearchFields
} from './sessionSearchMatch'

function createSession(overrides?: Partial<Session> & { metadata?: Session['metadata'] }): Session {
    const baseMetadata = {
        path: '/tmp/project',
        host: 'localhost',
        flavor: 'codex' as const
    }
    const base: Session = {
        id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
        namespace: 'default',
        seq: 1,
        createdAt: 1,
        updatedAt: 1,
        active: true,
        activeAt: 1,
        metadata: baseMetadata,
        metadataVersion: 1,
        agentState: {
            controlledByUser: false,
            requests: {},
            completedRequests: {}
        },
        agentStateVersion: 1,
        thinking: false,
        thinkingAt: 1,
        model: 'gpt-5.4',
        modelReasoningEffort: null,
        effort: null,
        serviceTier: null,
        permissionMode: 'default',
        collaborationMode: 'default'
    }
    return {
        ...base,
        ...overrides,
        metadata: overrides?.metadata === undefined
            ? base.metadata
            : overrides.metadata === null
                ? null
                : { ...baseMetadata, ...overrides.metadata },
        agentState: overrides?.agentState === undefined ? base.agentState : overrides.agentState
    }
}

describe('sessionSearchMatch', () => {
    it('normalizes query trim + lowercase', () => {
        expect(normalizeSessionSearchQuery('  HeTzNeR  ')).toBe('hetzner')
    })

    it('matches Greek title prefixes despite final-sigma lowercasing', () => {
        // JS: 'ΚΟΣ'.toLowerCase() → 'κος' (ς); 'ΚΟΣΜΟΣ'.toLowerCase() → 'κοσμος' (σ…ς).
        // Without case-fold, includes() misses a literal prefix of the title.
        const session = createSession({
            metadata: {
                name: 'ΚΟΣΜΟΣ',
                path: '/tmp/greek',
                host: 'localhost',
                flavor: 'codex',
                codexSessionId: 'cx-greek'
            }
        })
        const q = normalizeSessionSearchQuery('ΚΟΣ')
        expect(q).toBe('κοσ')
        expect(q).not.toContain('\u03c2')
        expect(scoreSessionSearchMatch(session, q)).toBe(400)
    })

    it('scores name higher than path and agentSessionId', () => {
        const byName = createSession({
            metadata: { name: 'Arthur Scout deploy (hetzner)', path: '/tmp/x', host: 'localhost', flavor: 'cursor', cursorSessionId: 'cur-1' }
        })
        const byPath = createSession({
            id: 'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee',
            metadata: { name: 'other', path: '/home/hetzner/deploy', host: 'localhost', flavor: 'cursor', cursorSessionId: 'cur-2' }
        })
        const byAgent = createSession({
            id: 'cccccccc-bbbb-cccc-dddd-eeeeeeeeeeee',
            metadata: { name: 'other', path: '/tmp/y', host: 'localhost', flavor: 'cursor', cursorSessionId: 'hetzner-agent-id' }
        })
        const q = normalizeSessionSearchQuery('hetzner')
        expect(scoreSessionSearchMatch(byName, q)).toBeGreaterThan(scoreSessionSearchMatch(byPath, q))
        expect(scoreSessionSearchMatch(byPath, q)).toBeGreaterThan(scoreSessionSearchMatch(byAgent, q))
        expect(scoreSessionSearchMatch(byAgent, q)).toBeGreaterThan(0)
    })

    it('matches session id substring', () => {
        const session = createSession({ id: '08461427-9b0e-48c2-82cc-cbb5fad1c148' })
        expect(scoreSessionSearchMatch(session, normalizeSessionSearchQuery('08461427'))).toBeGreaterThan(0)
    })

    it('matches a titleless session via collapsed directory basename', () => {
        const session = createSession({
            id: 'basename-fallback',
            metadata: {
                path: '/work/Restore  staging',
                host: 'localhost',
                flavor: 'codex',
                codexSessionId: 'cx-basename'
            }
        })
        const fields = sessionSearchFields(session)
        expect(fields.name).toBe('')
        expect(fields.summaryText).toBe('')
        expect(fields.promptTitle).toBe('')
        expect(scoreSessionSearchMatch(session, normalizeSessionSearchQuery('Restore staging'))).toBe(400)
        // Full-path literal still scores as a path hit when the query keeps doubles.
        expect(scoreSessionSearchMatch(session, normalizeSessionSearchQuery('Restore  staging'))).toBe(400)
    })

    it('matches a stored title with repeated spaces using displayed whitespace', () => {
        const session = createSession({
            metadata: {
                name: 'Restore  staging',
                path: '/tmp/restore-staging',
                host: 'localhost',
                flavor: 'codex',
                codexSessionId: 'cx-restore'
            }
        })
        const q = normalizeSessionSearchQuery('Restore staging')
        expect(scoreSessionSearchMatch(session, q)).toBe(400)
        // Path/id comparisons stay literal — a double-spaced path query must not
        // invent a match against a single-spaced path.
        const pathOnly = createSession({
            id: 'path-literal',
            metadata: {
                name: 'other',
                path: '/tmp/Restore staging',
                host: 'localhost',
                flavor: 'codex',
                codexSessionId: 'cx-path'
            }
        })
        expect(scoreSessionSearchMatch(pathOnly, normalizeSessionSearchQuery('Restore  staging'))).toBe(0)
    })

    it('ranks an exact session id above a competing title that mentions the id', () => {
        const targetId = '08461427-9b0e-48c2-82cc-cbb5fad1c148'
        const exact = createSession({
            id: targetId,
            updatedAt: 1,
            metadata: { name: 'quiet peer', path: '/tmp/exact', host: 'localhost', flavor: 'codex', codexSessionId: 'cx-1' }
        })
        const mention = createSession({
            id: 'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee',
            updatedAt: 1000,
            metadata: {
                name: `Follow up on ${targetId}`,
                path: '/tmp/mention',
                host: 'localhost',
                flavor: 'claude',
                claudeSessionId: 'claude-1'
            }
        })
        const q = normalizeSessionSearchQuery(targetId.toUpperCase())
        expect(scoreSessionSearchMatch(exact, q)).toBe(1000)
        expect(scoreSessionSearchMatch(mention, q)).toBe(400)
        expect(scoreSessionSearchMatch(exact, q)).toBeGreaterThan(scoreSessionSearchMatch(mention, q))
    })

    it('returns 0 when nothing matches', () => {
        const session = createSession({
            metadata: { name: 'unrelated', path: '/tmp/a', host: 'localhost', flavor: 'codex', codexSessionId: 'cx-1' }
        })
        expect(scoreSessionSearchMatch(session, 'hetzner')).toBe(0)
    })

    it('matches summary.text when name is empty (generated / Claude native titles)', () => {
        const session = createSession({
            id: 'summary-only-title',
            metadata: {
                path: '/tmp/quiet-project',
                host: 'localhost',
                flavor: 'claude',
                claudeSessionId: 'claude-xyz',
                summary: { text: 'Arthur Scout deploy (hetzner)', updatedAt: 1 }
            }
        })
        const q = normalizeSessionSearchQuery('hetzner')
        expect(scoreSessionSearchMatch(session, q)).toBe(400)
        // Keyword lives only in summary.text — not path or ids.
        const fields = sessionSearchFields(session)
        expect(fields.name).toBe('')
        expect(fields.summaryText).toContain('hetzner')
        expect(fields.path.toLowerCase()).not.toContain('hetzner')
        expect(fields.agentSessionId.toLowerCase()).not.toContain('hetzner')
        expect(fields.id.toLowerCase()).not.toContain('hetzner')
    })

    it('matches promptTitle when name and summary are empty (first-prompt titles)', () => {
        const session = createSession({
            id: 'prompt-title-only',
            metadata: {
                path: '/tmp/quiet-project',
                host: 'localhost',
                flavor: 'claude',
                claudeSessionId: 'claude-prompt',
                promptTitle: 'Arthur Scout deploy (hetzner)'
            }
        })
        const q = normalizeSessionSearchQuery('hetzner')
        expect(scoreSessionSearchMatch(session, q)).toBe(400)
        const fields = sessionSearchFields(session)
        expect(fields.name).toBe('')
        expect(fields.summaryText).toBe('')
        expect(fields.promptTitle).toContain('hetzner')
        expect(fields.path.toLowerCase()).not.toContain('hetzner')
    })

    it('matches a sanitized displayed promptTitle from the formatter fixture', () => {
        // Same dirty promptTitle as cli formatPeerSessionsList verbose sanitize test.
        const dirty = 'Scout\u001b[31m hetzner\u001b[0m\u0007'
        const session = createSession({
            id: 'prompt-title-vt',
            metadata: {
                path: '/tmp/x',
                host: 'localhost',
                flavor: 'cursor',
                cursorSessionId: 'cur-vt',
                promptTitle: dirty
            }
        })
        const fields = sessionSearchFields(session)
        expect(fields.name).toBe('')
        expect(fields.summaryText).toBe('')
        expect(fields.promptTitle).toBe(dirty)
        // Phrase agents copy from dense/list rows only exists after VT strip + collapse.
        expect(scoreSessionSearchMatch(session, normalizeSessionSearchQuery('Scout hetzner'))).toBe(400)
        expect(scoreSessionSearchMatch(session, normalizeSessionSearchQuery('hetzner'))).toBe(400)
    })

    it('does not match promptTitle after a newer title replaces it', () => {
        const session = createSession({
            id: 'renamed-away-from-prompt',
            metadata: {
                name: 'Shipping checklist',
                path: '/tmp/quiet-project',
                host: 'localhost',
                flavor: 'claude',
                claudeSessionId: 'claude-renamed',
                promptTitle: 'Arthur Scout deploy (hetzner)'
            }
        })
        expect(scoreSessionSearchMatch(session, normalizeSessionSearchQuery('hetzner'))).toBe(0)
        expect(scoreSessionSearchMatch(session, normalizeSessionSearchQuery('Shipping'))).toBe(400)
    })

    it('does not treat a control-only query as matching every title', () => {
        const session = createSession({
            metadata: {
                name: 'Any titled peer',
                path: '/tmp/quiet',
                host: 'localhost',
                flavor: 'codex',
                codexSessionId: 'cx-control'
            }
        })
        // Bell survives trim/lowercase but display-normalize empties it.
        const q = normalizeSessionSearchQuery('\u0007')
        expect(q).toBe('\u0007')
        expect(scoreSessionSearchMatch(session, q)).toBe(0)
    })

    it('exposes search fields from summary metadata', () => {
        const fields = sessionSearchFields(createSession({
            metadata: {
                name: 'Peer search',
                path: '/work/coding/hapi',
                host: 'localhost',
                flavor: 'cursor',
                cursorSessionId: 'cursor-abc',
                summary: { text: 'generated title', updatedAt: 1 },
                promptTitle: 'first prompt'
            }
        }))
        expect(fields).toEqual({
            id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
            name: 'Peer search',
            summaryText: 'generated title',
            promptTitle: 'first prompt',
            path: '/work/coding/hapi',
            agentSessionId: 'cursor-abc'
        })
    })
})
