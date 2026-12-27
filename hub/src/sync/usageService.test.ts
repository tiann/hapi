import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'bun:test'
import { AGENT_MESSAGE_PAYLOAD_TYPE } from '@hapi/protocol'
import { Store } from '../store'
import { getUsageSummary } from './usageService'

function addAgentMessage(store: Store, sessionId: string, content: unknown, createdAt?: number): void {
    if (createdAt === undefined) {
        store.messages.addMessage(sessionId, { role: 'agent', content })
        return
    }
    store.messages.copyMessageToSession(sessionId, {
        content: { role: 'agent', content },
        createdAt,
        localId: null,
        invokedAt: createdAt,
        scheduledAt: null
    })
}

function addModelLessUsage(store: Store, sessionId: string, providerId: string): void {
    addAgentMessage(store, sessionId, {
        type: 'output',
        data: { type: 'assistant', message: { id: providerId, usage: { input_tokens: 10, output_tokens: 2 } } }
    })
}

describe('usage service', () => {
    it('normalizes historical Claude input that excludes cached tokens', async () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession(
            'claude-usage-test',
            { path: '/tmp', host: 'test', flavor: 'claude' },
            null,
            'default',
            'test-model'
        )

        addAgentMessage(store, session.id, {
            type: 'output',
            data: {
                type: 'assistant',
                message: {
                    id: 'claude-message',
                    model: 'claude-test',
                    usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 80 }
                }
            }
        })
        addAgentMessage(store, session.id, {
            type: 'output',
            data: {
                type: 'assistant',
                message: {
                    id: 'claude-message',
                    model: 'claude-test',
                    usage: { input_tokens: 12, output_tokens: 3, cache_read_input_tokens: 90 }
                }
            }
        })

        const result = await getUsageSummary(store, 'default', 'all')
        expect(result.totals.requests).toBe(1)
        expect(result.totals.inputTokens).toBe(102)
        expect(result.totals.outputTokens).toBe(3)
        expect(result.totals.cacheReadTokens).toBe(90)
        expect(result.totals.totalTokens).toBe(105)
        expect(result.totals.uncachedTokens).toBe(15)
        expect(result.byModel.find((row) => row.key === 'claude-test')?.totalTokens).toBe(105)
        store.close()
    })

    it('normalizes historical Codex cumulative usage with inclusive input', async () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession(
            'codex-usage-test',
            { path: '/tmp', host: 'test', flavor: 'codex' },
            null,
            'default',
            'test-model'
        )

        addAgentMessage(store, session.id, {
            type: 'codex',
            data: {
                type: 'token_count',
                thread_id: 'thread-1',
                turn_id: 'turn-1',
                scope_role: 'parent',
                info: {
                    total_token_usage: { input_tokens: 1_000, output_tokens: 100, cached_input_tokens: 800 },
                    last_token_usage: { input_tokens: 100, output_tokens: 10, cached_input_tokens: 80 }
                }
            }
        })
        addAgentMessage(store, session.id, {
            type: 'codex',
            data: {
                type: 'token_count',
                thread_id: 'thread-2',
                turn_id: 'turn-1',
                scope_role: 'parent',
                info: {
                    total_token_usage: { input_tokens: 1_000, output_tokens: 100, cached_input_tokens: 800 },
                    last_token_usage: { input_tokens: 100, output_tokens: 10, cached_input_tokens: 80 }
                }
            }
        })
        addAgentMessage(store, session.id, {
            type: 'codex',
            data: {
                type: 'token_count',
                thread_id: 'thread-1',
                turn_id: 'turn-2',
                scope_role: 'parent',
                info: {
                    total_token_usage: { input_tokens: 1_140, output_tokens: 115, cached_input_tokens: 900 },
                    last_token_usage: { input_tokens: 140, output_tokens: 15, cached_input_tokens: 100 }
                }
            }
        })

        const result = await getUsageSummary(store, 'default', 'all')
        expect(result.totals.requests).toBe(2)
        expect(result.totals.inputTokens).toBe(240)
        expect(result.totals.outputTokens).toBe(25)
        expect(result.totals.cacheReadTokens).toBe(180)
        expect(result.totals.totalTokens).toBe(265)
        expect(result.totals.uncachedTokens).toBe(85)
        store.close()
    })

    it('normalizes historical Kimi usage totals as inclusive per-request deltas', async () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession(
            'kimi-usage-test',
            { path: '/tmp', host: 'test', flavor: 'kimi' },
            null,
            'default',
            'kimi-model'
        )

        addAgentMessage(store, session.id, {
            type: 'codex',
            data: {
                type: 'token_count',
                info: { total: { inputTokens: 100, outputTokens: 10, cachedInputTokens: 80 } }
            }
        })
        addAgentMessage(store, session.id, {
            type: 'codex',
            data: {
                type: 'token_count',
                info: { total: { inputTokens: 140, outputTokens: 15, cachedInputTokens: 100 } }
            }
        })

        const result = await getUsageSummary(store, 'default', 'all')
        expect(result.totals.requests).toBe(2)
        expect(result.totals.inputTokens).toBe(240)
        expect(result.totals.outputTokens).toBe(25)
        expect(result.totals.cacheReadTokens).toBe(180)
        expect(result.totals.totalTokens).toBe(265)
        expect(result.totals.uncachedTokens).toBe(85)
        store.close()
    })

    it('recognizes the model-bearing historical generic ACP wire as inclusive', async () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession(
            'acp-cache-usage-test',
            { path: '/tmp', host: 'test', flavor: 'opencode' },
            null,
            'default'
        )

        addAgentMessage(store, session.id, {
            type: 'codex',
            data: {
                type: 'token_count',
                model: 'acp-model',
                info: {
                    total: {
                        inputTokens: 13_879,
                        outputTokens: 2,
                        cachedInputTokens: 5_760
                    }
                }
            }
        })

        const result = await getUsageSummary(store, 'default', 'all')
        expect(result.totals.inputTokens).toBe(13_879)
        expect(result.totals.cacheReadTokens).toBe(5_760)
        expect(result.totals.totalTokens).toBe(13_881)
        expect(result.totals.uncachedTokens).toBe(8_121)
        store.close()
    })

    it('falls back to legacy provenance when v1 usage semantics are malformed', async () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession(
            'malformed-generic-usage-test',
            { path: '/tmp', host: 'test', flavor: 'opencode' },
            null,
            'default'
        )

        addAgentMessage(store, session.id, {
            type: 'codex',
            data: {
                type: 'token_count',
                usageSchema: 'hapi.usage.v1',
                inputTokenSemantics: 'unknown',
                info: {
                    total: {
                        inputTokens: 100,
                        outputTokens: 20,
                        cachedInputTokens: 40,
                        cacheWriteInputTokens: 10
                    }
                }
            }
        })

        const result = await getUsageSummary(store, 'default', 'all')
        expect(result.totals).toEqual(expect.objectContaining({
            inputTokens: 150,
            cacheReadTokens: 40,
            cacheCreationTokens: 10,
            totalTokens: 170
        }))
        store.close()
    })

    it('repairs unmarked legacy generic ACP input that excluded cache', async () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession(
            'legacy-generic-usage-test',
            { path: '/tmp', host: 'test', flavor: 'opencode' },
            null,
            'default'
        )
        addAgentMessage(store, session.id, {
            type: 'codex',
            data: {
                type: 'token_count',
                info: { total: { inputTokens: 100, outputTokens: 5, cachedInputTokens: 80, cacheWriteInputTokens: 20 } }
            }
        })

        const result = await getUsageSummary(store, 'default', 'all')
        expect(result.totals.inputTokens).toBe(200)
        expect(result.totals.cacheReadTokens).toBe(80)
        expect(result.totals.cacheCreationTokens).toBe(20)
        expect(result.totals.uncachedTokens).toBe(125)
        store.close()
    })

    it('normalizes mixed legacy and marked generic usage per message in one session', async () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession(
            'mixed-generic-usage-test',
            { path: '/tmp', host: 'test', flavor: 'opencode' },
            null,
            'default'
        )
        const messages = [
            { type: 'token_count', info: { total: { inputTokens: 100, outputTokens: 5, cachedInputTokens: 80 } } },
            { type: 'token_count', usageSchema: 'hapi.usage.v1', inputTokenSemantics: 'includes-cache', info: { total: { inputTokens: 180, outputTokens: 5, cachedInputTokens: 80 } } },
            { type: 'token_count', model: null, info: { total: { inputTokens: 180, outputTokens: 5, cachedInputTokens: 80 } } }
        ]
        for (const data of messages) addAgentMessage(store, session.id, { type: 'codex', data })

        const result = await getUsageSummary(store, 'default', 'all')
        expect(result.totals.inputTokens).toBe(540)
        expect(result.totals.outputTokens).toBe(15)
        expect(result.totals.cacheReadTokens).toBe(240)
        expect(result.totals.requests).toBe(3)
        store.close()
    })

    it('uses the explicit v1 generic usage input semantics without double-counting cache', async () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession(
            'generic-v1-usage-test',
            { path: '/tmp', host: 'test', flavor: 'opencode' },
            null,
            'default',
            'acp-model'
        )

        addAgentMessage(store, session.id, {
            type: 'codex',
            data: {
                type: 'token_count',
                usageSchema: 'hapi.usage.v1',
                inputTokenSemantics: 'includes-cache',
                info: {
                    total: {
                        inputTokens: 150,
                        outputTokens: 20,
                        cachedInputTokens: 40,
                        cacheWriteInputTokens: 10
                    }
                }
            }
        })

        const result = await getUsageSummary(store, 'default', 'all')
        expect(result.totals).toEqual(expect.objectContaining({
            inputTokens: 150,
            outputTokens: 20,
            cacheReadTokens: 40,
            cacheCreationTokens: 10,
            totalTokens: 170,
            uncachedTokens: 130,
            requests: 1
        }))
        store.close()
    })

    it('normalizes cumulative total and last snapshots with the same declared semantics', async () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession(
            'codex-exclusive-cumulative-test',
            { path: '/tmp', host: 'test', flavor: 'codex' },
            null,
            'default'
        )
        const snapshots = [
            {
                total: { inputTokens: 100, outputTokens: 10, cachedInputTokens: 80 },
                last: { inputTokens: 20, outputTokens: 2, cachedInputTokens: 10 }
            },
            {
                total: { inputTokens: 130, outputTokens: 15, cachedInputTokens: 100 },
                last: { inputTokens: 30, outputTokens: 5, cachedInputTokens: 20 }
            }
        ]
        snapshots.forEach((info, index) => addAgentMessage(store, session.id, {
            type: 'codex',
            data: {
                type: 'token_count',
                usageSchema: 'hapi.usage.v1',
                inputTokenSemantics: 'excludes-cache',
                threadId: 'thread-exclusive',
                turnId: `turn-${index}`,
                info
            }
        }))

        const result = await getUsageSummary(store, 'default', 'all')
        expect(result.totals).toEqual(expect.objectContaining({
            inputTokens: 80,
            outputTokens: 7,
            cacheReadTokens: 30,
            requests: 2
        }))
        store.close()
    })

    it('treats a cumulative counter reset as a whole-snapshot reset', async () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession(
            'codex-whole-reset-test',
            { path: '/tmp', host: 'test', flavor: 'codex' },
            null,
            'default'
        )
        const snapshots = [
            {
                total: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 80 },
                last: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 80 }
            },
            {
                // Only input/cache regressed; output alone still increased.
                total: { inputTokens: 50, outputTokens: 70, cachedInputTokens: 40 },
                last: { inputTokens: 50, outputTokens: 7, cachedInputTokens: 40 }
            }
        ]
        snapshots.forEach((info, index) => addAgentMessage(store, session.id, {
            type: 'codex',
            data: {
                type: 'token_count',
                threadId: 'thread-reset',
                turnId: `turn-${index}`,
                info
            }
        }))

        const result = await getUsageSummary(store, 'default', 'all')
        expect(result.totals).toEqual(expect.objectContaining({
            inputTokens: 150,
            outputTokens: 27,
            cacheReadTokens: 120,
            requests: 2
        }))
        store.close()
    })

    it('preserves primary usage and requests when the cache partition is impossible', async () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession(
            'invalid-cache-partition-test',
            { path: '/tmp', host: 'test', flavor: 'opencode' },
            null,
            'default'
        )
        addAgentMessage(store, session.id, {
            type: 'codex',
            data: {
                type: 'usage',
                usageSchema: 'hapi.usage.v1',
                inputTokenSemantics: 'includes-cache',
                inputTokens: 100,
                outputTokens: 20,
                cachedInputTokens: 120,
                cacheWriteInputTokens: 5
            }
        })

        const result = await getUsageSummary(store, 'default', 'all')
        expect(result.totals).toEqual(expect.objectContaining({
            inputTokens: 100,
            outputTokens: 20,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
            totalTokens: 120,
            uncachedTokens: 120,
            requests: 1
        }))
        expect(result.totals.sessions).toBe(1)
        store.close()
    })

    it('falls back to the session model for Codex events without a model', async () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession(
            'codex-last-usage-test',
            { path: '/tmp', host: 'test', flavor: 'codex' },
            null,
            'default',
            'deepseek-v4-flash[1m]'
        )

        addAgentMessage(store, session.id, {
            type: 'codex',
            data: {
                type: 'token_count',
                thread_id: 'thread-1',
                turn_id: 'turn-1',
                info: {
                    last_token_usage: { input_tokens: 100, output_tokens: 10, cached_input_tokens: 80 }
                }
            }
        })

        const result = await getUsageSummary(store, 'default', 'all')
        expect(result.totals.requests).toBe(1)
        expect(result.totals.totalTokens).toBe(110)
        expect(result.totals.uncachedTokens).toBe(30)
        expect(result.byModel).toEqual([
            expect.objectContaining({ key: 'deepseek-v4-flash[1m]', totalTokens: 110 })
        ])
        store.close()
    })

    it('preserves an indexed fallback model across session model changes', async () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession(
            'codex-model-fallback-rebuild-test',
            { path: '/tmp', host: 'test', flavor: 'codex' },
            null,
            'default',
            'deepseek-v4-flash'
        )

        addAgentMessage(store, session.id, {
            type: 'codex',
            data: {
                type: 'token_count',
                thread_id: 'thread-1',
                turn_id: 'turn-1',
                info: {
                    total_token_usage: { input_tokens: 100, output_tokens: 10 },
                    last_token_usage: { input_tokens: 100, output_tokens: 10 }
                }
            }
        })

        expect((await getUsageSummary(store, 'default', 'all')).byModel).toEqual([
            expect.objectContaining({ key: 'deepseek-v4-flash', totalTokens: 110 })
        ])

        store.sessions.setSessionModel(session.id, 'gpt-5.6-sol', 'default')
        store.messages.bumpMessageEpoch(session.id)

        expect((await getUsageSummary(store, 'default', 'all')).byModel).toEqual([
            expect.objectContaining({ key: 'deepseek-v4-flash', totalTokens: 110 })
        ])
        store.close()
    })

    it('replaces a cumulative fallback model when a replay adds an explicit model', async () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession(
            'codex-explicit-model-replay-test',
            { path: '/tmp', host: 'test', flavor: 'codex' },
            null,
            'default',
            'deepseek-v4-flash'
        )
        const tokenCount = (model?: string) => ({
            type: 'codex',
            data: {
                type: 'token_count',
                model,
                thread_id: 'thread-1',
                turn_id: 'turn-1',
                info: {
                    total_token_usage: { input_tokens: 100, output_tokens: 10 },
                    last_token_usage: { input_tokens: 100, output_tokens: 10 }
                }
            }
        })

        addAgentMessage(store, session.id, tokenCount())
        expect((await getUsageSummary(store, 'default', 'all')).byModel).toEqual([
            expect.objectContaining({ key: 'deepseek-v4-flash', totalTokens: 110, requests: 1 })
        ])

        addAgentMessage(store, session.id, tokenCount('gpt-5.6-sol'))
        const result = await getUsageSummary(store, 'default', 'all')
        expect(result.totals).toEqual(expect.objectContaining({ totalTokens: 110, requests: 1 }))
        expect(result.byModel).toEqual([
            expect.objectContaining({ key: 'gpt-5.6-sol', totalTokens: 110, requests: 1 })
        ])
        store.close()
    })

    it('preserves event-level models across model switches and epoch rebuilds', async () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession(
            'codex-model-switch-test',
            { path: '/tmp', host: 'test', flavor: 'codex' },
            null,
            'default',
            'initial-model'
        )

        addAgentMessage(store, session.id, {
            type: 'codex',
            data: {
                type: 'token_count',
                model: 'old-model',
                thread_id: 'thread-1',
                turn_id: 'turn-1',
                info: {
                    total_token_usage: { input_tokens: 100, output_tokens: 10 },
                    last_token_usage: { input_tokens: 100, output_tokens: 10 }
                }
            }
        })
        addAgentMessage(store, session.id, {
            type: 'codex',
            data: {
                type: 'token_count',
                model: 'new-model',
                thread_id: 'thread-1',
                turn_id: 'turn-2',
                info: {
                    total_token_usage: { input_tokens: 140, output_tokens: 15 },
                    last_token_usage: { input_tokens: 40, output_tokens: 5 }
                }
            }
        })
        store.sessions.setSessionModel(session.id, 'latest-session-model', 'default')

        const expectedModels = [
            expect.objectContaining({ key: 'old-model', totalTokens: 110 }),
            expect.objectContaining({ key: 'new-model', totalTokens: 45 })
        ]
        expect((await getUsageSummary(store, 'default', 'all')).byModel).toEqual(expectedModels)

        store.messages.bumpMessageEpoch(session.id)
        expect((await getUsageSummary(store, 'default', 'all')).byModel).toEqual(expectedModels)
        store.close()
    })

    it('buckets historical usage with the event-specific DST offset', async () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession(
            'timezone-usage-test',
            { path: '/tmp', host: 'test', flavor: 'claude' },
            null,
            'default'
        )
        const usage = (id: string) => ({
            type: 'output',
            data: {
                type: 'assistant',
                message: { id, usage: { input_tokens: 10, output_tokens: 2 } }
            }
        })
        addAgentMessage(store, session.id, usage('before-dst'), Date.parse('2026-03-07T04:30:00Z'))
        addAgentMessage(store, session.id, usage('after-dst'), Date.parse('2026-03-09T04:30:00Z'))

        expect((await getUsageSummary(store, 'default', 'all', 'America/New_York')).daily.map((row) => row.key)).toEqual([
            '2026-03-06',
            '2026-03-09'
        ])
        store.close()
    })

    it('resumes scanning after the last checked message and resets after an epoch change', async () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession(
            'incremental-usage-test',
            { path: '/tmp', host: 'test', flavor: 'claude' },
            null,
            'default',
            'test-model'
        )
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'hello' } })

        const afterSeqs: number[] = []
        const getMessagesPage = store.messages.getMessagesPage.bind(store.messages)
        store.messages.getMessagesPage = (sessionId, afterSeq, limit) => {
            afterSeqs.push(afterSeq)
            return getMessagesPage(sessionId, afterSeq, limit)
        }

        expect((await getUsageSummary(store, 'default', 'all')).totals.requests).toBe(0)
        addAgentMessage(store, session.id, {
            type: 'output',
            data: {
                type: 'assistant',
                message: {
                    id: 'incremental-claude-message',
                    usage: { input_tokens: 5, output_tokens: 2 }
                }
            }
        })
        expect((await getUsageSummary(store, 'default', 'all')).totals.requests).toBe(1)

        store.messages.bumpMessageEpoch(session.id)
        expect((await getUsageSummary(store, 'default', 'all')).totals.requests).toBe(1)
        expect(afterSeqs).toEqual([0, 1, 0])
        store.close()
    })

    it('shares a paged transcript scan across concurrent ranges while yielding to other requests', async () => {
        const store = new Store(':memory:')
        try {
            const session = store.sessions.getOrCreateSession(
                'paged-usage-test', { path: '/tmp', host: 'test', flavor: 'claude' }, null, 'default'
            )
            for (let index = 0; index < 150; index += 1) {
                addAgentMessage(store, session.id, {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        message: { id: `reply-${index}`, usage: { input_tokens: 10, output_tokens: 2 } }
                    }
                })
            }
            store.messages.getMessagesAfterSeq = () => { throw new Error('Unexpected unbounded transcript scan') }
            store.usage.getEvents = () => { throw new Error('Unexpected unbounded usage event read') }
            const pageStarts: number[] = []
            const readPage = store.messages.getMessagesPage.bind(store.messages)
            store.messages.getMessagesPage = (sessionId, afterSeq, limit) => {
                pageStarts.push(afterSeq)
                return readPage(sessionId, afterSeq, limit)
            }

            let otherRequestRan = false
            const otherRequest = new Promise<void>(resolve => setImmediate(() => {
                otherRequestRan = true
                resolve()
            }))
            const [week, all] = await Promise.all([
                getUsageSummary(store, 'default', '7d'),
                getUsageSummary(store, 'default', 'all')
            ])
            expect(otherRequestRan).toBe(true)
            await otherRequest
            expect(pageStarts).toEqual([0, 64, 128])
            expect(week.totals.requests).toBe(150)
            expect(all.totals.totalTokens).toBe(1800)
        } finally {
            store.close()
        }
    })

    it('retains completed pages and the original cutoff while backdated messages arrive', async () => {
        const store = new Store(':memory:')
        try {
            const session = store.sessions.getOrCreateSession(
                'backdated-usage', { path: '/tmp', flavor: 'claude' }, null, 'default'
            )
            for (let index = 0; index < 140; index += 1) {
                addModelLessUsage(store, session.id, `initial-${index}`)
            }

            const readPage = store.messages.getMessagesPage.bind(store.messages)
            const pageStarts: number[] = []
            store.messages.getMessagesPage = (id, afterSeq, limit) => {
                pageStarts.push(afterSeq)
                return readPage(id, afterSeq, limit)
            }
            const epoch = store.messages.getMessageEpoch(session.id)
            const pendingSummary = getUsageSummary(store, 'default', 'all')
            await new Promise<void>(resolve => setImmediate(() => {
                for (let index = 0; index < 2; index += 1) {
                    store.messages.addMessage(session.id, {
                        role: 'agent',
                        content: { type: 'output', data: {
                            type: 'assistant',
                            message: { id: `backdated-${index}`, usage: { input_tokens: 1 } }
                        } }
                    }, undefined, undefined, Date.now() - 60_000 - index)
                }
                resolve()
            }))

            expect(store.messages.getMessageEpoch(session.id)).toBe(epoch + 2)
            expect((await pendingSummary).totals.requests).toBe(140)
            expect(pageStarts).toEqual([0, 64, 128])
            expect((await getUsageSummary(store, 'default', 'all')).totals.requests).toBe(142)
            expect(pageStarts).toEqual([0, 64, 128, 140])
            store.messages.addMessage(session.id, { role: 'user', content: 'backdated prompt' },
                undefined, undefined, Date.now() - 60_000)
            expect((await getUsageSummary(store, 'default', 'all')).totals.requests).toBe(142)
            expect(pageStarts).toEqual([0, 64, 128, 140, 142])
        } finally {
            store.close()
        }
    })

    it('finishes when replay of a stored stream row removes the captured transcript head', async () => {
        const store = new Store(':memory:')
        try {
            const session = store.sessions.getOrCreateSession(
                'usage-swept-head', { path: '/tmp', flavor: 'claude' }, null, 'default'
            )
            const text = (message: string, live?: true) => ({
                role: 'agent',
                content: {
                    type: AGENT_MESSAGE_PAYLOAD_TYPE,
                    data: { type: 'message', message, id: 'replayed-stream', streamSnapshot: true, live }
                }
            })
            const settled = text('stored final message')
            store.messages.addMessageSweepingLiveSnapshots(session.id, settled, 'stored-local-id')
            for (let index = 0; index < 140; index += 1) {
                addModelLessUsage(store, session.id, `retained-${index}`)
            }
            const latest = store.messages.addMessageSweepingLiveSnapshots(session.id, text('live', true))
            const getSessions = store.sessions.getSessionsByNamespace.bind(store.sessions)
            let scans = 0
            store.sessions.getSessionsByNamespace = namespace => {
                expect(++scans).toBeLessThan(8)
                return getSessions(namespace)
            }

            const pendingSummary = getUsageSummary(store, 'default', 'all')
            const swept = await new Promise<number>(resolve => setImmediate(() => {
                resolve(store.messages.addMessageSweepingLiveSnapshots(
                    session.id, settled, 'stored-local-id'
                ).sweptSnapshots)
            }))

            const summary = await pendingSummary
            expect(swept).toBe(1)
            expect(store.messages.getMaxSeq(session.id)).toBe(latest.message.seq - 1)
            expect(summary.totals.requests).toBe(140)
            addModelLessUsage(store, session.id, 'new-at-reused-sequence')
            expect(store.messages.getMaxSeq(session.id)).toBe(latest.message.seq)
            expect((await getUsageSummary(store, 'default', 'all')).totals.requests).toBe(141)
        } finally {
            store.close()
        }
    })

    it('restarts a paged scan if a rewind changes the transcript epoch', async () => {
        const store = new Store(':memory:')
        try {
            const session = store.sessions.getOrCreateSession(
                'usage-rewind-during-scan', { path: '/tmp', host: 'test', flavor: 'claude' }, null, 'default'
            )
            const message = (id: string) => ({
                role: 'agent',
                content: { type: 'output', data: { type: 'assistant', message: { id, usage: { input_tokens: 10 } } } }
            })
            store.messages.addMessage(session.id, message('kept'))
            store.messages.addMessage(session.id, message('removed'), 'rewind-point')
            for (let index = 0; index < 70; index += 1) {
                store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'prompt' } })
            }
            const rewind = new Promise<void>(resolve => setImmediate(() => {
                store.messages.truncateMessagesFromLocalId(session.id, 'rewind-point')
                resolve()
            }))
            const [summary] = await Promise.all([getUsageSummary(store, 'default', 'all'), rewind])
            expect(summary.totals.requests).toBe(1)
            expect(store.usage.getEvents([session.id]).map(event => event.sourceKey)).toEqual(['claude|kept'])
        } finally {
            store.close()
        }
    })

    it.each([false, true])('indexes history moved during a paged scan (merge already deleted source: %s)', async (deleteSource) => {
        const store = new Store(':memory:')
        try {
            const metadata = { path: '/tmp', host: 'test', flavor: 'claude' }
            const source = store.sessions.getOrCreateSession('usage-resume-source', metadata, null, 'default')
            for (let index = 0; index < 140; index += 1) {
                addModelLessUsage(store, source.id, `moved-${index}`)
            }

            const pendingSummary = getUsageSummary(store, 'default', 'all')
            const replacement = await new Promise<string>(resolve => setImmediate(() => {
                const target = store.sessions.getOrCreateSession('usage-resume-target', metadata, null, 'default')
                addModelLessUsage(store, target.id, 'existing')
                store.messages.mergeSessionMessages(source.id, target.id)
                store.usage.transferSession(source.id, target.id)
                if (deleteSource) {
                    store.sessionRedirects.record(source.id, target.id, 'default')
                    store.sessions.deleteSession(source.id, 'default')
                }
                resolve(target.id)
            }))

            const summary = await pendingSummary
            expect(summary.totals.requests).toBe(141)
            expect(summary.totals.sessions).toBe(1)
            expect(store.usage.getEvents([replacement])).toHaveLength(141)
        } finally {
            store.close()
        }
    })

    it('revalidates a previously indexed session if it rewinds during a later scan', async () => {
        const store = new Store(':memory:')
        try {
            const first = store.sessions.getOrCreateSession(
                'first-rewound-session', { path: '/tmp', host: 'test', flavor: 'claude' }, null, 'default'
            )
            const later = store.sessions.getOrCreateSession(
                'later-scanned-session', { path: '/tmp', host: 'test', flavor: 'claude' }, null, 'default'
            )
            addModelLessUsage(store, first.id, 'retained')
            store.messages.addMessage(first.id, { role: 'user', content: 'rewind from here' }, 'rewind-point')
            addModelLessUsage(store, first.id, 'discarded')
            addModelLessUsage(store, later.id, 'later')
            store.sessions.touchSessionUpdatedAt(first.id, Date.now() + 1000, 'default')

            const readPage = store.messages.getMessagesPage.bind(store.messages)
            let rewound = false
            store.messages.getMessagesPage = (id, afterSeq, limit) => {
                if (id === later.id && !rewound) {
                    expect(store.usage.getEvents([first.id])).toHaveLength(2)
                    rewound = true
                    store.messages.truncateMessagesFromLocalId(first.id, 'rewind-point')
                }
                return readPage(id, afterSeq, limit)
            }

            const summary = await getUsageSummary(store, 'default', 'all')
            expect(rewound).toBe(true)
            expect(summary.totals.requests).toBe(2)
            expect(summary.totals.sessions).toBe(2)
            expect(store.usage.getEvents([first.id]).map(event => event.sourceKey)).toEqual(['claude|retained'])
        } finally {
            store.close()
        }
    })

    it('catches up past the shared scan cutoff for a later summary request', async () => {
        const store = new Store(':memory:')
        try {
            const session = store.sessions.getOrCreateSession(
                'joined-usage-scan', { path: '/tmp', host: 'test', flavor: 'claude' }, null, 'default'
            )
            addModelLessUsage(store, session.id, 'original')
            for (let index = 0; index < 70; index += 1) {
                store.messages.addMessage(session.id, { role: 'user', content: 'prompt' })
            }
            const pageStarts: number[] = []
            const readPage = store.messages.getMessagesPage.bind(store.messages)
            store.messages.getMessagesPage = (id, afterSeq, limit) => {
                pageStarts.push(afterSeq)
                return readPage(id, afterSeq, limit)
            }

            const initial = getUsageSummary(store, 'default', '7d')
            expect(pageStarts).toEqual([0])
            addModelLessUsage(store, session.id, 'new')
            const [initialSummary, laterSummary, anotherRange] = await Promise.all([
                initial,
                getUsageSummary(store, 'default', '30d'),
                getUsageSummary(store, 'default', 'all')
            ])
            expect(initialSummary.totals.requests).toBe(1)
            expect(laterSummary.totals.requests).toBe(2)
            expect(anotherRange.totals.requests).toBe(2)
            expect(pageStarts).toEqual([0, 64, 71])
        } finally {
            store.close()
        }
    })

    it('uses the current fallback model when an earlier session yields before a model switch', async () => {
        const store = new Store(':memory:')
        try {
            const first = store.sessions.getOrCreateSession(
                'first-long-session', { path: '/tmp', host: 'test', flavor: 'claude' }, null, 'default'
            )
            const later = store.sessions.getOrCreateSession(
                'later-model-switch', { path: '/tmp', host: 'test', flavor: 'claude' }, null, 'default', 'old-model'
            )
            for (let index = 0; index < 70; index += 1) {
                store.messages.addMessage(first.id, { role: 'user', content: 'prompt' })
            }
            store.sessions.touchSessionUpdatedAt(first.id, Date.now() + 1000, 'default')
            const modelSwitch = new Promise<void>(resolve => setImmediate(() => {
                store.sessions.setSessionModel(later.id, 'new-model', 'default')
                addModelLessUsage(store, later.id, 'new-model-usage')
                resolve()
            }))

            const [summary] = await Promise.all([getUsageSummary(store, 'default', 'all'), modelSwitch])
            expect(summary.byModel).toEqual([expect.objectContaining({ key: 'new-model', requests: 1 })])
            expect(store.usage.getEvents([later.id])[0]?.model).toBe('new-model')
        } finally {
            store.close()
        }
    })

    it('removes usage from transcript history discarded by a rewind', async () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession(
            'rewound-usage-test',
            { path: '/tmp', host: 'test', flavor: 'claude' },
            null,
            'default',
            'test-model'
        )
        const claudeUsage = (id: string) => ({
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: { id, usage: { input_tokens: 10, output_tokens: 2 } }
                }
            }
        })

        store.messages.addMessage(session.id, claudeUsage('kept-message'))
        store.messages.addMessage(
            session.id,
            { role: 'user', content: { type: 'text', text: 'retry this' } },
            'rewind-point'
        )
        store.messages.addMessage(session.id, claudeUsage('discarded-message'))
        expect((await getUsageSummary(store, 'default', 'all')).totals.requests).toBe(2)

        const result = store.messages.truncateMessagesFromLocalId(session.id, 'rewind-point')
        expect(result.deleted).toBe(2)
        expect((await getUsageSummary(store, 'default', 'all')).totals.requests).toBe(1)
        expect(store.usage.getEvents([session.id])).toHaveLength(1)
        store.close()
    })

    it('does not deduplicate matching Codex turns from different sessions', async () => {
        const store = new Store(':memory:')
        for (const [sessionId, threadId] of [['codex-session-1', 'thread-1'], ['codex-session-2', 'thread-2']] as const) {
            const session = store.sessions.getOrCreateSession(
                sessionId,
                { path: '/tmp', host: 'test', flavor: 'codex' },
                null,
                'default',
                'test-model'
            )
            addAgentMessage(store, session.id, {
                type: 'codex',
                data: {
                    type: 'token_count',
                    thread_id: threadId,
                    turn_id: 'matching-turn',
                    scope_role: 'parent',
                    info: {
                        total_token_usage: { input_tokens: 100, output_tokens: 10, cached_input_tokens: 80 },
                        last_token_usage: { input_tokens: 100, output_tokens: 10, cached_input_tokens: 80 }
                    }
                }
            })
        }

        const result = await getUsageSummary(store, 'default', 'all')
        expect(result.totals.requests).toBe(2)
        expect(result.totals.totalTokens).toBe(220)
        store.close()
    })

    it('deduplicates repeated cumulative snapshots without thread metadata', async () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession(
            'imported-codex-usage-test',
            { path: '/tmp', host: 'test', flavor: 'codex' },
            null,
            'default',
            'test-model'
        )
        const snapshots = [
            {
                total: { inputTokens: 100, outputTokens: 10, cachedInputTokens: 80 },
                last: { inputTokens: 100, outputTokens: 10, cachedInputTokens: 80 }
            },
            {
                total: { inputTokens: 140, outputTokens: 15, cachedInputTokens: 100 },
                last: { inputTokens: 40, outputTokens: 5, cachedInputTokens: 20 }
            }
        ]
        for (const info of [...snapshots, ...snapshots]) {
            addAgentMessage(store, session.id, {
                type: 'codex',
                data: { type: 'token_count', info }
            })
        }

        const result = await getUsageSummary(store, 'default', 'all')
        expect(result.totals.requests).toBe(2)
        expect(result.totals.inputTokens).toBe(140)
        expect(result.totals.outputTokens).toBe(15)
        expect(result.totals.uncachedTokens).toBe(55)
        store.close()
    })

    it('excludes pre-HAPI Codex transcript usage from imported sessions', async () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession(
            'resumed-codex-usage-test',
            {
                path: '/tmp',
                host: 'test',
                flavor: 'codex',
                codexSessionId: 'forked-thread',
                codexSourceSessionId: 'imported-thread'
            },
            null,
            'default',
            'test-model'
        )

        addAgentMessage(store, session.id, {
            type: 'codex',
            data: {
                type: 'token_count',
                info: {
                    total_token_usage: { input_tokens: 1_000_000, output_tokens: 10_000, cached_input_tokens: 900_000 },
                    last_token_usage: { input_tokens: 100_000, output_tokens: 1_000, cached_input_tokens: 90_000 }
                }
            }
        })
        addAgentMessage(store, session.id, {
            type: 'codex',
            data: {
                type: 'token_count',
                thread_id: 'forked-thread',
                turn_id: 'managed-turn',
                info: {
                    total_token_usage: { input_tokens: 1_100_000, output_tokens: 11_000, cached_input_tokens: 990_000 },
                    last_token_usage: { input_tokens: 100_000, output_tokens: 1_000, cached_input_tokens: 90_000 }
                }
            }
        })

        const result = await getUsageSummary(store, 'default', 'all')
        expect(result.totals.requests).toBe(1)
        expect(result.totals.totalTokens).toBe(101_000)
        expect(result.totals.uncachedTokens).toBe(11_000)
        store.close()
    })

    it('excludes transcript replay events explicitly marked by the CLI', async () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession(
            'marked-codex-history-test',
            { path: '/tmp', host: 'test', flavor: 'codex' },
            null,
            'default',
            'test-model'
        )

        addAgentMessage(store, session.id, {
            type: 'codex',
            data: {
                type: 'token_count',
                hapiUsageScope: 'imported-history',
                info: {
                    total_token_usage: { input_tokens: 1_000_000, output_tokens: 10_000 },
                    last_token_usage: { input_tokens: 100_000, output_tokens: 1_000 }
                }
            }
        })
        addAgentMessage(store, session.id, {
            type: 'codex',
            data: {
                type: 'token_count',
                hapiUsageScope: 'managed',
                thread_id: 'resumed-thread',
                info: {
                    total_token_usage: { input_tokens: 1_100_000, output_tokens: 11_000 },
                    last_token_usage: { input_tokens: 100_000, output_tokens: 1_000 }
                }
            }
        })

        const result = await getUsageSummary(store, 'default', 'all')
        expect(result.totals.requests).toBe(1)
        expect(result.totals.totalTokens).toBe(101_000)
        store.close()
    })

    it('keeps usage counted once when session history is merged', async () => {
        const store = new Store(':memory:')
        const source = store.sessions.getOrCreateSession(
            'usage-merge-source',
            { path: '/tmp', host: 'test', flavor: 'claude' },
            null,
            'default',
            'test-model'
        )
        const target = store.sessions.getOrCreateSession(
            'usage-merge-target',
            { path: '/tmp', host: 'test', flavor: 'claude' },
            null,
            'default',
            'test-model'
        )
        addAgentMessage(store, source.id, {
            type: 'output',
            data: {
                type: 'assistant',
                message: {
                    id: 'moved-claude-message',
                    usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 80 }
                }
            }
        })
        expect((await getUsageSummary(store, 'default', 'all')).totals.requests).toBe(1)

        const moved = store.messages.mergeSessionMessages(source.id, target.id)
        expect(moved.moved).toBe(1)
        store.usage.transferSession(source.id, target.id)

        const result = await getUsageSummary(store, 'default', 'all')
        expect(result.totals.requests).toBe(1)
        expect(store.usage.getEvents([source.id])).toEqual([])
        expect(store.usage.getEvents([target.id])).toHaveLength(1)
        store.close()
    })

    it('extracts Antigravity (agy) round-summary token usage with inclusive input tokens', async () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession(
            'agy-usage-test',
            { path: '/tmp', host: 'test', flavor: 'agy' },
            null,
            'default',
            'gemini-3.1-pro-high'
        )

        addAgentMessage(store, session.id, {
            type: 'codex',
            data: {
                type: 'round-summary',
                summary: {
                    provider: 'agy',
                    model: 'gemini-3.1-pro-high',
                    agy_usage: {
                        input_tokens: 1000,
                        output_tokens: 200,
                        cache_read_tokens: 800
                    }
                }
            }
        })

        const result = await getUsageSummary(store, 'default', 'all')
        expect(result.totals.requests).toBe(1)
        expect(result.totals.inputTokens).toBe(1800)
        expect(result.totals.outputTokens).toBe(200)
        expect(result.totals.cacheReadTokens).toBe(800)
        expect(result.totals.totalTokens).toBe(2000)
        expect(result.totals.uncachedTokens).toBe(1200)
        expect(result.byAgent.find((row) => row.key === 'agy')?.totalTokens).toBe(2000)
        expect(result.byModel.find((row) => row.key === 'gemini-3.1-pro-high')?.totalTokens).toBe(2000)
        store.close()
    })

    it('reindexes historical Antigravity messages when upgrading a pre-parser_version usage_scan_state', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-agy-upgrade-'))
        const dbPath = join(dir, 'hapi.db')
        try {
            const initialStore = new Store(dbPath)
            const session = initialStore.sessions.getOrCreateSession(
                'agy-upgrade-test',
                { path: '/tmp', host: 'test', flavor: 'agy' },
                null,
                'default',
                'gemini-3.1-pro-high'
            )
            addAgentMessage(initialStore, session.id, {
                type: 'codex',
                data: {
                    type: 'round-summary',
                    summary: {
                        provider: 'agy',
                        model: 'gemini-3.1-pro-high',
                        agy_usage: {
                            input_tokens: 500,
                            output_tokens: 100,
                            cache_read_tokens: 300
                        }
                    }
                }
            })
            initialStore.close()

            // Simulate a database whose usage_scan_state was created before parser_version existed
            // and already scanned past seq 1 without indexing the Antigravity round-summary message.
            const rawDb = new Database(dbPath, { readwrite: true })
            rawDb.exec(`
                DROP TABLE usage_scan_state;
                CREATE TABLE usage_scan_state (
                    session_id TEXT PRIMARY KEY,
                    message_epoch INTEGER NOT NULL DEFAULT 0,
                    last_seq INTEGER NOT NULL DEFAULT 0
                );
                DELETE FROM usage_events;
            `)
            rawDb.prepare('INSERT INTO usage_scan_state (session_id, message_epoch, last_seq) VALUES (?, 0, 1)')
                .run(session.id)
            rawDb.close()

            const upgradedStore = new Store(dbPath)
            const summary = await getUsageSummary(upgradedStore, 'default', 'all')
            expect(summary.totals.requests).toBe(1)
            expect(summary.totals.inputTokens).toBe(800)
            expect(summary.totals.outputTokens).toBe(100)
            expect(summary.totals.cacheReadTokens).toBe(300)
            expect(summary.totals.totalTokens).toBe(900)
            expect(summary.totals.uncachedTokens).toBe(600)
            upgradedStore.close()
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('skips zero-token Antigravity context token_count events and counts only round-summary usage', async () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession(
            'agy-context-only-test',
            { path: '/tmp', host: 'test', flavor: 'agy' },
            null,
            'default',
            'gemini-4-argon-medium'
        )

        addAgentMessage(store, session.id, {
            type: 'codex',
            data: {
                type: 'token_count',
                model: 'gemini-4-argon-medium',
                info: {
                    total: { inputTokens: 0, outputTokens: 0 },
                    contextTokens: 10704,
                    modelContextWindow: 1048576
                }
            }
        })
        addAgentMessage(store, session.id, {
            type: 'codex',
            data: {
                type: 'round-summary',
                summary: {
                    provider: 'agy',
                    model: 'gemini-4-argon-medium',
                    agy_usage: {
                        input_tokens: 10664,
                        output_tokens: 40,
                        cache_read_tokens: 0
                    }
                }
            }
        })

        const result = await getUsageSummary(store, 'default', 'all')
        expect(result.totals.requests).toBe(1)
        expect(result.totals.inputTokens).toBe(10664)
        expect(result.totals.outputTokens).toBe(40)
        expect(result.totals.totalTokens).toBe(10704)
        store.close()
    })
})
