import { describe, expect, it } from 'vitest'
import type { Session } from '@/types/api'
import {
    inactiveSessionCanResume,
    inactiveSessionBannerKey,
    resolveAgentSessionIdFromMetadata,
    resolveCursorReopenGate,
    hubKeepsPrompt,
} from './sessionResume'

function makeSession(overrides: Partial<Session> = {}): Session {
    return {
        id: 'session-1',
        active: false,
        thinking: false,
        activeAt: 0,
        updatedAt: 0,
        metadata: { path: '/tmp/project', host: 'localhost', flavor: 'cursor' },
        ...overrides,
    } as Session
}

describe('sessionResume', () => {
    it('does not report a reconnect or unconfirmed disconnect as an archive', () => {
        const session = makeSession()
        expect(inactiveSessionBannerKey(session, true, true)).toBe('session.inactive.checking')
        expect(inactiveSessionBannerKey(session, false, true)).toBe('session.inactive.disconnectedResume')
        expect(inactiveSessionBannerKey({ ...session, active: true }, true, true)).toBeNull()
        expect(inactiveSessionBannerKey(makeSession({ metadata: { path: '/', host: 'test', lifecycleState: 'archived' } }), false, true)).toBe('session.inactive.autoResume')
    })
    it('sends straight to a session the hub is restarting itself', () => {
        expect(hubKeepsPrompt(makeSession())).toBe(false)
        expect(hubKeepsPrompt(makeSession({ buildUpdate: { state: 'restarting', waitingFor: [] } }))).toBe(true)
        expect(hubKeepsPrompt(makeSession({ buildUpdate: { state: 'failed', waitingFor: [] } }))).toBe(false)
        expect(hubKeepsPrompt(makeSession({ active: true, buildUpdate: { state: 'restarting', waitingFor: [] } }))).toBe(false)
    })
    it('resolveAgentSessionIdFromMetadata picks the id matching the session flavor', () => {
        expect(resolveAgentSessionIdFromMetadata({
            path: '/p',
            host: 'h',
            flavor: 'codex',
            codexSessionId: 'codex-1',
            cursorSessionId: 'cursor-1',
        })).toBe('codex-1')
        expect(resolveAgentSessionIdFromMetadata({
            path: '/p',
            host: 'h',
            flavor: 'cursor',
            cursorSessionId: 'cursor-1',
        })).toBe('cursor-1')
    })

    it('resolveAgentSessionIdFromMetadata ignores stale cross-flavor ids', () => {
        expect(resolveAgentSessionIdFromMetadata({
            path: '/p',
            host: 'h',
            flavor: 'cursor',
            codexSessionId: 'codex-1',
        })).toBeUndefined()
    })

    it('resolveAgentSessionIdFromMetadata defaults to claude when flavor is missing', () => {
        expect(resolveAgentSessionIdFromMetadata({
            path: '/p',
            host: 'h',
            claudeSessionId: 'claude-1',
        })).toBe('claude-1')
    })

    it('inactiveSessionCanResume is true for active sessions', () => {
        expect(inactiveSessionCanResume(makeSession({ active: true }), 0)).toBe(true)
    })

    it('inactiveSessionCanResume allows fresh spawn when no agent id and no messages', () => {
        expect(inactiveSessionCanResume(makeSession(), 0)).toBe(true)
    })

    it('inactiveSessionCanResume allows resume when agent id exists', () => {
        expect(inactiveSessionCanResume(makeSession({
            metadata: {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'cursor',
                cursorSessionId: 'cursor-thread-1',
            },
        }), 5, true)).toBe(true)
    })

    it('allows cursor resume when chat-store probe is unverified (skew / missing handler)', () => {
        expect(inactiveSessionCanResume(makeSession({
            metadata: {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'cursor',
                cursorSessionId: 'cursor-thread-1',
            },
        }), 5)).toBe(true)
    })

    it('rejects cursor resume when the recorded chat store is missing on its machine', () => {
        expect(inactiveSessionCanResume(makeSession({
            metadata: {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'cursor',
                cursorSessionId: 'cursor-thread-1',
            },
        }), 5, false)).toBe(false)
    })

    it('resolveCursorReopenGate only disables for definitive onDisk:false', () => {
        expect(resolveCursorReopenGate({
            applicable: true,
            onDisk: false,
            error: null,
            isLoading: false,
        })).toEqual({ disabledReason: 'missing', probeUnverified: false })
        expect(resolveCursorReopenGate({
            applicable: true,
            onDisk: undefined,
            error: 'RPC handler not registered',
            isLoading: false,
        })).toEqual({ disabledReason: null, probeUnverified: true })
        expect(resolveCursorReopenGate({
            applicable: true,
            onDisk: true,
            error: null,
            isLoading: false,
        })).toEqual({ disabledReason: null, probeUnverified: false })
        expect(resolveCursorReopenGate({
            applicable: true,
            onDisk: undefined,
            error: null,
            isLoading: true,
        })).toEqual({ disabledReason: 'checking', probeUnverified: false })
    })

    it('does not apply Cursor chat store status to other agent flavors', () => {
        expect(inactiveSessionCanResume(makeSession({
            metadata: {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'codex',
                codexSessionId: 'codex-thread-1',
            },
        }), 5, false)).toBe(true)
    })

    it('resolveAgentSessionIdFromMetadata still returns cursorSessionId regardless of protocol', () => {
        expect(resolveAgentSessionIdFromMetadata({
            path: '/p',
            host: 'h',
            flavor: 'cursor',
            cursorSessionId: 'acp-thread-1',
            cursorSessionProtocol: 'acp',
        })).toBe('acp-thread-1')
        expect(resolveAgentSessionIdFromMetadata({
            path: '/p',
            host: 'h',
            flavor: 'cursor',
            cursorSessionId: 'legacy-thread-1',
            cursorSessionProtocol: 'stream-json',
        })).toBe('legacy-thread-1')
    })

    it('inactiveSessionCanResume rejects inactive sessions with messages but no agent id', () => {
        expect(inactiveSessionCanResume(makeSession(), 3)).toBe(false)
    })

    it('inactiveSessionCanResume rejects when stale cross-flavor agent id is present but no messages', () => {
        expect(inactiveSessionCanResume(makeSession({
            metadata: {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'cursor',
                codexSessionId: 'stale-codex-1',
            },
        }), 0)).toBe(true)
        expect(inactiveSessionCanResume(makeSession({
            metadata: {
                path: '/tmp/project',
                host: 'localhost',
                flavor: 'cursor',
                codexSessionId: 'stale-codex-1',
            },
        }), 3)).toBe(false)
    })

    it('inactiveSessionCanResume rejects when metadata path is missing', () => {
        expect(inactiveSessionCanResume(makeSession({ metadata: { path: '', host: 'localhost' } }), 0)).toBe(false)
    })

    it('inactiveSessionCanResume allows claude resume by message recovery when no claudeSessionId is stored', () => {
        expect(inactiveSessionCanResume(makeSession({
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'claude' },
        }), 3)).toBe(true)
    })

    it('inactiveSessionCanResume allows claude recovery when flavor is missing (defaults to claude)', () => {
        expect(inactiveSessionCanResume(makeSession({
            metadata: { path: '/tmp/project', host: 'localhost' },
        }), 3)).toBe(true)
    })
})

describe('sessionResume — pi flavor', () => {
    it('inactiveSessionCanResume allows fresh pi spawn when path is set and there are no messages', () => {
        expect(inactiveSessionCanResume(makeSession({
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'pi' },
        }), 0)).toBe(true)
    })

    it('inactiveSessionCanResume rejects inactive pi session with messages but no piSessionId (no Pi recovery fallback)', () => {
        // Pi does not have a recover-from-messages path the way Claude does.
        // If the cli lost the session id, the user must start a new session
        // (or click resume in the cli to re-establish the id).
        expect(inactiveSessionCanResume(makeSession({
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'pi' },
        }), 3)).toBe(false)
    })

    it('inactiveSessionCanResume allows active pi session unconditionally', () => {
        expect(inactiveSessionCanResume(makeSession({
            active: true,
            metadata: { path: '/tmp/project', host: 'localhost', flavor: 'pi' },
        }), 3)).toBe(true)
    })
})

describe('sessionResume — unknown flavor', () => {
    it('unknown flavor falls back to claude branch', () => {
        expect(resolveAgentSessionIdFromMetadata({
            path: '/p', host: 'h', flavor: 'mystery', claudeSessionId: 'cl-1',
        })).toBe('cl-1')
    })
})
