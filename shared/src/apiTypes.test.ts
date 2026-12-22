import { describe, expect, it } from 'vitest'
import {
    ClearOpencodeSessionCallbackRequestSchema,
    ClearOpencodeSessionResponseSchema,
    HubSettingsResponseSchema,
    ListCodexSessionsRpcResponseSchema,
    ListPiSessionsRpcResponseSchema,
    MessagesQuerySchema,
    SendMessageRequestSchema,
    UpdateHubSettingsRequestSchema,
    isSessionId
} from './apiTypes'

describe('ListCodexSessionsRpcResponseSchema', () => {
    it('preserves Codex session messages when parsing runner RPC responses', () => {
        const parsed = ListCodexSessionsRpcResponseSchema.parse({
            success: true,
            sessions: [{
                id: 'codex-session-id',
                title: 'Codex Session',
                file: '/home/user/.codex/sessions/session.jsonl',
                modifiedAt: 1_000,
                messages: [{
                    role: 'user',
                    content: {
                        type: 'text',
                        text: 'hello'
                    },
                    meta: {
                        sentFrom: 'cli'
                    }
                }]
            }]
        })

        expect(parsed.success).toBe(true)
        if (parsed.success) {
            expect(parsed.sessions[0]?.messages).toHaveLength(1)
        }
    })
})

describe('CliImportedMessageMetaSchema (#2853)', () => {
    it('preserves optional uuid/parentUuid on user projection meta', async () => {
        const { CliImportedMessageMetaSchema, CodexImportedMessageSchema } = await import('./apiTypes')
        expect(CliImportedMessageMetaSchema.parse({
            sentFrom: 'cli',
            uuid: '11111111-1111-1111-1111-111111111111',
            parentUuid: null
        })).toEqual({
            sentFrom: 'cli',
            uuid: '11111111-1111-1111-1111-111111111111',
            parentUuid: null
        })
        expect(CodexImportedMessageSchema.parse({
            role: 'user',
            content: { type: 'text', text: 'hi' },
            meta: {
                sentFrom: 'cli',
                uuid: '11111111-1111-1111-1111-111111111111',
                parentUuid: '00000000-0000-0000-0000-000000000000'
            }
        }).meta).toEqual({
            sentFrom: 'cli',
            uuid: '11111111-1111-1111-1111-111111111111',
            parentUuid: '00000000-0000-0000-0000-000000000000'
        })
    })
})

describe('ListPiSessionsRpcResponseSchema', () => {
    it('preserves stable Pi entry and local ids', () => {
        const parsed = ListPiSessionsRpcResponseSchema.parse({
            success: true,
            sessions: [{
                id: 'pi-session-id',
                title: 'Pi Session',
                file: '/home/user/.pi/agent/sessions/session.jsonl',
                modifiedAt: 1_000,
                messageCount: 1,
                activeEntryIds: ['entry-1'],
                messages: [{
                    localId: 'pi:pi-session-id:entry-1:user',
                    entryId: 'entry-1',
                    parentEntryId: null,
                    createdAt: 900,
                    content: {
                        role: 'user',
                        content: { type: 'text', text: 'hello' },
                        meta: { sentFrom: 'cli' }
                    }
                }]
            }]
        })

        expect(parsed.success).toBe(true)
        if (parsed.success) expect(parsed.sessions[0]?.messages?.[0]?.entryId).toBe('entry-1')
    })
})

describe('ClearOpencodeSessionResponseSchema', () => {
    it('requires the new HAPI session identity', () => {
        expect(ClearOpencodeSessionResponseSchema.parse({ ok: true, sessionId: 'fresh-session' })).toEqual({
            ok: true,
            sessionId: 'fresh-session'
        })
    })
})

describe('ClearOpencodeSessionCallbackRequestSchema', () => {
    it('requires the reservation identity', () => {
        expect(ClearOpencodeSessionCallbackRequestSchema.parse({ replacementSessionId: 'fresh-session' })).toEqual({
            replacementSessionId: 'fresh-session'
        })
        expect(ClearOpencodeSessionCallbackRequestSchema.safeParse({}).success).toBe(false)
    })
})

describe('MessagesQuerySchema', () => {
    it('parses a forward cursor with a bounded snapshot and epoch', () => {
        expect(MessagesQuerySchema.parse({
            afterAt: '1000',
            afterSeq: '10',
            untilAt: '2000',
            untilSeq: '20',
            epoch: '3',
            limit: '200'
        })).toEqual({
            afterAt: 1000,
            afterSeq: 10,
            untilAt: 2000,
            untilSeq: 20,
            epoch: 3,
            limit: 200
        })
    })

    it('rejects mixed before and after directions', () => {
        expect(MessagesQuerySchema.safeParse({
            beforeAt: 1000,
            beforeSeq: 10,
            afterAt: 2000,
            afterSeq: 20
        }).success).toBe(false)
    })

    it('rejects an unpaired or unscoped until cursor', () => {
        expect(MessagesQuerySchema.safeParse({ untilAt: 2000, untilSeq: 20 }).success).toBe(false)
        expect(MessagesQuerySchema.safeParse({ afterAt: 1000, afterSeq: 10, untilAt: 2000 }).success).toBe(false)
    })

    it('rejects epoch without a forward cursor', () => {
        expect(MessagesQuerySchema.safeParse({ epoch: 1 }).success).toBe(false)
    })
})

describe('SendMessageRequestSchema deliveryMode', () => {
    it('accepts queue and steer delivery modes while leaving the field optional', () => {
        expect(SendMessageRequestSchema.parse({ text: 'queue' }).deliveryMode).toBeUndefined()
        expect(SendMessageRequestSchema.parse({ text: 'steer', deliveryMode: 'steer' }).deliveryMode).toBe('steer')
        expect(SendMessageRequestSchema.parse({ text: 'queue', deliveryMode: 'queue' }).deliveryMode).toBe('queue')
    })

    it('rejects scheduled steer delivery', () => {
        const parsed = SendMessageRequestSchema.safeParse({
            text: 'later',
            localId: 'scheduled-steer',
            scheduledAt: Date.now() + 60_000,
            deliveryMode: 'steer'
        })

        expect(parsed.success).toBe(false)
        if (!parsed.success) {
            expect(parsed.error.issues.some((issue) => issue.path[0] === 'deliveryMode')).toBe(true)
            expect(parsed.error.issues.some((issue) => issue.message.includes('cannot use steer'))).toBe(true)
        }
    })
})

/**
 * Silent-merge guard for HubSettings update refine (tiann/hapi#271).
 * Fork absorb can auto-merge `apiTypes.ts` while dropping one adjacent
 * `|| data.<field> !== undefined` clause - clean build, one setting stops
 * round-tripping. Every shape key must alone satisfy the refine; when both
 * agentTitlePolicy and autoBridgeTransientModelErrors exist, both must.
 */
describe('UpdateHubSettingsRequestSchema refine survival', () => {
    const sampleByField: Record<string, unknown> = {
        sessionSummaryContract: true,
        sessionSummaryInChat: true,
        autoBridgeTransientModelErrors: true,
        translateInputByDefault: true,
        followUpDefault: 'queue',
        agentTitlePolicy: 'name_once',
        peerSpawnDefaults: { agent: 'claude' },
        sessionStartTimeoutMs: 60_000
    }

    it('rejects an empty patch', () => {
        expect(UpdateHubSettingsRequestSchema.safeParse({}).success).toBe(false)
    })

    it('accepts every declared update field alone', () => {
        const fields = Object.keys(UpdateHubSettingsRequestSchema.shape)
        expect(fields.length).toBeGreaterThan(0)
        for (const field of fields) {
            const sample = sampleByField[field]
            expect(sample, `missing sample for UpdateHubSettings field ${field}`).toBeDefined()
            const parsed = UpdateHubSettingsRequestSchema.safeParse({ [field]: sample })
            expect(parsed.success, `refine dropped lone field ${field}`).toBe(true)
            if (parsed.success) {
                expect(parsed.data).toEqual({ [field]: sample })
            }
        }
    })

    it('keeps agentTitlePolicy and autoBridgeTransientModelErrors when both exist', () => {
        const updateFields = new Set(Object.keys(UpdateHubSettingsRequestSchema.shape))
        const responseFields = new Set(Object.keys(HubSettingsResponseSchema.shape))
        const hasTitle = updateFields.has('agentTitlePolicy')
        const hasBridge = updateFields.has('autoBridgeTransientModelErrors')

        expect(hasTitle).toBe(true)
        expect(responseFields.has('agentTitlePolicy')).toBe(true)

        expect(UpdateHubSettingsRequestSchema.safeParse({
            agentTitlePolicy: 'name_once'
        }).success).toBe(true)

        // Present after upstream absorb / on feat tip; absent on pre-absorb soup.
        if (!hasBridge) {
            expect(responseFields.has('autoBridgeTransientModelErrors')).toBe(false)
            return
        }

        expect(responseFields.has('autoBridgeTransientModelErrors')).toBe(true)
        expect(UpdateHubSettingsRequestSchema.safeParse({
            autoBridgeTransientModelErrors: true
        }).success).toBe(true)
        expect(UpdateHubSettingsRequestSchema.safeParse({
            agentTitlePolicy: 'name_once',
            autoBridgeTransientModelErrors: true
        }).success).toBe(true)
    })
})

describe('isSessionId', () => {
    it('accepts UUIDs and rejects free-form strings', () => {
        expect(isSessionId('6212dae5-8a60-4284-b7a5-c09aa3571ce4')).toBe(true)
        expect(isSessionId('not-a-uuid')).toBe(false)
        expect(isSessionId('')).toBe(false)
    })
})

describe('SendMessageRequestSchema peer provenance', () => {
    it('strips all source-attribution fields from web message bodies', () => {
        const forgedInput = {
            text: 'nudge',
            peer: {
                sourceSessionId: '6212dae5-8a60-4284-b7a5-c09aa3571ce4',
                sourceName: 'Review watcher'
            },
            sourceSessionId: '6212dae5-8a60-4284-b7a5-c09aa3571ce4',
            sentFrom: 'peer'
        }
        const forged = SendMessageRequestSchema.parse(forgedInput)
        expect(forged).toEqual({ text: 'nudge' })
        expect('peer' in forged).toBe(false)
    })
})
