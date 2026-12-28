import { describe, expect, it } from 'bun:test'
import { getFlavorForNativeIdField, getNativeIdFields } from './flavors'
import type { Session } from './schemas'
import {
    PENDING_REQUEST_SUMMARY_CAP,
    computePendingRequestKinds,
    computePendingRequestRefs,
    computePendingRequests,
    computePendingRequestsCount,
    computePendingRequestsNewestAt,
    computeTodoProgress,
    getPendingRequestKinds,
    getPendingRequests,
    toSessionSummary,
    toSessionSummaryMetadata
} from './sessionSummary'

function makeSession(overrides: Partial<Session> = {}): Session {
    return {
        id: 'session-1',
        namespace: 'default',
        active: true,
        activeAt: 1000,
        updatedAt: 2000,
        metadata: { path: '/proj', host: 'local' },
        metadataVersion: 1,
        agentState: null,
        agentStateVersion: 0,
        thinking: false,
        thinkingAt: 0,
        model: null,
        modelReasoningEffort: null,
        effort: null,
        serviceTier: null,
        ...overrides
    }
}

describe('getPendingRequestKinds', () => {
    it('classifies ask-user tools as input', () => {
        const kinds = getPendingRequestKinds(makeSession({
            agentState: {
                requests: {
                    req1: { tool: 'AskUserQuestion', arguments: {} }
                }
            }
        }))
        expect(kinds).toEqual(['input'])
    })

    it('classifies Cursor questions as input', () => {
        const kinds = getPendingRequestKinds(makeSession({
            agentState: {
                requests: {
                    req1: { tool: 'CursorAskQuestion', arguments: {} }
                }
            }
        }))
        expect(kinds).toEqual(['input'])
    })
    it('classifies other pending tools as permission', () => {
        const kinds = getPendingRequestKinds(makeSession({
            agentState: {
                requests: {
                    req1: { tool: 'Bash', arguments: {} }
                }
            }
        }))
        expect(kinds).toEqual(['permission'])
    })

    it('returns both kinds when mixed requests are pending', () => {
        const kinds = getPendingRequestKinds(makeSession({
            agentState: {
                requests: {
                    req1: { tool: 'Bash', arguments: {} },
                    req2: { tool: 'ask_user_question', arguments: {} }
                }
            }
        }))
        expect(kinds).toEqual(['permission', 'input'])
    })
})

describe('toSessionSummary', () => {
    it('carries createdAt for the fixed-order list sort', () => {
        expect(toSessionSummary(makeSession({ createdAt: 1_234 })).createdAt).toBe(1_234)
    })

    it('includes the pinned state', () => {
        expect(toSessionSummary(makeSession({ pinned: true })).pinned).toBe(true)
        expect(toSessionSummary(makeSession({ globalPinned: true })).globalPinned).toBe(true)
        expect(toSessionSummary(makeSession()).pinned).toBe(false)
        expect(toSessionSummary(makeSession()).globalPinned).toBe(false)
    })

    it.each([...getNativeIdFields()])('uses %s as the resume token of its flavor', (field) => {
        const summary = toSessionSummary(makeSession({
            metadata: {
                path: '/proj',
                host: 'local',
                flavor: getFlavorForNativeIdField(field),
                [field]: `${field}-1`
            }
        }))

        expect(summary.metadata?.agentSessionId).toBe(`${field}-1`)
    })

    it('uses the native id matching the current flavor instead of a stale id', () => {
        const summary = toSessionSummary(makeSession({
            metadata: {
                path: '/proj',
                host: 'local',
                flavor: 'cursor',
                codexSessionId: 'stale-codex-id',
                cursorSessionId: 'cursor-session-1'
            }
        }))

        expect(summary.metadata?.agentSessionId).toBe('cursor-session-1')
    })

    it('uses the Hermes native session id as the resume token', () => {
        const summary = toSessionSummary(makeSession({
            metadata: {
                path: '/proj',
                host: 'local',
                flavor: 'hermes',
                codexSessionId: 'stale-codex-id',
                hermesSessionId: 'hermes-session-1'
            }
        }))

        expect(summary.metadata?.agentSessionId).toBe('hermes-session-1')
    })

    it('does not fall back to a stale cross-agent id for a known flavor', () => {
        const summary = toSessionSummary(makeSession({
            metadata: {
                path: '/proj',
                host: 'local',
                flavor: 'pi',
                codexSessionId: 'stale-codex-id'
            }
        }))

        expect(summary.metadata?.agentSessionId).toBeUndefined()
    })

    it('carries the hub dedup identity resolved from full metadata, apart from the shown id', () => {
        const summaryOf = (metadata: Partial<NonNullable<Session['metadata']>>) =>
            toSessionSummary(makeSession({ metadata: { path: '/proj', host: 'local', machineId: 'm1', ...metadata } })).metadata

        expect(summaryOf({ flavor: 'codex', codexSessionId: 'cx-1' })?.nativeIdDedup)
            .toEqual({ field: 'codexSessionId', value: 'cx-1', machineId: 'm1', bindingId: null })
        // A row without a flavor shows the Antigravity id but deduplicates by Cursor.
        const mixed = summaryOf({ cursorSessionId: 'cu-1', agySessionId: 'agy-1' })
        expect(mixed?.agentSessionId).toBe('agy-1')
        expect(mixed?.nativeIdDedup).toEqual({ field: 'cursorSessionId', value: 'cu-1', machineId: 'm1', bindingId: null })
        // Kimi and DSH ids are shown and resumed but carry no client dedup identity.
        for (const metadata of [{ kimiSessionId: 'k-1' }, { dshSessionId: 'd-1' }, { flavor: 'kimi', kimiSessionId: 'k-1' }, { flavor: 'dsh', dshSessionId: 'd-1' }]) {
            const summary = summaryOf(metadata)
            expect(summary?.agentSessionId).toBeDefined()
            expect(summary?.nativeIdDedup).toBeUndefined()
        }
    })

    it.each([
        undefined,
        'custom',
        ' PI '
    ])('does not infer a Pi identity for an unknown flavor: %s', (flavor) => {
        const summary = toSessionSummary(makeSession({
            metadata: {
                path: '/proj',
                host: 'local',
                flavor,
                piSessionId: 'pi-session-1'
            }
        }))

        expect(summary.metadata?.agentSessionId).toBeUndefined()
    })

    it.each(['ExitPlanMode', 'CursorCreatePlan'])('includes pending request kinds and background task count for %s', (tool) => {
        const summary = toSessionSummary(makeSession({
            backgroundTaskCount: 2,
            agentState: {
                requests: {
                    req1: { tool, arguments: {} }
                }
            }
        }))

        expect(summary.pendingRequestKinds).toEqual(['input'])
        expect(summary.pendingRequestsCount).toBe(1)
        expect(summary.backgroundTaskCount).toBe(2)
        expect(summary.futureScheduledMessageCount).toBe(0)
    })

    it('includes lifecycleState in summary metadata', () => {
        const summary = toSessionSummary(makeSession({
            metadata: {
                path: '/proj',
                host: 'local',
                lifecycleState: 'archived'
            }
        }))

        expect(summary.metadata?.lifecycleState).toBe('archived')
    })

    it('includes hapiMcpUrl in summary metadata when session bridge is live', () => {
        const summary = toSessionSummary(makeSession({
            metadata: {
                path: '/proj',
                host: 'local',
                hapiMcpUrl: 'http://127.0.0.1:42133/'
            }
        }))

        expect(summary.metadata?.hapiMcpUrl).toBe('http://127.0.0.1:42133/')
    })

    it('includes externalRefs in summary metadata', () => {
        const externalRefs = [{
            kind: 'github_pr' as const,
            repo: 'tiann/hapi',
            number: 1160,
            url: 'https://github.com/tiann/hapi/pull/1160',
            role: 'primary' as const
        }]
        const summary = toSessionSummary(makeSession({
            metadata: {
                path: '/proj',
                host: 'local',
                externalRefs
            }
        }))

        expect(summary.metadata?.externalRefs).toEqual(externalRefs)
    })

    it('includes structured pendingRequests for hover-tooltip copy', () => {
        const summary = toSessionSummary(makeSession({
            updatedAt: 5000,
            agentState: {
                requests: {
                    req1: { tool: 'Bash', arguments: {}, createdAt: 100 },
                    req2: { tool: 'AskUserQuestion', arguments: {}, createdAt: 50 },
                    req3: { tool: 'Edit', arguments: {} }
                }
            }
        }))

        expect(summary.pendingRequestsCount).toBe(3)
        expect(summary.pendingRequestKinds).toEqual(['permission', 'input'])
        expect(summary.pendingRequests).toHaveLength(3)
        expect(summary.pendingRequests[0]).toEqual({
            id: 'req2',
            kind: 'input',
            tool: 'AskUserQuestion',
            since: 50
        })
        expect(summary.pendingRequests[1]).toEqual({
            id: 'req1',
            kind: 'permission',
            tool: 'Bash',
            since: 100
        })
        expect(summary.pendingRequests[2]).toEqual({
            id: 'req3',
            kind: 'permission',
            tool: 'Edit',
            since: 5000
        })
    })

    it('returns empty pendingRequests when agentState has no requests', () => {
        const summary = toSessionSummary(makeSession({ agentState: null }))
        expect(summary.pendingRequests).toEqual([])
    })
})

describe('getPendingRequests', () => {
    it('caps the array length while leaving pendingRequestsCount untouched', () => {
        const requests: Record<string, { tool: string; arguments: unknown; createdAt: number }> = {}
        for (let i = 0; i < PENDING_REQUEST_SUMMARY_CAP + 3; i += 1) {
            requests[`req-${i.toString().padStart(2, '0')}`] = {
                tool: 'Bash',
                arguments: {},
                createdAt: i
            }
        }
        const session = makeSession({ agentState: { requests } })

        const slice = getPendingRequests(session)
        expect(slice).toHaveLength(PENDING_REQUEST_SUMMARY_CAP)
        // Oldest-first → the first `cap` items by createdAt should win.
        expect(slice.map(r => r.id)).toEqual(
            Array.from({ length: PENDING_REQUEST_SUMMARY_CAP }, (_, i) => `req-${i.toString().padStart(2, '0')}`)
        )

        const summary = toSessionSummary(session)
        expect(summary.pendingRequestsCount).toBe(PENDING_REQUEST_SUMMARY_CAP + 3)
        expect(summary.pendingRequests).toHaveLength(PENDING_REQUEST_SUMMARY_CAP)
    })

    it('breaks ties on createdAt by id (stable across hub restarts)', () => {
        const session = makeSession({
            agentState: {
                requests: {
                    'req-b': { tool: 'Bash', arguments: {}, createdAt: 100 },
                    'req-a': { tool: 'Edit', arguments: {}, createdAt: 100 }
                }
            }
        })
        const slice = getPendingRequests(session)
        expect(slice.map(r => r.id)).toEqual(['req-a', 'req-b'])
    })
})

describe('getPendingRequestKinds', () => {
    it('reads from the FULL request set (not the capped pendingRequests slice)', () => {
        const requests: Record<string, { tool: string; arguments: unknown; createdAt: number }> = {}
        // First CAP requests are all permission, last one is input — must still
        // surface 'input' even though it would fall outside the capped slice.
        for (let i = 0; i < PENDING_REQUEST_SUMMARY_CAP; i += 1) {
            requests[`perm-${i}`] = { tool: 'Bash', arguments: {}, createdAt: i }
        }
        requests['ask'] = {
            tool: 'AskUserQuestion',
            arguments: {},
            createdAt: PENDING_REQUEST_SUMMARY_CAP + 100
        }

        const kinds = getPendingRequestKinds(makeSession({ agentState: { requests } }))
        expect(kinds).toEqual(['permission', 'input'])
    })
})

// The SSE patch path (useSSE.ts patchSessionSummary) calls these directly
// against the patch payload — no full Session needed — to keep the session
// list summary consistent with structured todos/teamState/metadata/agentState
// patches landing for the second half of #884.
describe('summary derivation helpers', () => {
    it('computeTodoProgress returns null for empty / undefined todos', () => {
        expect(computeTodoProgress(undefined)).toBeNull()
        expect(computeTodoProgress([])).toBeNull()
    })

    it('computeTodoProgress counts completed vs total', () => {
        const progress = computeTodoProgress([
            { content: 'a', status: 'pending', priority: 'medium', id: '1' },
            { content: 'b', status: 'completed', priority: 'medium', id: '2' },
            { content: 'c', status: 'completed', priority: 'medium', id: '3' }
        ])
        expect(progress).toEqual({ completed: 2, total: 3 })
    })

    it('computePendingRequestKinds works on a bare AgentState without a Session', () => {
        const kinds = computePendingRequestKinds({
            requests: {
                req1: { tool: 'Bash', arguments: {} },
                req2: { tool: 'AskUserQuestion', arguments: {} }
            }
        })
        expect(kinds).toEqual(['permission', 'input'])
    })

    it('computePendingRequestsCount handles null agentState', () => {
        expect(computePendingRequestsCount(null)).toBe(0)
        expect(computePendingRequestsCount(undefined)).toBe(0)
    })

    it('computePendingRequestsNewestAt ignores the summary cap (#1717)', () => {
        // `pendingRequests` keeps the five OLDEST, so the carried slice cannot
        // answer "did anything arrive after the operator dismissed this?".
        // This watermark is computed over every request for exactly that.
        const requests: Record<string, { tool: string; arguments: object; createdAt: number }> = {}
        for (let i = 0; i < 7; i += 1) {
            requests[`req${i}`] = { tool: 'Bash', arguments: {}, createdAt: 1_000 + i }
        }
        expect(computePendingRequestsNewestAt({ requests } as never, 0)).toBe(1_006)
        expect(computePendingRequests({ requests } as never, 0)).toHaveLength(5)
    })

    it('does not classify a genuine permission as non-blocking just because its own tool input has an isBlocking field (#1717 cold-review round 36)', () => {
        // `arguments` on a permission request is the generic adapter's
        // pass-through of the TOOL's own call input, not a hapi signal. An
        // MCP tool with its own `isBlocking` parameter called with `false`
        // must not be read the same way as Codex's async question tool —
        // the approval still pauses the agent either way.
        const requests = {
            'mcp-permission': {
                tool: 'some_mcp_tool',
                arguments: { isBlocking: false, path: '/tmp/x' },
                createdAt: 1_000
            },
            'async-question': {
                tool: 'request_user_input',
                arguments: { isBlocking: false, questions: ['ok?'] },
                createdAt: 2_000
            }
        }
        const items = computePendingRequests({ requests } as never, 0)
        expect(items.find(r => r.id === 'mcp-permission')?.nonBlocking).toBeUndefined()
        expect(items.find(r => r.id === 'async-question')?.nonBlocking).toBe(true)
    })

    it('computePendingRequestsNewestAt falls back and handles empty state', () => {
        expect(computePendingRequestsNewestAt(null, 42)).toBe(0)
        expect(computePendingRequestsNewestAt(
            { requests: { a: { tool: 'Bash', arguments: {} } } } as never,
            777
        )).toBe(777)
    })

    it('includes attachedJob when provided via extras', () => {
        const job = {
            key: 'beets',
            label: 'beets import',
            status: 'running' as const,
            remaining: 120,
            unit: 'tracks',
            heartbeatAt: 9_000,
            startedAt: 1_000,
            updatedAt: 9_000
        }
        const summary = toSessionSummary(makeSession(), { attachedJob: job })
        expect(summary.attachedJob).toEqual(job)
        expect(summary.attachedJobUpdatedAt).toBe(job.updatedAt)
    })

    it('defaults attachedJob to null', () => {
        expect(toSessionSummary(makeSession()).attachedJob).toBeNull()
        expect(toSessionSummary(makeSession()).attachedJobUpdatedAt).toBe(0)
    })

    it('preserves server-owned Codex import state, including explicit clearing', () => {
        for (const codexImportedAt of [123, null, undefined]) {
            expect(toSessionSummaryMetadata({ path: '/work', host: 'test', codexImportedAt })?.codexImportedAt)
                .toBe(codexImportedAt)
        }
    })

    it('toSessionSummaryMetadata returns null for null metadata', () => {
        expect(toSessionSummaryMetadata(null)).toBeNull()
        expect(toSessionSummaryMetadata(undefined)).toBeNull()
    })

    it('toSessionSummaryMetadata derives agentSessionId from the first non-null source id', () => {
        const summary = toSessionSummaryMetadata({
            path: '/p',
            host: 'h',
            cursorSessionId: 'cursor-xyz'
        })
        expect(summary?.agentSessionId).toBe('cursor-xyz')
    })

    it('toSessionSummaryMetadata omits lastModelError.lastUserMessage', () => {
        const summary = toSessionSummaryMetadata({
            path: '/p',
            host: 'h',
            lastModelError: {
                eventId: 'evt-1',
                kind: 'transport_closed',
                transient: true,
                rawSnippet: 'WritableIterable is closed',
                atTs: 1,
                priorAssistantClaimsDone: false,
                lastUserMessage: 'secret prompt text that must not leak into list payloads'
            }
        })
        expect(summary?.lastModelError?.eventId).toBe('evt-1')
        expect(summary?.lastModelError).not.toHaveProperty('lastUserMessage')
    })

    it('carries current-fork capability into list summaries', () => {
        const summary = toSessionSummaryMetadata({
            path: '/p',
            host: 'h',
            flavor: 'codex',
            capabilities: { conversationHistory: { forkCurrent: true, forkAtMessage: true } }
        })
        expect(summary?.conversationHistory).toEqual({ forkCurrent: true, forkAtMessage: true })
    })
})

describe('computePendingRequestRefs', () => {
    it('prefers an undismissed overflow request over an older dismissed one (cold-review round 23)', () => {
        // 201 pending requests: the oldest 200 (req-000..req-199) are all
        // dismissed, and the 201st (req-200, newest) is not. Plain
        // oldest-first truncation to 200 keeps req-000..req-199 and drops
        // req-200 — the one genuinely unanswered request — off the list
        // entirely, so `getSessionBlockedState` (which only ever sees this
        // capped list) reads the session as clear even though
        // `pendingRequestsCount` says 201.
        const requests: Record<string, { tool: string; arguments: unknown; createdAt: number }> = {}
        for (let i = 0; i < 201; i += 1) {
            requests[`req-${i.toString().padStart(3, '0')}`] = { tool: 'Bash', arguments: {}, createdAt: i }
        }
        const session = makeSession({ agentState: { requests } })
        const dismissedKeys = new Set(
            Array.from({ length: 200 }, (_, i) => `request:req-${i.toString().padStart(3, '0')}`)
        )

        const refs = computePendingRequestRefs(session.agentState, session.updatedAt, dismissedKeys)
        expect(refs).toHaveLength(200)
        expect(refs.map(r => r.id)).toContain('req-200')
        // Still oldest-first in the RETURNED order, just not oldest-first in
        // which ones survived truncation.
        expect(refs[refs.length - 1]!.id).toBe('req-200')
    })

    it('falls back to plain oldest-first truncation when nothing is dismissed', () => {
        const requests: Record<string, { tool: string; arguments: unknown; createdAt: number }> = {}
        for (let i = 0; i < 201; i += 1) {
            requests[`req-${i.toString().padStart(3, '0')}`] = { tool: 'Bash', arguments: {}, createdAt: i }
        }
        const session = makeSession({ agentState: { requests } })

        const refs = computePendingRequestRefs(session.agentState, session.updatedAt)
        expect(refs).toHaveLength(200)
        expect(refs.map(r => r.id)).not.toContain('req-200')
    })

    it('keeps the newest undismissed question over 200 older undismissed permissions (cold-review round 27)', () => {
        // Truncation with no dismissedKeys fell back to plain oldest-first,
        // with no kind awareness at all — so a genuinely higher-priority
        // question that happened to be newest was indistinguishable from
        // any other overflow request and got dropped just the same.
        const requests: Record<string, { tool: string; arguments: unknown; createdAt: number }> = {}
        for (let i = 0; i < 200; i += 1) {
            requests[`perm-${i.toString().padStart(3, '0')}`] = { tool: 'Bash', arguments: {}, createdAt: i }
        }
        requests['question-1'] = { tool: 'AskUserQuestion', arguments: {}, createdAt: 300 }
        const session = makeSession({ agentState: { requests } })

        const refs = computePendingRequestRefs(session.agentState, session.updatedAt)
        expect(refs).toHaveLength(200)
        expect(refs.map(r => r.id)).toContain('question-1')
        expect(refs.find(r => r.id === 'question-1')).toMatchObject({ kind: 'input', tool: 'AskUserQuestion' })
    })

    it('ranks an undismissed question ahead of an undismissed permission, both ahead of anything dismissed', () => {
        const requests: Record<string, { tool: string; arguments: unknown; createdAt: number }> = {}
        for (let i = 0; i < 199; i += 1) {
            requests[`perm-dismissed-${i.toString().padStart(3, '0')}`] = { tool: 'Bash', arguments: {}, createdAt: i }
        }
        requests['perm-undismissed'] = { tool: 'Bash', arguments: {}, createdAt: 200 }
        requests['question-undismissed'] = { tool: 'AskUserQuestion', arguments: {}, createdAt: 300 }
        const session = makeSession({ agentState: { requests } })
        const dismissedKeys = new Set(
            Array.from({ length: 199 }, (_, i) => `request:perm-dismissed-${i.toString().padStart(3, '0')}`)
        )

        const refs = computePendingRequestRefs(session.agentState, session.updatedAt, dismissedKeys)
        expect(refs).toHaveLength(200)
        expect(refs.map(r => r.id)).toContain('question-undismissed')
        expect(refs.map(r => r.id)).toContain('perm-undismissed')
    })

    it('keeps a genuine blocking permission over 200 non-blocking async questions (#1717 cold-review round 29)', () => {
        // `getPendingBlockedState` returns early the moment `pendingRequestRefs`
        // is non-empty — filtering to blocking refs THERE, with no fallback
        // to the uncapped totals if that leaves nothing. 200 accumulated
        // Codex async questions (non-blocking) filling every cap slot would
        // push a genuinely pending permission out of this list entirely,
        // and the session would never show as blocked at all despite it.
        const requests: Record<string, { tool: string; arguments: unknown; createdAt: number }> = {}
        for (let i = 0; i < 200; i += 1) {
            requests[`async-${i.toString().padStart(3, '0')}`] = {
                tool: 'request_user_input',
                arguments: { isBlocking: false, questions: ['ok?'] },
                createdAt: i
            }
        }
        requests['perm-blocking'] = { tool: 'Bash', arguments: {}, createdAt: 300 }
        const session = makeSession({ agentState: { requests } })

        const refs = computePendingRequestRefs(session.agentState, session.updatedAt)
        expect(refs).toHaveLength(200)
        expect(refs.map(r => r.id)).toContain('perm-blocking')
        expect(refs.find(r => r.id === 'perm-blocking')?.nonBlocking).toBeUndefined()
    })

    it('projects the first actual question even when every reference is a blocking approval', () => {
        const requests = Object.fromEntries(Array.from({ length: 200 }, (_, index) => [
            `approval-${index}`, { tool: 'Read', arguments: {}, createdAt: index },
        ]))
        const summary = toSessionSummary(makeSession({ agentState: { requests: {
            ...requests,
            plan: { tool: 'ExitPlanMode', arguments: {}, createdAt: 0 },
            question: { tool: 'request_user_input', arguments: { isBlocking: false }, createdAt: 200 },
        } } }))

        expect(summary.pendingRequestRefs).toHaveLength(200)
        expect(summary.pendingRequestRefs?.some(ref => ref.id === 'question')).toBe(false)
        expect(summary.firstPendingQuestionId).toBe('question')
    })

    it('returns everything unordered-by-dismissal when the full set already fits the cap', () => {
        const session = makeSession({
            agentState: { requests: {
                'req-a': { tool: 'Bash', arguments: {}, createdAt: 100 },
                'req-b': { tool: 'Edit', arguments: {}, createdAt: 200 }
            } }
        })
        const dismissedKeys = new Set(['request:req-a'])
        const refs = computePendingRequestRefs(session.agentState, session.updatedAt, dismissedKeys)
        expect(refs.map(r => r.id)).toEqual(['req-a', 'req-b'])
    })
})
