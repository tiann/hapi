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

function hubUser(text: string, createdAt = 1_000) {
    return {
        seq: 0,
        createdAt,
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

describe('coldResumeScopeDeclineReason', () => {
    it('declines hub-projected user prompts', () => {
        expect(coldResumeScopeDeclineReason([
            { ...hubUser('hi'), seq: 1 }
        ])).toMatch(/web\/hub prompt/)
    })

    it('declines any /clear in the hub window', () => {
        expect(coldResumeScopeDeclineReason([
            { ...hubUser('/clear'), seq: 1 }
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

    it('throws when hub-user prompt recovery would be required', () => {
        expect(() => buildClaudeTranscriptLinesFromHubMessages([
            { ...hubUser('hi'), seq: 1 }
        ], { sessionId: SESSION_ID, cwd: CWD })).toThrow(/web\/hub prompt/)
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

    it('throws on a dangling parent that would need hub-user synthesis', () => {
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
        ], { sessionId: SESSION_ID, cwd: CWD })).toThrow(/web\/hub prompt/)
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

    it('returns unavailable when hub history needs web prompt recovery', async () => {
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
            reason: expect.stringMatching(/web\/hub prompt/)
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
