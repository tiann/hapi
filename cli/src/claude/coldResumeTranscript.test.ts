import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    buildClaudeTranscriptLinesFromHubMessages,
    coldResumeScopeDeclineReason,
    ensureClaudeTranscriptFromHub,
    fetchAllHubMessagesForColdResume
} from './coldResumeTranscript'

const SESSION_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const CWD = '/tmp/project'

/**
 * Wire shape from sendClaudeSessionMessage for an external user prompt:
 * role:user text only — uuid/parentUuid are discarded at projection time.
 */
function hubUser(text: string, createdAt = 1_000, extras: {
    localId?: string | null
    invokedAt?: number | null
} = {}) {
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

/** Wire shape for agent raw JSONL: role:agent output with full native row in data. */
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

describe('coldResumeScopeDeclineReason', () => {
    it('allows a single projected hub-user (admission decided at bind time)', () => {
        expect(coldResumeScopeDeclineReason([
            { ...hubUser('hi'), seq: 1 }
        ])).toBeNull()
    })

    it('declines any /clear in the hub window', () => {
        expect(coldResumeScopeDeclineReason([
            { ...hubUser('/clear'), seq: 1 }
        ])).toMatch(/\/clear/)
    })

    it('declines an uninvoked queued /clear before the queue filter', () => {
        expect(coldResumeScopeDeclineReason([
            { ...hubUser('/clear', 1, { localId: 'clear-1', invokedAt: null }), seq: 1 }
        ])).toMatch(/\/clear/)
    })

    it('allows raw-only terminal history', () => {
        expect(coldResumeScopeDeclineReason([
            {
                ...hubRaw({
                    type: 'user', uuid: '11111111-1111-1111-1111-111111111111', parentUuid: null,
                    sessionId: SESSION_ID,
                    message: { role: 'user', content: 'hi' }
                }, 1),
                seq: 1
            }
        ])).toBeNull()
    })
})

describe('buildClaudeTranscriptLinesFromHubMessages', () => {
    it('reconstitutes a self-contained raw user+assistant chain', () => {
        const userUuid = '11111111-1111-1111-1111-111111111111'
        const assistantUuid = '22222222-2222-2222-2222-222222222222'
        const lines = buildClaudeTranscriptLinesFromHubMessages([
            {
                ...hubRaw({
                    type: 'user',
                    uuid: userUuid,
                    parentUuid: null,
                    sessionId: SESSION_ID,
                    cwd: CWD,
                    message: { role: 'user', content: 'say lol' }
                }, 1_000),
                seq: 1
            },
            {
                ...hubRaw({
                    type: 'assistant',
                    uuid: assistantUuid,
                    parentUuid: userUuid,
                    sessionId: SESSION_ID,
                    cwd: CWD,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'lol' }] }
                }, 1_001),
                seq: 2
            }
        ], { sessionId: SESSION_ID, cwd: CWD })

        expect(lines).toHaveLength(2)
        expect(lines[0]).toMatchObject({ type: 'user', uuid: userUuid, parentUuid: null })
        expect(lines[1]).toMatchObject({ type: 'assistant', uuid: assistantUuid, parentUuid: userUuid })
    })

    it('admits one projected hub-user when assistant parentUuid is dangling (unambiguous FIFO)', () => {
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
                    message: { role: 'assistant', content: [{ type: 'text', text: 'lol' }] }
                }, 2_000),
                seq: 2
            }
        ], { sessionId: SESSION_ID, cwd: CWD })

        expect(lines).toHaveLength(2)
        expect(lines[0]).toMatchObject({
            type: 'user',
            uuid: userUuid,
            parentUuid: null,
            message: { role: 'user', content: 'say lol' }
        })
        expect(lines[1]).toMatchObject({ type: 'assistant', uuid: assistantUuid, parentUuid: userUuid })
    })

    it('bridges one projected hub-user when the next assistant parents the previous leaf', () => {
        const userUuid = '11111111-1111-1111-1111-111111111111'
        const assistantUuid = '22222222-2222-2222-2222-222222222222'
        const assistant2 = '33333333-3333-3333-3333-333333333333'
        const lines = buildClaudeTranscriptLinesFromHubMessages([
            {
                ...hubRaw({
                    type: 'user', uuid: userUuid, parentUuid: null, sessionId: SESSION_ID,
                    message: { role: 'user', content: 'first' }
                }, 1),
                seq: 1
            },
            {
                ...hubRaw({
                    type: 'assistant', uuid: assistantUuid, parentUuid: userUuid, sessionId: SESSION_ID,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }
                }, 2),
                seq: 2
            },
            // No localId: leaf bridge would invent a uuid; allowed only when unmapped.
            { ...hubUser('second', 3), seq: 3 },
            {
                ...hubRaw({
                    type: 'assistant', uuid: assistant2, parentUuid: assistantUuid, sessionId: SESSION_ID,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'ok2' }] }
                }, 4),
                seq: 4
            }
        ], { sessionId: SESSION_ID, cwd: CWD })

        expect(lines).toHaveLength(4)
        expect(lines[2]).toMatchObject({ type: 'user', message: { content: 'second' } })
        expect(typeof (lines[2] as { uuid: string }).uuid).toBe('string')
        expect(lines[3]).toMatchObject({
            type: 'assistant',
            uuid: assistant2,
            parentUuid: (lines[2] as { uuid: string }).uuid
        })
    })

    it('declines a leaf bridge when the hub-user arrived during an open tool turn', () => {
        const userUuid = '11111111-1111-1111-1111-111111111111'
        const asstTool = '22222222-2222-2222-2222-222222222222'
        const toolResult = '33333333-3333-3333-3333-333333333333'
        const asstFinal = '44444444-4444-4444-4444-444444444444'
        expect(() => buildClaudeTranscriptLinesFromHubMessages([
            {
                ...hubRaw({
                    type: 'user', uuid: userUuid, parentUuid: null, sessionId: SESSION_ID,
                    message: { role: 'user', content: 'first' }
                }, 1),
                seq: 1
            },
            {
                ...hubRaw({
                    type: 'assistant', uuid: asstTool, parentUuid: userUuid, sessionId: SESSION_ID,
                    message: {
                        role: 'assistant',
                        content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }]
                    }
                }, 2),
                seq: 2
            },
            { ...hubUser('queued mid-tool', 3), seq: 3 },
            {
                ...hubRaw({
                    type: 'user', uuid: toolResult, parentUuid: asstTool, sessionId: SESSION_ID,
                    message: {
                        role: 'user',
                        content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }]
                    }
                }, 4),
                seq: 4
            },
            {
                ...hubRaw({
                    type: 'assistant', uuid: asstFinal, parentUuid: toolResult, sessionId: SESSION_ID,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] }
                }, 5),
                seq: 5
            }
        ], { sessionId: SESSION_ID, cwd: CWD })).toThrow(/open tool turn/)
    })

    it('declines when an SDK init row would absorb the dangling parent of a pending hub-user', () => {
        const initUuid = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
        const assistantUuid = '22222222-2222-2222-2222-222222222222'
        expect(() => buildClaudeTranscriptLinesFromHubMessages([
            { ...hubUser('web prompt', 1), seq: 1 },
            {
                ...hubRaw({
                    type: 'system', subtype: 'init', uuid: initUuid, parentUuid: null,
                    sessionId: SESSION_ID
                }, 2),
                seq: 2
            },
            {
                ...hubRaw({
                    type: 'assistant', uuid: assistantUuid, parentUuid: initUuid, sessionId: SESSION_ID,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] }
                }, 3),
                seq: 3
            }
        ], { sessionId: SESSION_ID, cwd: CWD })).toThrow(/SDK\/system parent/)
    })

    it('declines a leaf bridge that would fabricate a native uuid for a mapped localId', () => {
        const userUuid = '11111111-1111-1111-1111-111111111111'
        const assistantUuid = '22222222-2222-2222-2222-222222222222'
        const assistant2 = '33333333-3333-3333-3333-333333333333'
        expect(() => buildClaudeTranscriptLinesFromHubMessages([
            {
                ...hubRaw({
                    type: 'user', uuid: userUuid, parentUuid: null, sessionId: SESSION_ID,
                    message: { role: 'user', content: 'first' }
                }, 1),
                seq: 1
            },
            {
                ...hubRaw({
                    type: 'assistant', uuid: assistantUuid, parentUuid: userUuid, sessionId: SESSION_ID,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }
                }, 2),
                seq: 2
            },
            {
                ...hubUser('second', 3, { localId: 'web-1', invokedAt: 3 }),
                seq: 3
            },
            {
                ...hubRaw({
                    type: 'assistant', uuid: assistant2, parentUuid: assistantUuid, sessionId: SESSION_ID,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'ok2' }] }
                }, 4),
                seq: 4
            }
        ], { sessionId: SESSION_ID, cwd: CWD })).toThrow(/recorded native prompt uuid/)
    })

    it('throws on a prompt batch (more than one pending hub-user at bind)', () => {
        const assistantUuid = '22222222-2222-2222-2222-222222222222'
        expect(() => buildClaudeTranscriptLinesFromHubMessages([
            { ...hubUser('one', 1), seq: 1 },
            { ...hubUser('two', 2), seq: 2 },
            {
                ...hubRaw({
                    type: 'assistant',
                    uuid: assistantUuid,
                    parentUuid: '11111111-1111-1111-1111-111111111111',
                    sessionId: SESSION_ID,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'x' }] }
                }, 3),
                seq: 3
            }
        ], { sessionId: SESSION_ID, cwd: CWD })).toThrow(/prompt batch/)
    })

    it('throws when a dangling parent has no pending hub-user', () => {
        expect(() => buildClaudeTranscriptLinesFromHubMessages([
            {
                ...hubRaw({
                    type: 'assistant',
                    uuid: '22222222-2222-2222-2222-222222222222',
                    parentUuid: '11111111-1111-1111-1111-111111111111',
                    sessionId: SESSION_ID,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'orphan' }] }
                }, 1),
                seq: 1
            }
        ], { sessionId: SESSION_ID, cwd: CWD })).toThrow(/ambiguous hub-user bind/)
    })

    it('throws on a trailing unanswered hub-user', () => {
        expect(() => buildClaudeTranscriptLinesFromHubMessages([
            { ...hubUser('hi'), seq: 1 }
        ], { sessionId: SESSION_ID, cwd: CWD })).toThrow(/ambiguous hub-user bind/)
    })

    it('skips uninvoked localId queue rows so they do not count as a batch', () => {
        const userUuid = '11111111-1111-1111-1111-111111111111'
        const assistantUuid = '22222222-2222-2222-2222-222222222222'
        const lines = buildClaudeTranscriptLinesFromHubMessages([
            { ...hubUser('queued', 500, { localId: 'local-1', invokedAt: null }), seq: 1 },
            { ...hubUser('say lol', 1_000), seq: 2 },
            {
                ...hubRaw({
                    type: 'assistant',
                    uuid: assistantUuid,
                    parentUuid: userUuid,
                    sessionId: SESSION_ID,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'lol' }] }
                }, 2_000),
                seq: 3
            }
        ], { sessionId: SESSION_ID, cwd: CWD })

        expect(lines).toHaveLength(2)
        expect(lines[0]).toMatchObject({ message: { content: 'say lol' } })
    })

    it('throws when /clear is in the window', () => {
        expect(() => buildClaudeTranscriptLinesFromHubMessages([
            { ...hubUser('/clear'), seq: 1 }
        ], { sessionId: SESSION_ID, cwd: CWD })).toThrow(/\/clear/)
    })

    it('drops foreign-session raw rows', () => {
        const foreign = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
        const userUuid = '11111111-1111-1111-1111-111111111111'
        const assistantUuid = '22222222-2222-2222-2222-222222222222'
        const lines = buildClaudeTranscriptLinesFromHubMessages([
            {
                ...hubRaw({
                    type: 'assistant', uuid: '99999999-9999-9999-9999-999999999999',
                    parentUuid: null, sessionId: foreign,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'old' }] }
                }, 1),
                seq: 1
            },
            {
                ...hubRaw({
                    type: 'user', uuid: userUuid, parentUuid: null, sessionId: SESSION_ID,
                    message: { role: 'user', content: 'new' }
                }, 2),
                seq: 2
            },
            {
                ...hubRaw({
                    type: 'assistant', uuid: assistantUuid, parentUuid: userUuid, sessionId: SESSION_ID,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }
                }, 3),
                seq: 3
            }
        ], { sessionId: SESSION_ID, cwd: CWD })

        expect(lines.map((line) => ('uuid' in line ? line.uuid : null))).toEqual([userUuid, assistantUuid])
    })

    it('reconnects a main-chain continuation that parents into a sidechain uuid', () => {
        const mainUser = '11111111-1111-1111-1111-111111111111'
        const mainAsst = '22222222-2222-2222-2222-222222222222'
        const sideAsst = '44444444-4444-4444-4444-444444444444'
        const toolResult = '55555555-5555-5555-5555-555555555555'
        const lines = buildClaudeTranscriptLinesFromHubMessages([
            {
                ...hubRaw({
                    type: 'user', uuid: mainUser, parentUuid: null, isSidechain: false, sessionId: SESSION_ID,
                    message: { role: 'user', content: 'main' }
                }, 1),
                seq: 1
            },
            {
                ...hubRaw({
                    type: 'assistant', uuid: mainAsst, parentUuid: mainUser, isSidechain: false, sessionId: SESSION_ID,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'main' }] }
                }, 2),
                seq: 2
            },
            {
                ...hubRaw({
                    type: 'assistant', uuid: sideAsst, parentUuid: mainAsst, isSidechain: true, sessionId: SESSION_ID,
                    message: { role: 'assistant', content: [{ type: 'text', text: 'sub' }] }
                }, 3),
                seq: 3
            },
            {
                ...hubRaw({
                    type: 'user', uuid: toolResult, parentUuid: sideAsst, isSidechain: false, sessionId: SESSION_ID,
                    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] }
                }, 4),
                seq: 4
            }
        ], { sessionId: SESSION_ID, cwd: CWD })

        const repaired = lines.find((line) => 'uuid' in line && line.uuid === toolResult)
        expect(repaired).toMatchObject({ type: 'user', parentUuid: mainAsst })
    })

    it('replaces stripped base64 image blocks with a textual placeholder', () => {
        const toolUser = 'cccccccc-cccc-cccc-cccc-cccccccccccc'
        const lines = buildClaudeTranscriptLinesFromHubMessages([
            {
                ...hubRaw({
                    type: 'user',
                    uuid: toolUser,
                    parentUuid: null,
                    sessionId: SESSION_ID,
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
            [{ seq: 1, content: { role: 'agent', content: { type: 'output', data: { type: 'user', uuid: '1' } } } }],
            [{ seq: 2, content: { role: 'agent', content: { type: 'output', data: { type: 'user', uuid: '2' } } } }],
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

    it('writes a resumable transcript from raw-only hub history', async () => {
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
                {
                    ...hubRaw({
                        type: 'user',
                        uuid: userUuid,
                        parentUuid: null,
                        sessionId: SESSION_ID,
                        message: { role: 'user', content: 'hello' }
                    }, 1_000),
                    seq: 1
                },
                {
                    ...hubRaw({
                        type: 'assistant',
                        uuid: assistantUuid,
                        parentUuid: userUuid,
                        sessionId: SESSION_ID,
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

    it('writes a resumable transcript from one projected hub-user + assistant', async () => {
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
                { ...hubUser('web prompt', 1_000), seq: 1 },
                {
                    ...hubRaw({
                        type: 'assistant',
                        uuid: assistantUuid,
                        parentUuid: userUuid,
                        sessionId: SESSION_ID,
                        message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] }
                    }, 2_000),
                    seq: 2
                }
            ]
        })

        expect(result).toMatchObject({ status: 'reconstituted', lineCount: 2 })
        if (result.status !== 'reconstituted') return
        const lines = readFileSync(result.path, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
        expect(lines[0]).toMatchObject({ type: 'user', uuid: userUuid, message: { content: 'web prompt' } })
        expect(lines[1].parentUuid).toBe(userUuid)
    })

    it('returns unavailable for a trailing unanswered hub-user', async () => {
        const configDir = mkdtempSync(join(tmpdir(), 'hapi-cold-resume-'))
        dirs.push(configDir)
        process.env.CLAUDE_CONFIG_DIR = configDir
        const cwd = join(configDir, 'project')

        await expect(ensureClaudeTranscriptFromHub({
            agentSessionId: SESSION_ID,
            workingDirectory: cwd,
            fetchMessages: async () => [
                { ...hubUser('web prompt'), seq: 1 }
            ]
        })).resolves.toMatchObject({
            status: 'unavailable',
            reason: expect.stringMatching(/ambiguous hub-user bind/)
        })
    })

    it('returns unavailable when hub history contains /clear', async () => {
        const configDir = mkdtempSync(join(tmpdir(), 'hapi-cold-resume-'))
        dirs.push(configDir)
        process.env.CLAUDE_CONFIG_DIR = configDir
        const cwd = join(configDir, 'project')

        await expect(ensureClaudeTranscriptFromHub({
            agentSessionId: SESSION_ID,
            workingDirectory: cwd,
            fetchMessages: async () => [
                { ...hubUser('/clear'), seq: 1 }
            ]
        })).resolves.toMatchObject({
            status: 'unavailable',
            reason: expect.stringMatching(/\/clear/)
        })
    })

    it('refuses to replace an existing transcript and leaves no partial publish', async () => {
        const configDir = mkdtempSync(join(tmpdir(), 'hapi-cold-resume-'))
        dirs.push(configDir)
        process.env.CLAUDE_CONFIG_DIR = configDir
        const cwd = join(configDir, 'project')
        const userUuid = '11111111-1111-1111-1111-111111111111'
        const assistantUuid = '22222222-2222-2222-2222-222222222222'
        const fetchMessages = async () => [
            {
                ...hubRaw({
                    type: 'user',
                    uuid: userUuid,
                    parentUuid: null,
                    sessionId: SESSION_ID,
                    message: { role: 'user', content: 'hello' }
                }, 1_000),
                seq: 1
            },
            {
                ...hubRaw({
                    type: 'assistant',
                    uuid: assistantUuid,
                    parentUuid: userUuid,
                    sessionId: SESSION_ID,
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
