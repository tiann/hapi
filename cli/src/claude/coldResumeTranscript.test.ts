import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    buildClaudeTranscriptLinesFromHubMessages,
    ensureClaudeTranscriptFromHub,
    fetchAllHubMessagesForColdResume
} from './coldResumeTranscript'

const SESSION_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const CWD = '/tmp/project'

function hubUser(
    text: string,
    createdAt = 1_000,
    extras: { localId?: string | null; invokedAt?: number | null } = {}
) {
    return {
        seq: 0,
        createdAt,
        localId: extras.localId,
        invokedAt: extras.invokedAt,
        content: {
            role: 'user' as const,
            content: { type: 'text' as const, text },
            meta: { sentFrom: 'cli' }
        }
    }
}

function hubRaw(data: Record<string, unknown>, createdAt = 2_000) {
    return {
        seq: 0,
        createdAt,
        content: {
            role: 'agent' as const,
            content: { type: 'output' as const, data },
            meta: { sentFrom: 'cli' }
        }
    }
}

describe('buildClaudeTranscriptLinesFromHubMessages', () => {
    it('reconstitutes a user+assistant chain by recovering the user uuid from the next parentUuid', () => {
        const userUuid = '11111111-1111-1111-1111-111111111111'
        const assistantUuid = '22222222-2222-2222-2222-222222222222'
        const lines = buildClaudeTranscriptLinesFromHubMessages([
            { ...hubUser('say lol', 1_000), seq: 1 },
            {
                ...hubRaw({
                    type: 'assistant',
                    uuid: assistantUuid,
                    parentUuid: userUuid,
                    sessionId: SESSION_ID,
                    cwd: CWD,
                    timestamp: '2025-01-01T00:00:01.000Z',
                    message: { role: 'assistant', content: [{ type: 'text', text: 'lol' }] }
                }, 1_001),
                seq: 2
            }
        ], { sessionId: SESSION_ID, cwd: CWD })

        expect(lines).toHaveLength(2)
        expect(lines[0]).toMatchObject({
            type: 'user',
            uuid: userUuid,
            parentUuid: null,
            sessionId: SESSION_ID,
            message: { role: 'user', content: 'say lol' }
        })
        expect(lines[1]).toMatchObject({
            type: 'assistant',
            uuid: assistantUuid,
            parentUuid: userUuid
        })
    })

    it('binds queued hub prompts FIFO to later unclaimed parentUuids (multi-prompt before assistants)', () => {
        const u1 = '11111111-1111-1111-1111-111111111111'
        const u2 = '22222222-2222-2222-2222-222222222222'
        const a1 = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
        const a2 = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
        const lines = buildClaudeTranscriptLinesFromHubMessages([
            { ...hubUser('first', 1), seq: 1 },
            { ...hubUser('second', 2), seq: 2 },
            {
                ...hubRaw({
                    type: 'assistant', uuid: a1, parentUuid: u1,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'one' }] }
                }, 3),
                seq: 3
            },
            {
                ...hubRaw({
                    type: 'assistant', uuid: a2, parentUuid: u2,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'two' }] }
                }, 4),
                seq: 4
            }
        ], { sessionId: SESSION_ID, cwd: CWD })

        expect(lines.map((line) => ('uuid' in line ? line.uuid : null))).toEqual([u1, a1, u2, a2])
        expect(lines[0]).toMatchObject({ type: 'user', uuid: u1, message: { content: 'first' } })
        expect(lines[2]).toMatchObject({ type: 'user', uuid: u2, message: { content: 'second' } })
    })

    it('keeps raw non-external user rows (tool results) verbatim and still recovers later hub prompts', () => {
        const firstUser = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
        const as1 = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
        const toolUser = 'cccccccc-cccc-cccc-cccc-cccccccccccc'
        const as2 = 'dddddddd-dddd-dddd-dddd-dddddddddddd'
        const secondUser = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee'
        const as3 = 'ffffffff-ffff-ffff-ffff-ffffffffffff'

        const lines = buildClaudeTranscriptLinesFromHubMessages([
            { ...hubUser('first', 1), seq: 1 },
            {
                ...hubRaw({
                    type: 'assistant', uuid: as1, parentUuid: firstUser,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }
                }, 2),
                seq: 2
            },
            {
                ...hubRaw({
                    type: 'user', uuid: toolUser, parentUuid: as1,
                    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'done' }] }
                }, 3),
                seq: 3
            },
            {
                ...hubRaw({
                    type: 'assistant', uuid: as2, parentUuid: toolUser,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'tool done' }] }
                }, 4),
                seq: 4
            },
            { ...hubUser('second', 5), seq: 5 },
            {
                ...hubRaw({
                    type: 'assistant', uuid: as3, parentUuid: secondUser,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'again' }] }
                }, 6),
                seq: 6
            }
        ], { sessionId: SESSION_ID, cwd: CWD })

        expect(lines.map((line) => line.type === 'summary' ? null : ('uuid' in line ? line.uuid : null)))
            .toEqual([firstUser, as1, toolUser, as2, secondUser, as3])
        expect(lines[4]).toMatchObject({
            type: 'user',
            uuid: secondUser,
            parentUuid: as2,
            message: { role: 'user', content: 'second' }
        })
    })

    it('skips hub user echoes whose next parentUuid already exists in the chain', () => {
        const userUuid = '11111111-1111-1111-1111-111111111111'
        const assistantUuid = '22222222-2222-2222-2222-222222222222'
        const lines = buildClaudeTranscriptLinesFromHubMessages([
            { ...hubUser('say lol', 1), seq: 1 },
            {
                ...hubRaw({
                    type: 'assistant', uuid: assistantUuid, parentUuid: userUuid,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'lol' }] }
                }, 2),
                seq: 2
            },
            // Duplicate delivery of the same prompt after the assistant already linked it.
            { ...hubUser('say lol', 3), seq: 3 },
            {
                ...hubRaw({
                    type: 'user', uuid: '33333333-3333-3333-3333-333333333333', parentUuid: assistantUuid,
                    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'x' }] }
                }, 4),
                seq: 4
            }
        ], { sessionId: SESSION_ID, cwd: CWD })

        const userLines = lines.filter((line) => line.type === 'user')
        expect(userLines).toHaveLength(2)
        expect(userLines[0]).toMatchObject({ uuid: userUuid, message: { content: 'say lol' } })
        expect(userLines[1]).toMatchObject({ uuid: '33333333-3333-3333-3333-333333333333' })
    })

    it('skips transcript-echo hub users marked in meta', () => {
        const lines = buildClaudeTranscriptLinesFromHubMessages([
            {
                seq: 1,
                createdAt: 1,
                content: {
                    role: 'user',
                    content: { type: 'text', text: 'echoed' },
                    meta: { sentFrom: 'cli', isTranscriptEcho: true }
                }
            },
            {
                ...hubRaw({
                    type: 'assistant',
                    uuid: '22222222-2222-2222-2222-222222222222',
                    parentUuid: '11111111-1111-1111-1111-111111111111',
                    message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }
                }, 2),
                seq: 2
            }
        ], { sessionId: SESSION_ID, cwd: CWD })

        // Transcript echoes are skipped; the assistant's missing parent gets an
        // honest placeholder so the chain still walks.
        expect(lines).toHaveLength(2)
        expect(lines[0]).toMatchObject({ type: 'user', uuid: '11111111-1111-1111-1111-111111111111' })
        expect(lines[1]).toMatchObject({ type: 'assistant', uuid: '22222222-2222-2222-2222-222222222222' })
    })

    it('inserts placeholder users for dangling parentUuid links so the chain stays walkable', () => {
        const missingUser = '99999999-9999-9999-9999-999999999999'
        const assistantUuid = '22222222-2222-2222-2222-222222222222'
        const lines = buildClaudeTranscriptLinesFromHubMessages([
            {
                ...hubRaw({
                    type: 'assistant',
                    uuid: assistantUuid,
                    parentUuid: missingUser,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }
                }, 1),
                seq: 1
            }
        ], { sessionId: SESSION_ID, cwd: CWD })

        expect(lines).toHaveLength(2)
        expect(lines[0]).toMatchObject({
            type: 'user',
            uuid: missingUser,
            parentUuid: null
        })
        expect(String((lines[0] as { message: { content: string } }).message.content)).toContain('placeholder')
        expect(lines[1]).toMatchObject({ type: 'assistant', uuid: assistantUuid, parentUuid: missingUser })
    })

    it('returns an empty list when the hub has no usable Claude rows', () => {
        const lines = buildClaudeTranscriptLinesFromHubMessages([
            {
                seq: 1,
                createdAt: 1,
                content: { role: 'agent', content: { type: 'text', text: 'not a transcript line' } }
            }
        ], { sessionId: SESSION_ID, cwd: CWD })
        expect(lines).toEqual([])
    })

    it('does not advance lastLeaf through sidechain rows', () => {
        const mainUser = '11111111-1111-1111-1111-111111111111'
        const mainAsst = '22222222-2222-2222-2222-222222222222'
        const sideUser = '33333333-3333-3333-3333-333333333333'
        const sideAsst = '44444444-4444-4444-4444-444444444444'
        const nextUser = '55555555-5555-5555-5555-555555555555'
        const nextAsst = '66666666-6666-6666-6666-666666666666'

        const lines = buildClaudeTranscriptLinesFromHubMessages([
            { ...hubUser('main', 1), seq: 1 },
            {
                ...hubRaw({
                    type: 'assistant', uuid: mainAsst, parentUuid: mainUser, isSidechain: false,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'main' }] }
                }, 2),
                seq: 2
            },
            {
                ...hubRaw({
                    type: 'user', uuid: sideUser, parentUuid: mainAsst, isSidechain: true,
                    message: { role: 'user', content: 'sub prompt' }
                }, 3),
                seq: 3
            },
            {
                ...hubRaw({
                    type: 'assistant', uuid: sideAsst, parentUuid: sideUser, isSidechain: true,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'sub' }] }
                }, 4),
                seq: 4
            },
            { ...hubUser('after-sidechain', 5), seq: 5 },
            {
                ...hubRaw({
                    type: 'assistant', uuid: nextAsst, parentUuid: nextUser, isSidechain: false,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'next' }] }
                }, 6),
                seq: 6
            }
        ], { sessionId: SESSION_ID, cwd: CWD })

        const next = lines.find((line) => 'uuid' in line && line.uuid === nextUser)
        expect(next).toMatchObject({ type: 'user', parentUuid: mainAsst, message: { content: 'after-sidechain' } })
    })

    it('reconnects a main-chain continuation that parents into a sidechain uuid', () => {
        const mainUser = '11111111-1111-1111-1111-111111111111'
        const mainAsst = '22222222-2222-2222-2222-222222222222'
        const sideAsst = '44444444-4444-4444-4444-444444444444'
        const toolResult = '55555555-5555-5555-5555-555555555555'
        const lines = buildClaudeTranscriptLinesFromHubMessages([
            { ...hubUser('main', 1), seq: 1 },
            {
                ...hubRaw({
                    type: 'assistant', uuid: mainAsst, parentUuid: mainUser, isSidechain: false,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'main' }] }
                }, 2),
                seq: 2
            },
            {
                ...hubRaw({
                    type: 'assistant', uuid: sideAsst, parentUuid: mainAsst, isSidechain: true,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'sub' }] }
                }, 3),
                seq: 3
            },
            {
                ...hubRaw({
                    type: 'user', uuid: toolResult, parentUuid: sideAsst, isSidechain: false,
                    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] }
                }, 4),
                seq: 4
            }
        ], { sessionId: SESSION_ID, cwd: CWD })

        const repaired = lines.find((line) => 'uuid' in line && line.uuid === toolResult)
        expect(repaired).toMatchObject({ type: 'user', parentUuid: mainAsst })
    })

    it('skips local-only /plan mode switches from pending hub users', () => {
        const userUuid = '11111111-1111-1111-1111-111111111111'
        const assistantUuid = '22222222-2222-2222-2222-222222222222'
        const lines = buildClaudeTranscriptLinesFromHubMessages([
            { ...hubUser('/plan', 1), seq: 1 },
            { ...hubUser('real prompt', 2), seq: 2 },
            {
                ...hubRaw({
                    type: 'assistant', uuid: assistantUuid, parentUuid: userUuid,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }
                }, 3),
                seq: 3
            }
        ], { sessionId: SESSION_ID, cwd: CWD })

        expect(lines[0]).toMatchObject({
            type: 'user',
            uuid: userUuid,
            message: { content: 'real prompt' }
        })
    })

    it('skips /clear hub rows so they do not consume the next parentUuid', () => {
        const userUuid = '11111111-1111-1111-1111-111111111111'
        const assistantUuid = '22222222-2222-2222-2222-222222222222'
        const lines = buildClaudeTranscriptLinesFromHubMessages([
            { ...hubUser('/clear', 1), seq: 1 },
            { ...hubUser('after clear', 2), seq: 2 },
            {
                ...hubRaw({
                    type: 'assistant', uuid: assistantUuid, parentUuid: userUuid, sessionId: SESSION_ID,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }
                }, 3),
                seq: 3
            }
        ], { sessionId: SESSION_ID, cwd: CWD })

        expect(lines[0]).toMatchObject({
            type: 'user',
            uuid: userUuid,
            message: { content: 'after clear' }
        })
    })

    it('prepends @path attachment references into reconstituted hub user text', () => {
        const userUuid = '11111111-1111-1111-1111-111111111111'
        const assistantUuid = '22222222-2222-2222-2222-222222222222'
        const lines = buildClaudeTranscriptLinesFromHubMessages([
            {
                seq: 1,
                createdAt: 1,
                content: {
                    role: 'user',
                    content: {
                        type: 'text',
                        text: 'look',
                        attachments: [{ id: 'a1', path: '/tmp/note.png', filename: 'note.png' }]
                    }
                }
            },
            {
                ...hubRaw({
                    type: 'assistant', uuid: assistantUuid, parentUuid: userUuid, sessionId: SESSION_ID,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }
                }, 2),
                seq: 2
            }
        ], { sessionId: SESSION_ID, cwd: CWD })

        expect(lines[0]).toMatchObject({
            type: 'user',
            message: { content: '@/tmp/note.png\n\nlook' }
        })
    })

    it('bridges pending hub prompts onto later remote assistants whose parent is already known', () => {
        const firstUser = '11111111-1111-1111-1111-111111111111'
        const a1 = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
        const a2 = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
        const lines = buildClaudeTranscriptLinesFromHubMessages([
            { ...hubUser('first', 1), seq: 1 },
            {
                ...hubRaw({
                    type: 'assistant', uuid: a1, parentUuid: firstUser, sessionId: SESSION_ID,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'one' }] }
                }, 2),
                seq: 2
            },
            { ...hubUser('second', 3), seq: 3 },
            {
                ...hubRaw({
                    // Remote converter parents the next assistant onto the previous assistant.
                    type: 'assistant', uuid: a2, parentUuid: a1, sessionId: SESSION_ID,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'two' }] }
                }, 4),
                seq: 4
            }
        ], { sessionId: SESSION_ID, cwd: CWD })

        expect(lines).toHaveLength(4)
        expect(lines[0]).toMatchObject({ type: 'user', uuid: firstUser, message: { content: 'first' } })
        expect(lines[2]).toMatchObject({ type: 'user', message: { content: 'second' } })
        const bridgedUser = lines[2] as { uuid: string }
        expect(lines[3]).toMatchObject({ type: 'assistant', uuid: a2, parentUuid: bridgedUser.uuid })
    })

    it('drops unlinked foreign-session rows (fork inherited prefix is #2852)', () => {
        const sourceSession = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
        const oldUser = '11111111-1111-1111-1111-111111111111'
        const oldAsst = '22222222-2222-2222-2222-222222222222'
        const initUuid = '55555555-5555-5555-5555-555555555555'
        const newAsst = '44444444-4444-4444-4444-444444444444'
        const lines = buildClaudeTranscriptLinesFromHubMessages([
            { ...hubUser('inherited', 1), seq: 1 },
            {
                ...hubRaw({
                    type: 'assistant', uuid: oldAsst, parentUuid: oldUser, sessionId: sourceSession,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'old' }] }
                }, 2),
                seq: 2
            },
            { ...hubUser('child turn', 3), seq: 3 },
            {
                ...hubRaw({
                    type: 'assistant', uuid: newAsst, parentUuid: initUuid, sessionId: SESSION_ID,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'new' }] }
                }, 4),
                seq: 4
            }
        ], { sessionId: SESSION_ID, cwd: CWD })

        // Foreign prefix dropped; child hub prompt binds onto the dangling init parentUuid.
        expect(lines.map((line) => ('uuid' in line ? line.uuid : null))).toEqual([initUuid, newAsst])
        expect(lines[0]).toMatchObject({
            type: 'user',
            uuid: initUuid,
            message: { content: 'child turn' }
        })
    })

    it('returns no lines when /clear rotated the id before any new turn reached the hub', () => {
        const oldSession = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
        const oldUser = '11111111-1111-1111-1111-111111111111'
        const oldAsst = '22222222-2222-2222-2222-222222222222'
        const lines = buildClaudeTranscriptLinesFromHubMessages([
            { ...hubUser('before clear', 1), seq: 1 },
            {
                ...hubRaw({
                    type: 'assistant', uuid: oldAsst, parentUuid: oldUser, sessionId: oldSession,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'old' }] }
                }, 2),
                seq: 2
            }
        ], { sessionId: SESSION_ID, cwd: CWD })

        expect(lines).toEqual([])
    })

    it('honors a confirmed /clear boundary after foreign-session rows', () => {
        const sourceSession = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
        const oldUser = '11111111-1111-1111-1111-111111111111'
        const oldAsst = '22222222-2222-2222-2222-222222222222'
        const newUser = '33333333-3333-3333-3333-333333333333'
        const newAsst = '44444444-4444-4444-4444-444444444444'
        const lines = buildClaudeTranscriptLinesFromHubMessages([
            { ...hubUser('inherited', 1), seq: 1 },
            {
                ...hubRaw({
                    type: 'assistant', uuid: oldAsst, parentUuid: oldUser, sessionId: sourceSession,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'old' }] }
                }, 2),
                seq: 2
            },
            { ...hubUser('/clear', 3), seq: 3 },
            { ...hubUser('after clear', 4), seq: 4 },
            {
                ...hubRaw({
                    type: 'assistant', uuid: newAsst, parentUuid: newUser, sessionId: SESSION_ID,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'new' }] }
                }, 5),
                seq: 5
            }
        ], { sessionId: SESSION_ID, cwd: CWD })

        expect(lines.map((line) => ('uuid' in line ? line.uuid : null))).toEqual([newUser, newAsst])
        expect(lines[0]).toMatchObject({ message: { content: 'after clear' } })
    })

    it('drops pre-clear foreign-session context that does not parent into the resume id', () => {
        const oldSession = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
        const oldUser = '11111111-1111-1111-1111-111111111111'
        const oldAsst = '22222222-2222-2222-2222-222222222222'
        const newUser = '33333333-3333-3333-3333-333333333333'
        const newAsst = '44444444-4444-4444-4444-444444444444'
        const lines = buildClaudeTranscriptLinesFromHubMessages([
            { ...hubUser('before clear', 1), seq: 1 },
            {
                ...hubRaw({
                    type: 'assistant', uuid: oldAsst, parentUuid: oldUser, sessionId: oldSession,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'old' }] }
                }, 2),
                seq: 2
            },
            { ...hubUser('after clear', 3), seq: 3 },
            {
                ...hubRaw({
                    type: 'assistant', uuid: newAsst, parentUuid: newUser, sessionId: SESSION_ID,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'new' }] }
                }, 4),
                seq: 4
            }
        ], { sessionId: SESSION_ID, cwd: CWD })

        expect(lines.map((line) => ('uuid' in line ? line.uuid : null))).toEqual([newUser, newAsst])
        expect(lines[0]).toMatchObject({ type: 'user', message: { content: 'after clear' } })
    })

    it('restores a mapped web prompt when the first assistant parents to a filtered init uuid', () => {
        const initUuid = '99999999-9999-9999-9999-999999999999'
        const mappedUser = '11111111-1111-1111-1111-111111111111'
        const assistantUuid = '22222222-2222-2222-2222-222222222222'
        const lines = buildClaudeTranscriptLinesFromHubMessages([
            { ...hubUser('web prompt', 1_000, { localId: 'l1', invokedAt: 1_000 }), seq: 1 },
            {
                ...hubRaw({
                    type: 'assistant', uuid: assistantUuid, parentUuid: initUuid, sessionId: SESSION_ID,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }
                }, 1_001),
                seq: 2
            }
        ], {
            sessionId: SESSION_ID,
            cwd: CWD,
            promptIdsByLocalId: { l1: mappedUser }
        })

        expect(lines).toHaveLength(2)
        expect(lines[0]).toMatchObject({
            type: 'user',
            uuid: mappedUser,
            message: { content: 'web prompt' }
        })
        expect(lines[1]).toMatchObject({ type: 'assistant', uuid: assistantUuid, parentUuid: mappedUser })
    })

    it('skips old-session answers stored after a queued /clear marker', () => {
        const oldSession = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
        const oldUser = '11111111-1111-1111-1111-111111111111'
        const oldAsst = '22222222-2222-2222-2222-222222222222'
        const newUser = '33333333-3333-3333-3333-333333333333'
        const newAsst = '44444444-4444-4444-4444-444444444444'
        const lines = buildClaudeTranscriptLinesFromHubMessages([
            { ...hubUser('before', 1), seq: 1 },
            {
                ...hubRaw({
                    type: 'assistant', uuid: oldUser, parentUuid: null, sessionId: oldSession,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'thinking' }] }
                }, 2),
                seq: 2
            },
            { ...hubUser('/clear', 3), seq: 3 },
            // Flushed after clear was enqueued, still the old session id.
            {
                ...hubRaw({
                    type: 'assistant', uuid: oldAsst, parentUuid: oldUser, sessionId: oldSession,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'late old answer' }] }
                }, 4),
                seq: 4
            },
            { ...hubUser('after clear', 5), seq: 5 },
            {
                ...hubRaw({
                    type: 'assistant', uuid: newAsst, parentUuid: newUser, sessionId: SESSION_ID,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'new' }] }
                }, 6),
                seq: 6
            }
        ], { sessionId: SESSION_ID, cwd: CWD })

        expect(lines.map((line) => ('uuid' in line ? line.uuid : null))).toEqual([newUser, newAsst])
        expect(lines[0]).toMatchObject({ message: { content: 'after clear' } })
    })

    it('joins MessageQueue2-batched hub prompts onto one native parentUuid', () => {
        const batchedUser = '11111111-1111-1111-1111-111111111111'
        const assistantUuid = '22222222-2222-2222-2222-222222222222'
        // Production records only the first localId against the native uuid.
        const lines = buildClaudeTranscriptLinesFromHubMessages([
            { ...hubUser('alpha', 1_000, { localId: 'l1', invokedAt: 1_000 }), seq: 1 },
            { ...hubUser('beta', 1_001, { localId: 'l2', invokedAt: 1_000 }), seq: 2 },
            {
                ...hubRaw({
                    type: 'assistant', uuid: assistantUuid, parentUuid: batchedUser, sessionId: SESSION_ID,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }
                }, 1_002),
                seq: 3
            }
        ], {
            sessionId: SESSION_ID,
            cwd: CWD,
            promptIdsByLocalId: { l1: batchedUser }
        })

        expect(lines).toHaveLength(2)
        expect(lines[0]).toMatchObject({
            type: 'user',
            uuid: batchedUser,
            message: { content: 'alpha\nbeta' }
        })
    })

    it('orders hub prompts by invokedAt when schedule insertion order differs', () => {
        const u1 = '11111111-1111-1111-1111-111111111111'
        const u2 = '22222222-2222-2222-2222-222222222222'
        const a1 = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
        const a2 = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
        const lines = buildClaudeTranscriptLinesFromHubMessages([
            // Inserted first, but invoked after the immediate prompt.
            { ...hubUser('scheduled-first', 1_000, { localId: 'sched', invokedAt: 2_000 }), seq: 1 },
            { ...hubUser('immediate', 1_100, { localId: 'imm', invokedAt: 1_500 }), seq: 2 },
            {
                ...hubRaw({
                    type: 'assistant', uuid: a1, parentUuid: u1, sessionId: SESSION_ID,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'one' }] }
                }, 1_600),
                seq: 3
            },
            {
                ...hubRaw({
                    type: 'assistant', uuid: a2, parentUuid: u2, sessionId: SESSION_ID,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'two' }] }
                }, 2_100),
                seq: 4
            }
        ], { sessionId: SESSION_ID, cwd: CWD })

        expect(lines[0]).toMatchObject({ uuid: u1, message: { content: 'immediate' } })
        expect(lines[2]).toMatchObject({ uuid: u2, message: { content: 'scheduled-first' } })
    })

    it('skips uninvoked hub prompts that still have a localId', () => {
        const userUuid = '11111111-1111-1111-1111-111111111111'
        const assistantUuid = '22222222-2222-2222-2222-222222222222'
        const lines = buildClaudeTranscriptLinesFromHubMessages([
            { ...hubUser('never delivered', 1_000, { localId: 'pending', invokedAt: null }), seq: 1 },
            { ...hubUser('delivered', 1_001, { localId: 'done', invokedAt: 1_001 }), seq: 2 },
            {
                ...hubRaw({
                    type: 'assistant', uuid: assistantUuid, parentUuid: userUuid, sessionId: SESSION_ID,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }
                }, 1_002),
                seq: 3
            }
        ], { sessionId: SESSION_ID, cwd: CWD })

        expect(lines[0]).toMatchObject({ message: { content: 'delivered' } })
    })

    it('replaces stripped base64 image blocks with a textual placeholder', () => {
        const toolUser = 'cccccccc-cccc-cccc-cccc-cccccccccccc'
        const lines = buildClaudeTranscriptLinesFromHubMessages([
            {
                ...hubRaw({
                    type: 'user',
                    uuid: toolUser,
                    parentUuid: null,
                    message: {
                        role: 'user',
                        content: [{
                            type: 'tool_result',
                            tool_use_id: 't1',
                            content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png' } }]
                        }]
                    }
                }, 1),
                seq: 1
            }
        ], { sessionId: SESSION_ID, cwd: CWD })

        const content = (lines[0] as { message: { content: unknown[] } }).message.content
        const toolResult = content[0] as { content: Array<{ type: string; text?: string }> }
        expect(toolResult.content[0]).toMatchObject({
            type: 'text',
            text: expect.stringContaining('image payload was stripped')
        })
    })
})

describe('fetchAllHubMessagesForColdResume', () => {
    it('pages until a short page arrives', async () => {
        const pages = [
            [{ seq: 1, content: { role: 'user', content: { type: 'text', text: 'a' } } }],
            [{ seq: 2, content: { role: 'user', content: { type: 'text', text: 'b' } } }],
            []
        ]
        const seen: number[] = []
        const all = await fetchAllHubMessagesForColdResume(async (afterSeq, limit) => {
            seen.push(afterSeq)
            expect(limit).toBe(1)
            return pages.shift() ?? []
        }, 1)
        expect(seen).toEqual([0, 1, 2])
        expect(all.map((row) => row.seq)).toEqual([1, 2])
    })
})

describe('ensureClaudeTranscriptFromHub', () => {
    const dirs: string[] = []
    afterEach(() => {
        for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
        delete process.env.CLAUDE_CONFIG_DIR
    })

    it('writes a resumable transcript when the local file is missing', async () => {
        const configDir = mkdtempSync(join(tmpdir(), 'hapi-cold-resume-'))
        dirs.push(configDir)
        process.env.CLAUDE_CONFIG_DIR = configDir
        const cwd = join(configDir, 'project')
        const userUuid = '11111111-1111-1111-1111-111111111111'
        const assistantUuid = '22222222-2222-2222-2222-222222222222'

        const result = await ensureClaudeTranscriptFromHub({
            agentSessionId: SESSION_ID,
            workingDirectory: cwd,
            fetchMessages: async () => [
                { ...hubUser('hello', 1_000), seq: 1 },
                {
                    ...hubRaw({
                        type: 'assistant',
                        uuid: assistantUuid,
                        parentUuid: userUuid,
                        message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] }
                    }, 2_000),
                    seq: 2
                }
            ]
        })

        expect(result).toMatchObject({ status: 'reconstituted', lineCount: 2 })
        if (result.status !== 'reconstituted') return
        const lines = readFileSync(result.path, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
        expect(lines[0].uuid).toBe(userUuid)
        expect(lines[1].parentUuid).toBe(userUuid)
    })

    it('refuses to replace an existing transcript and leaves no partial publish', async () => {
        const configDir = mkdtempSync(join(tmpdir(), 'hapi-cold-resume-'))
        dirs.push(configDir)
        process.env.CLAUDE_CONFIG_DIR = configDir
        const cwd = join(configDir, 'project')
        const userUuid = '11111111-1111-1111-1111-111111111111'
        const assistantUuid = '22222222-2222-2222-2222-222222222222'
        const fetchMessages = async () => [
            { ...hubUser('hello', 1_000), seq: 1 },
            {
                ...hubRaw({
                    type: 'assistant',
                    uuid: assistantUuid,
                    parentUuid: userUuid,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] }
                }, 2_000),
                seq: 2
            }
        ]

        const first = await ensureClaudeTranscriptFromHub({
            agentSessionId: SESSION_ID,
            workingDirectory: cwd,
            fetchMessages
        })
        expect(first.status).toBe('reconstituted')
        if (first.status !== 'reconstituted') return
        const before = readFileSync(first.path, 'utf8')

        const second = await ensureClaudeTranscriptFromHub({
            agentSessionId: SESSION_ID,
            workingDirectory: cwd,
            fetchMessages
        })
        expect(second).toEqual({ status: 'present' })
        expect(readFileSync(first.path, 'utf8')).toBe(before)
    })
})
