import { beforeEach, describe, expect, it } from 'vitest'
import { HARD_LOCAL_TRANSCRIPT_MAX_RESPONSE_BYTES, type LocalTranscript } from '@hapi/protocol/localTranscript'
import { clearLocalSessionSources, getLocalSessionSource, listLocalSessionFlavors, registerLocalSessionSource } from './registry'
import { registerLocalSessionHandlers } from './rpcHandlers'
import { createAgyLocalSessionSource, measureEncodedRpcAckBytes, sliceAgyTranscriptPage } from './sources/agy'
import type { CliLocalSessionSource, LocalSessionHandlerDeps } from './types'

const transcript: LocalTranscript = {
    flavor: 'pi',
    id: 'pi-1',
    title: 'Pi session',
    cwd: '/tmp/project',
    file: '/tmp/pi-1.jsonl',
    modifiedAt: 1,
    messages: []
}

function source(flavor: CliLocalSessionSource['flavor'], items: LocalTranscript[] = [transcript]): CliLocalSessionSource {
    return {
        flavor,
        list: (params) => params.sessionIds
            ? items.filter((item) => params.sessionIds!.includes(item.id)).map((item) => ({ ...item, messages: [] }))
            : items
    }
}

function deps(overrides: Partial<LocalSessionHandlerDeps> = {}): LocalSessionHandlerDeps & { calls: unknown[] } {
    const calls: unknown[] = []
    return {
        calls,
        registerHandler: (method, handler) => calls.push({ method, handler }),
        resolveForCheck: async (path) => path,
        isWithinSpawnRoots: () => true,
        isSessionWithinWorkspaceRoots: async () => true,
        ...overrides
    }
}

describe('local session registry', () => {
    beforeEach(() => {
        clearLocalSessionSources()
    })

    it('stores one source per flavor and reports registered flavors', () => {
        registerLocalSessionSource(source('pi'))
        registerLocalSessionSource(source('pi'))
        registerLocalSessionSource(source('opencode'))
        expect(getLocalSessionSource('pi')?.flavor).toBe('pi')
        expect(getLocalSessionSource('claude')).toBeNull()
        expect(listLocalSessionFlavors()).toEqual(['pi', 'opencode'])
    })
})

describe('ListLocalSessions RPC handler', () => {
    beforeEach(() => {
        clearLocalSessionSources()
    })

    function handlerResult(depsOverrides: Partial<LocalSessionHandlerDeps> = {}, params: unknown) {
        const harness = deps(depsOverrides)
        registerLocalSessionHandlers(harness)
        const registered = harness.calls[0] as { method: string; handler: (params: unknown) => Promise<unknown> }
        return { harness, response: registered.handler(params) as Promise<{ success: boolean; error?: string; sessions?: unknown[] }> }
    }

    it('returns summaries when no ids are requested and filters by workspace roots', async () => {
        registerLocalSessionSource(source('pi', [transcript, { ...transcript, id: 'pi-2', cwd: '/outside' }]))
        const { response } = handlerResult({
            isSessionWithinWorkspaceRoots: async (session) => session.cwd !== '/outside'
        }, { flavor: 'pi' })
        const result = await response
        expect(result.success).toBe(true)
        expect(result.sessions?.map((session) => (session as LocalTranscript).id)).toEqual(['pi-1'])
    })

    it('returns transcripts for requested ids', async () => {
        registerLocalSessionSource(source('pi', [transcript, { ...transcript, id: 'pi-2' }]))
        const { response } = handlerResult({}, { flavor: 'pi', sessionIds: ['pi-2'] })
        const result = await response
        expect(result.success).toBe(true)
        expect(result.sessions?.length).toBe(1)
        expect((result.sessions?.[0] as LocalTranscript).messages).toEqual([])
    })

    it('rejects a cwd outside the workspace roots before reading the disk', async () => {
        registerLocalSessionSource(source('pi'))
        const { response } = handlerResult({
            isWithinSpawnRoots: () => false
        }, { flavor: 'pi', cwd: '/etc' })
        const result = await response
        expect(result.success).toBe(false)
        expect(result.error).toBe('Path is outside workspace roots')
    })

    it('fails closed for unknown flavors and malformed requests', async () => {
        const missing = await (await handlerResult({}, { flavor: 'codex' })).response
        expect(missing.success).toBe(false)

        const malformed = await (await handlerResult({}, { flavor: 'nope' })).response
        expect(malformed.success).toBe(false)
        expect(malformed.error).toBe('Invalid local sessions request')
    })

    it('registers exactly one RPC method', () => {
        const { harness } = { harness: (() => {
            const h = deps()
            registerLocalSessionHandlers(h)
            return h
        })() }
        expect(harness.calls).toHaveLength(1)
        expect((harness.calls[0] as { method: string }).method).toBe('listLocalSessions')
    })

    it('pages Antigravity transcripts within double-encoded Socket.IO RPC ack limits, truncates oversized agent outputs, and surfaces acpResumeSupported', async () => {
        const escapeHeavyOutput = Array.from({ length: 120 }, (_, idx) => `line-${idx}: "quoted"\n\\path\\item`).join('\n')
        const oversizedAgentOutput = `header\n${'X'.repeat(80_000)}\nfooter`

        const agySource = createAgyLocalSessionSource({
            probeAcpSupported: async () => false,
            listSummaries: async () => [{
                id: 'agy-escape',
                title: 'Escape-heavy AGY session',
                lastUserMessage: 'run build',
                cwd: '/tmp/project',
                file: '/tmp/agy-escape/transcript.jsonl',
                modifiedAt: 42,
                messageCount: 5
            }],
            listWithMessagesByIds: async () => [{
                id: 'agy-escape',
                title: 'Escape-heavy AGY session',
                lastUserMessage: 'run build',
                cwd: '/tmp/project',
                file: '/tmp/agy-escape/transcript.jsonl',
                modifiedAt: 42,
                messageCount: 5,
                messages: [
                    {
                        localId: 'agy:agy-escape:step:0:0',
                        anchor: 'step:0:0',
                        createdAt: 100,
                        content: { role: 'user' as const, content: { type: 'text' as const, text: 'run build' }, meta: { sentFrom: 'cli' as const } }
                    },
                    ...Array.from({ length: 3 }, (_, i) => ({
                        localId: `agy:agy-escape:step:${i + 1}:0`,
                        anchor: `step:${i + 1}:0`,
                        createdAt: 101 + i,
                        content: {
                            role: 'agent' as const,
                            content: { type: 'codex' as const, data: { type: 'tool-call-result', callId: `c-${i}`, output: escapeHeavyOutput } },
                            meta: { sentFrom: 'cli' as const }
                        }
                    })),
                    {
                        localId: 'agy:agy-escape:step:4:0',
                        anchor: 'step:4:0',
                        createdAt: 105,
                        content: {
                            role: 'agent' as const,
                            content: { type: 'codex' as const, data: { type: 'tool-call-result', callId: 'c-big', output: oversizedAgentOutput } },
                            meta: { sentFrom: 'cli' as const }
                        }
                    }
                ]
            }]
        })

        registerLocalSessionSource(agySource)
        const harness = deps()
        registerLocalSessionHandlers(harness)
        const registered = harness.calls[0] as {
            method: string
            handler: (params: unknown) => Promise<{ success: boolean; error?: string; sessions?: LocalTranscript[] }>
        }

        const summaryRes = await registered.handler({ flavor: 'agy' })
        expect(summaryRes.success).toBe(true)
        expect(summaryRes.sessions?.[0]?.extra).toEqual({ acpResumeSupported: false })

        // Budget large enough for 1 truncated/escaped message per page, forcing multi-page slicing
        // while verifying the double-encoded Socket.IO ack frame never exceeds pageLimit!
        const pageLimit = 72_000
        const collected: LocalTranscript['messages'] = []
        let offset = 0
        let pageCount = 0
        let revision: string | undefined
        for (;;) {
            const res = await registered.handler({
                flavor: 'agy',
                sessionIds: ['agy-escape'],
                messageOffset: offset,
                maxResponseBytes: pageLimit
            })
            expect(res.success).toBe(true)
            const doubleEncodedBytes = Buffer.byteLength(JSON.stringify([JSON.stringify(res)]), 'utf8')
            expect(doubleEncodedBytes).toBeLessThanOrEqual(pageLimit)
            expect(measureEncodedRpcAckBytes(res)).toBeLessThanOrEqual(pageLimit)
            const page = res.sessions![0]!
            expect(page.transcriptRevision).toBeTruthy()
            revision ??= page.transcriptRevision
            expect(page.transcriptRevision).toBe(revision)
            collected.push(...page.messages)
            pageCount += 1
            if (page.nextMessageOffset === undefined) {
                expect(page.totalMessages).toBe(5)
                break
            }
            expect(page.nextMessageOffset).toBeGreaterThan(offset)
            offset = page.nextMessageOffset
        }

        expect(pageCount).toBeGreaterThan(1)
        expect(collected).toHaveLength(5)
        const truncatedTail = collected[4]?.content as { content?: { data?: { output?: string } } }
        expect(truncatedTail.content?.data?.output).toContain('[hapi: truncated ')

        // Single huge user message >40MB hard cap fails closed with per-session importError rather than blowing the socket limit.
        const huge: LocalTranscript = {
            flavor: 'agy',
            id: 'agy-huge',
            title: 'Huge',
            cwd: '/tmp/project',
            file: '/tmp/agy-huge/transcript.jsonl',
            modifiedAt: 1,
            messages: [{
                id: 'agy:agy-huge:step:0:0',
                createdAt: 1,
                anchor: 'step:0:0',
                content: {
                    role: 'user',
                    content: { type: 'text', text: 'Z'.repeat(HARD_LOCAL_TRANSCRIPT_MAX_RESPONSE_BYTES + 1024) },
                    meta: { sentFrom: 'cli' }
                }
            }]
        }
        const hugePage = sliceAgyTranscriptPage(huge, 0, HARD_LOCAL_TRANSCRIPT_MAX_RESPONSE_BYTES)
        expect(hugePage.messages).toEqual([])
        expect(hugePage.extra).toEqual({
            importError: 'Antigravity transcript message exceeds maximum RPC payload limit'
        })
    })
})