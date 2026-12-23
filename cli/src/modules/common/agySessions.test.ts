import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AGY_BACKGROUND_COMMAND_RESULT } from '@hapi/protocol/localTranscript'
import { readAgyTranscriptStepsAfter } from '../../agy/agyReactiveWakeup'
import {
    isAgyTranscriptStepSettled,
    listLocalAgySessionSummaries,
    listLocalAgySessionsWithMessagesByIds
} from './agySessions'

// Mirror opencodeSessions.test.ts: production lazy-imports bun:sqlite under
// Bun, so these tests execute agySessions inside a real `bun` subprocess
// against a temporary SQLite database + brain transcript tree, plus verify
// the filesystem fallback when no database exists.

const RUNNER = /* ts */ `
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Database } from 'bun:sqlite'
import {
    getAgyBrainDir,
    getAgyDbPath,
    listLocalAgySessionSummaries,
    listLocalAgySessionsWithMessagesByIds
} from './agySessions'
import { AGY_WAKEUP_CONTINUE_PROMPT } from '../../agy/agyReactiveWakeup'

function createDb(root: string) {
    const db = new Database(join(root, 'conversation_summaries.db'))
    db.exec(\`
        CREATE TABLE conversation_summaries (
            conversation_id TEXT PRIMARY KEY,
            title TEXT,
            preview TEXT,
            step_count INTEGER,
            last_modified_time DATETIME,
            workspace_uris TEXT,
            status TEXT,
            source TEXT,
            parent_conversation_id TEXT,
            nesting_depth INTEGER
        );
    \`)
    return db
}

function writeTranscript(root: string, id: string, steps: unknown[], fullSteps?: unknown[]) {
    const logsDir = join(root, 'brain', id, '.system_generated', 'logs')
    mkdirSync(logsDir, { recursive: true })
    writeFileSync(
        join(logsDir, 'transcript.jsonl'),
        steps.length > 0 ? steps.map((s) => JSON.stringify(s)).join('\\n') + '\\n' : ''
    )
    if (fullSteps) {
        writeFileSync(
            join(logsDir, 'transcript_full.jsonl'),
            fullSteps.map((s) => JSON.stringify(s)).join('\\n') + '\\n'
        )
    }
}

const results: Record<string, unknown> = {}

// 1. Path overrides + DB-backed summary listing (filters subagents & missing transcripts)
{
    const root = mkdtempSync(join(tmpdir(), 'hapi-agy-sessions-db-'))
    try {
        const db = createDb(root)
        const insert = db.query(\`
            INSERT INTO conversation_summaries (
                conversation_id, title, preview, step_count, last_modified_time,
                workspace_uris, status, source, parent_conversation_id, nesting_depth
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        \`)

        insert.run(
            'conv-main',
            'Fix background task',
            'Second prompt line\\nwith detail',
            5,
            '2026-11-22 09:19:08.9810408+00:00',
            JSON.stringify(['file:///tmp/my%20repo']),
            'CASCADE_RUN_STATUS_IDLE',
            '',
            '',
            0
        )
        insert.run(
            'conv-untitled',
            '',
            'ping first message',
            2,
            '2026-11-21 14:33:22.2333537+00:00',
            JSON.stringify(['file:///tmp/other']),
            'CASCADE_RUN_STATUS_IDLE',
            '',
            '',
            0
        )
        insert.run(
            'conv-subagent',
            'Subagent',
            'inner task',
            4,
            '2026-11-22 10:00:00.000000+00:00',
            JSON.stringify(['file:///tmp/my%20repo']),
            'CASCADE_RUN_STATUS_IDLE',
            '',
            'conv-main',
            1
        )
        insert.run(
            'conv-missing-file',
            'Ghost',
            'gone',
            3,
            '2026-11-22 11:00:00.000000+00:00',
            JSON.stringify(['file:///tmp/my%20repo']),
            'CASCADE_RUN_STATUS_IDLE',
            '',
            '',
            0
        )
        db.close()

        writeTranscript(root, 'conv-main', [
            {
                step_index: 0,
                source: 'USER_EXPLICIT',
                type: 'USER_INPUT',
                status: 'DONE',
                created_at: '2026-11-22T09:10:00Z',
                content: '<USER_REQUEST>\\nRun tests cleanly\\n</USER_REQUEST>\\n<ADDITIONAL_METADATA>\\ntime\\n</ADDITIONAL_METADATA>'
            },
            {
                step_index: 1,
                source: 'MODEL',
                type: 'PLANNER_RESPONSE',
                status: 'DONE',
                created_at: '2026-11-22T09:10:01Z',
                thinking: 'Planning check',
                content: 'Checking now',
                tool_calls: [{
                    name: 'run_command',
                    args: { CommandLine: JSON.stringify('echo hi'), Cwd: JSON.stringify('/tmp/my repo') }
                }]
            },
            {
                step_index: 2,
                source: 'MODEL',
                type: 'GENERIC',
                status: 'DONE',
                created_at: '2026-11-22T09:10:02Z',
                content: 'Command still running in background. Task id "conv-main/task-1"',
                truncated_fields: ['content']
            },
            {
                step_index: 3,
                source: 'USER_EXPLICIT',
                type: 'USER_INPUT',
                status: 'DONE',
                created_at: '2026-11-22T09:10:03Z',
                content: '<USER_REQUEST>\\n' + AGY_WAKEUP_CONTINUE_PROMPT + '\\n</USER_REQUEST>'
            },
            {
                step_index: 4,
                source: 'SYSTEM',
                type: 'SYSTEM_MESSAGE',
                status: 'DONE',
                created_at: '2026-11-22T09:10:04Z',
                content: '<SYSTEM_MESSAGE>Task id "conv-main/task-1" finished with result:\\nCommand exited with code 0.\\n\\nCommand output:\\nhi\\n</SYSTEM_MESSAGE>'
            },
            {
                step_index: 5,
                source: 'MODEL',
                type: 'PLANNER_RESPONSE',
                status: 'DONE',
                tool_calls: [{
                    name: 'ask_question',
                    args: { questions: JSON.stringify([{ question: 'Which?', options: ['A', 'B'] }]) }
                }]
            },
            { step_index: 6, source: 'MODEL', type: 'ASK_QUESTION', status: 'DONE', content: 'A' }
        ], [
            {
                step_index: 2,
                source: 'MODEL',
                type: 'GENERIC',
                status: 'DONE',
                created_at: '2026-11-22T09:10:02Z',
                content: 'Created At: 2026-11-22T09:10:02Z\\nCommand running in background.\\nTool is running as a background task with task id: conv-main/task-1'
            }
        ])

        writeTranscript(root, 'conv-untitled', [
            {
                step_index: 0,
                source: 'USER_EXPLICIT',
                type: 'USER_INPUT',
                status: 'DONE',
                created_at: '2026-11-21T14:33:18Z',
                content: '<USER_REQUEST>\\nping first message\\n</USER_REQUEST>'
            },
            {
                step_index: 1,
                source: 'MODEL',
                type: 'PLANNER_RESPONSE',
                status: 'DONE',
                created_at: '2026-11-21T14:33:19Z',
                content: 'pong'
            }
        ])

        writeTranscript(root, 'conv-subagent', [
            {
                step_index: 0,
                source: 'USER_EXPLICIT',
                type: 'USER_INPUT',
                status: 'DONE',
                created_at: '2026-11-22T10:00:00Z',
                content: '<USER_REQUEST>\\nsubagent prompt\\n</USER_REQUEST>'
            }
        ])

        const summaries = await listLocalAgySessionSummaries({ appDataDir: root })
        const firstRead = await listLocalAgySessionsWithMessagesByIds(new Set(['conv-main']), { appDataDir: root })
        const secondRead = await listLocalAgySessionsWithMessagesByIds(new Set(['conv-main']), { appDataDir: root })
        const subagentRead = await listLocalAgySessionsWithMessagesByIds(new Set(['conv-subagent']), { appDataDir: root })

        results.db = {
            dbPath: getAgyDbPath(root),
            brainDir: getAgyBrainDir(root),
            summaries,
            firstRead,
            subagentCount: subagentRead.length,
            deterministicEqual: JSON.stringify(firstRead) === JSON.stringify(secondRead)
        }
    } finally {
        rmSync(root, { recursive: true, force: true })
    }
}

// 2. Filesystem fallback without conversation_summaries.db + lazy actions + flushing guards + fresh reads
{
    const root = mkdtempSync(join(tmpdir(), 'hapi-agy-sessions-fs-'))
    try {
        writeTranscript(root, 'conv-fallback', [
            {
                step_index: 0,
                source: 'USER_EXPLICIT',
                type: 'USER_INPUT',
                status: 'DONE',
                created_at: '2026-11-22T01:00:00Z',
                content: '<USER_REQUEST>\\nFallback question\\n</USER_REQUEST>'
            },
            {
                step_index: 1,
                source: 'MODEL',
                type: 'PLANNER_RESPONSE',
                status: 'DONE',
                created_at: '2026-11-22T01:00:02Z',
                content: 'Fallback answer'
            }
        ])
        results.fallback = {
            summaries: await listLocalAgySessionSummaries({ appDataDir: root }),
            withMessages: await listLocalAgySessionsWithMessagesByIds(new Set(['conv-fallback']), { appDataDir: root })
        }

        // Append-only stability when action steps arrive lazily after a multi-call planner step
        writeTranscript(root, 'conv-late-action', [
            {
                step_index: 0,
                source: 'USER_EXPLICIT',
                type: 'USER_INPUT',
                status: 'DONE',
                created_at: '2026-11-22T02:00:00Z',
                content: '<USER_REQUEST>\\nRead two files\\n</USER_REQUEST>'
            },
            {
                step_index: 1,
                source: 'MODEL',
                type: 'PLANNER_RESPONSE',
                status: 'DONE',
                created_at: '2026-11-22T02:00:01Z',
                tool_calls: [
                    { name: 'read_file', args: { Path: JSON.stringify('/tmp/a.txt') } },
                    { name: 'read_file', args: { Path: JSON.stringify('/tmp/b.txt') } }
                ]
            }
        ])
        const beforeActions = (await listLocalAgySessionsWithMessagesByIds(new Set(['conv-late-action']), { appDataDir: root }))[0]!

        writeTranscript(root, 'conv-late-action', [
            {
                step_index: 0,
                source: 'USER_EXPLICIT',
                type: 'USER_INPUT',
                status: 'DONE',
                created_at: '2026-11-22T02:00:00Z',
                content: '<USER_REQUEST>\\nRead two files\\n</USER_REQUEST>'
            },
            {
                step_index: 1,
                source: 'MODEL',
                type: 'PLANNER_RESPONSE',
                status: 'DONE',
                created_at: '2026-11-22T02:00:01Z',
                tool_calls: [
                    { name: 'read_file', args: { Path: JSON.stringify('/tmp/a.txt') } },
                    { name: 'read_file', args: { Path: JSON.stringify('/tmp/b.txt') } }
                ]
            },
            {
                step_index: 2,
                source: 'MODEL',
                type: 'GENERIC',
                status: 'ERROR',
                created_at: '2026-11-22T02:00:02Z',
                content: 'ENOENT: missing a.txt'
            }
        ])
        const afterFirstAction = (await listLocalAgySessionsWithMessagesByIds(new Set(['conv-late-action']), { appDataDir: root }))[0]!

        writeTranscript(root, 'conv-late-action', [
            {
                step_index: 0,
                source: 'USER_EXPLICIT',
                type: 'USER_INPUT',
                status: 'DONE',
                created_at: '2026-11-22T02:00:00Z',
                content: '<USER_REQUEST>\\nRead two files\\n</USER_REQUEST>'
            },
            {
                step_index: 1,
                source: 'MODEL',
                type: 'PLANNER_RESPONSE',
                status: 'DONE',
                created_at: '2026-11-22T02:00:01Z',
                tool_calls: [
                    { name: 'read_file', args: { Path: JSON.stringify('/tmp/a.txt') } },
                    { name: 'read_file', args: { Path: JSON.stringify('/tmp/b.txt') } }
                ]
            },
            {
                step_index: 2,
                source: 'MODEL',
                type: 'GENERIC',
                status: 'ERROR',
                created_at: '2026-11-22T02:00:02Z',
                content: 'ENOENT: missing a.txt'
            },
            {
                step_index: 3,
                source: 'MODEL',
                type: 'GENERIC',
                status: 'DONE',
                created_at: '2026-11-22T02:00:03Z',
                content: 'b contents'
            }
        ])
        const afterSecondAction = (await listLocalAgySessionsWithMessagesByIds(new Set(['conv-late-action']), { appDataDir: root }))[0]!
        results.lateAction = { beforeActions, afterFirstAction, afterSecondAction }

        // Truncated compact rows fail closed with importError until transcript_full.jsonl flushes
        writeTranscript(root, 'conv-trunc-prefix', [
            {
                step_index: 0,
                source: 'USER_EXPLICIT',
                type: 'USER_INPUT',
                status: 'DONE',
                created_at: '2026-11-22T03:00:00Z',
                content: '<USER_REQUEST>\\nStart task\\n</USER_REQUEST>'
            },
            {
                step_index: 1,
                source: 'MODEL',
                type: 'PLANNER_RESPONSE',
                status: 'DONE',
                created_at: '2026-11-22T03:00:01Z',
                content: 'First complete answer'
            },
            {
                step_index: 2,
                source: 'MODEL',
                type: 'PLANNER_RESPONSE',
                status: 'DONE',
                created_at: '2026-11-22T03:00:02Z',
                truncated_fields: ['content'],
                content: 'Clipped answer...'
            }
        ])
        const beforeFull = (await listLocalAgySessionsWithMessagesByIds(new Set(['conv-trunc-prefix']), { appDataDir: root }))[0]!
        writeTranscript(
            root,
            'conv-trunc-prefix',
            [
                {
                    step_index: 0,
                    source: 'USER_EXPLICIT',
                    type: 'USER_INPUT',
                    status: 'DONE',
                    created_at: '2026-11-22T03:00:00Z',
                    content: '<USER_REQUEST>\\nStart task\\n</USER_REQUEST>'
                },
                {
                    step_index: 1,
                    source: 'MODEL',
                    type: 'PLANNER_RESPONSE',
                    status: 'DONE',
                    created_at: '2026-11-22T03:00:01Z',
                    content: 'First complete answer'
                },
                {
                    step_index: 2,
                    source: 'MODEL',
                    type: 'PLANNER_RESPONSE',
                    status: 'DONE',
                    created_at: '2026-11-22T03:00:02Z',
                    truncated_fields: ['content'],
                    content: 'Clipped answer...'
                }
            ],
            [
                {
                    step_index: 2,
                    source: 'MODEL',
                    type: 'PLANNER_RESPONSE',
                    status: 'DONE',
                    created_at: '2026-11-22T03:00:02Z',
                    content: 'Full unclipped second answer'
                }
            ]
        )
        const afterFull = (await listLocalAgySessionsWithMessagesByIds(new Set(['conv-trunc-prefix']), { appDataDir: root }))[0]!

        // Incomplete trailing line (no trailing newline) returns per-session importError
        writeTranscript(root, 'conv-tail', [{ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'start' }])
        const tailFile = join(root, 'brain', 'conv-tail', '.system_generated', 'logs', 'transcript.jsonl')
        const tail = JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'finished' })
        appendFileSync(tailFile, tail.slice(0, -2))
        const unfinished = (await listLocalAgySessionsWithMessagesByIds(new Set(['conv-tail']), { appDataDir: root }))[0]!
        appendFileSync(tailFile, tail.slice(-2) + '\\n')
        const finished = (await listLocalAgySessionsWithMessagesByIds(new Set(['conv-tail']), { appDataDir: root }))[0]!
        results.tail = { pending: unfinished.importError, error: finished.importError, count: finished.messages.length }

        // Rewrite equal-length content past file header on same inode -> fresh read observes edit
        const rewrite = (text: string) => writeTranscript(root, 'conv-rewrite', [
            { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'p'.repeat(180) },
            { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: text }
        ])
        rewrite('alpha')
        const selected = new Set(['conv-rewrite'])
        await listLocalAgySessionsWithMessagesByIds(selected, { appDataDir: root })
        rewrite('bravo')
        const reread = await listLocalAgySessionsWithMessagesByIds(selected, { appDataDir: root })
        results.rewritten = reread[0]?.messages.at(-1)?.content.content.data?.message

        // Batch containing truncated head + empty file + valid session isolates errors per session
        writeTranscript(root, 'conv-trunc-head', [
            {
                step_index: 0,
                source: 'USER_EXPLICIT',
                type: 'USER_INPUT',
                status: 'DONE',
                created_at: '2026-11-22T04:00:00Z',
                truncated_fields: ['content'],
                content: '<USER_REQUEST>\\nClipped...'
            }
        ])
        writeTranscript(root, 'conv-empty-file', [])
        const batchWithUnfinished = await listLocalAgySessionsWithMessagesByIds(
            new Set(['conv-trunc-head', 'conv-empty-file', 'conv-trunc-prefix']),
            { appDataDir: root }
        )
        results.truncated = {
            beforeFull,
            afterFull,
            headError: batchWithUnfinished.find((item) => item.id === 'conv-trunc-head')?.importError ?? null,
            emptyError: batchWithUnfinished.find((item) => item.id === 'conv-empty-file')?.importError ?? null,
            batchIds: batchWithUnfinished.map((item) => item.id)
        }

        // Unsettled RUNNING planner step blocks import until settled to DONE
        writeTranscript(root, 'conv-running-planner', [
            {
                step_index: 0,
                source: 'USER_EXPLICIT',
                type: 'USER_INPUT',
                status: 'DONE',
                created_at: '2026-11-22T05:00:00Z',
                content: '<USER_REQUEST>\\nFinish answer\\n</USER_REQUEST>'
            },
            {
                step_index: 1,
                source: 'MODEL',
                type: 'PLANNER_RESPONSE',
                status: 'RUNNING',
                created_at: '2026-11-22T05:00:01Z',
                content: 'partial text'
            }
        ])
        const beforeSettled = (await listLocalAgySessionsWithMessagesByIds(new Set(['conv-running-planner']), { appDataDir: root }))[0]!
        writeTranscript(root, 'conv-running-planner', [
            {
                step_index: 0,
                source: 'USER_EXPLICIT',
                type: 'USER_INPUT',
                status: 'DONE',
                created_at: '2026-11-22T05:00:00Z',
                content: '<USER_REQUEST>\\nFinish answer\\n</USER_REQUEST>'
            },
            {
                step_index: 1,
                source: 'MODEL',
                type: 'PLANNER_RESPONSE',
                status: 'DONE',
                created_at: '2026-11-22T05:00:01Z',
                content: 'complete rewritten text'
            }
        ])
        const afterSettled = (await listLocalAgySessionsWithMessagesByIds(new Set(['conv-running-planner']), { appDataDir: root }))[0]!
        results.runningPlanner = { beforeSettled, afterSettled }
    } finally {
        rmSync(root, { recursive: true, force: true })
    }
}

console.log(JSON.stringify(results))
`

function runBunSuite() {
    const res = spawnSync('bun', ['--eval', RUNNER], {
        cwd: join(__dirname),
        encoding: 'utf8'
    })
    if (res.status !== 0) {
        throw new Error(`bun runner failed (exit ${res.status}):\nstdout: ${res.stdout}\nstderr: ${res.stderr}`)
    }
    return JSON.parse(res.stdout.trim()) as {
        db: {
            dbPath: string
            brainDir: string
            summaries: Array<{ id: string; title: string; cwd?: string | null; modifiedAt: number }>
            firstRead: Array<{
                id: string
                title: string
                cwd?: string | null
                messageCount?: number
                messages: Array<{ localId: string; anchor: string; content: { role: string; content: { type: string; data?: Record<string, unknown>; text?: string } } }>
            }>
            subagentCount: number
            deterministicEqual: boolean
        }
        fallback: {
            summaries: Array<{ id: string; title: string; messageCount?: number }>
            withMessages: Array<{ id: string; cwd?: string | null; messages: Array<{ localId: string; content: Record<string, unknown> }> }>
        }
        lateAction: {
            beforeActions: { importError?: string; messages: Array<{ localId: string; anchor: string; content: Record<string, unknown> }> }
            afterFirstAction: { importError?: string; messages: Array<{ localId: string; anchor: string; content: Record<string, unknown> }> }
            afterSecondAction: { importError?: string; messages: Array<{ localId: string; anchor: string; content: Record<string, unknown> }> }
        }
        tail: { pending?: string; error?: string; count: number }
        rewritten: string
        truncated: {
            beforeFull: { importError?: string; messages: Array<{ localId: string; anchor: string; content: Record<string, unknown> }> }
            afterFull: { messages: Array<{ localId: string; anchor: string; content: Record<string, unknown> }> }
            headError: string | null
            emptyError: string | null
            batchIds: string[]
        }
        runningPlanner: {
            beforeSettled: { importError?: string; messages: Array<{ localId: string; anchor: string; content: Record<string, unknown> }> }
            afterSettled: { importError?: string; messages: Array<{ localId: string; anchor: string; content: Record<string, unknown> }> }
        }
    }
}

describe('agySessions reader', () => {
    it('lists summaries from SQLite, falls back to brain/, normalizes transcripts, and guards unsettled files', () => {
        const output = runBunSuite()

        expect(output.db.dbPath).toMatch(/conversation_summaries\.db$/)
        expect(output.db.brainDir).toMatch(/brain$/)
        expect(output.db.summaries.map((item) => item.id)).toEqual(['conv-main', 'conv-untitled'])
        expect(output.db.summaries[0]).toMatchObject({
            id: 'conv-main',
            title: 'Fix background task',
            cwd: '/tmp/my repo'
        })
        expect(output.db.summaries[1]?.title).toBe('ping first message')
        expect(output.db.subagentCount).toBe(0)
        expect(output.db.deterministicEqual).toBe(true)

        const main = output.db.firstRead[0]!
        expect(main.cwd).toBe('/tmp/my repo')
        expect(main.messages[0]).toMatchObject({
            localId: 'agy:conv-main:step:0:0',
            anchor: 'step:0:0',
            content: {
                role: 'user',
                content: { type: 'text', text: 'Run tests cleanly' }
            }
        })
        const agentPayloads = main.messages
            .filter((message) => message.content.role === 'agent')
            .map((message) => ({ localId: message.localId, data: message.content.content.data! }))

        expect(agentPayloads[0]).toMatchObject({
            localId: 'agy:conv-main:step:1:reasoning',
            data: { type: 'reasoning', message: 'Planning check', id: 'agy:conv-main:step:1:reasoning' }
        })
        expect(agentPayloads[1]).toMatchObject({
            localId: 'agy:conv-main:step:1:text',
            data: { type: 'message', message: 'Checking now' }
        })
        expect(agentPayloads[2]).toMatchObject({
            localId: 'agy:conv-main:step:1:call:0',
            data: { type: 'tool-call', name: 'Bash', callId: 'agy-wakeup-conv-main-1-0', input: { command: 'echo hi', cwd: '/tmp/my repo' } }
        })
        expect(agentPayloads[3]).toMatchObject({
            localId: 'agy:conv-main:step:2:0',
            data: {
                type: 'tool-call-result',
                callId: 'agy-wakeup-conv-main-1-0',
                output: AGY_BACKGROUND_COMMAND_RESULT,
                is_error: false
            }
        })
        expect(agentPayloads[4]).toMatchObject({
            localId: 'agy:conv-main:step:4:0',
            data: { type: 'tool-call-result', callId: 'agy-wakeup-conv-main-1-0', output: { stdout: 'hi', exit_code: 0 }, is_error: false }
        })
        expect(agentPayloads).toContainEqual(expect.objectContaining({
            localId: 'agy:conv-main:step:5:call:0',
            data: expect.objectContaining({ type: 'tool-call', name: 'AskUserQuestion' })
        }))

        expect(output.fallback.summaries).toHaveLength(1)
        expect(output.fallback.summaries[0]).toMatchObject({
            id: 'conv-fallback',
            title: 'Fallback question',
            messageCount: 2
        })
        expect(output.fallback.withMessages[0]?.cwd).toBeNull()
        expect(output.fallback.withMessages[0]?.messages).toHaveLength(2)

        const { beforeActions, afterFirstAction, afterSecondAction } = output.lateAction
        expect(beforeActions.importError).toContain('still flushing')
        expect(afterFirstAction.importError).toContain('still flushing')
        expect(afterSecondAction.importError).toBeUndefined()
        expect(afterSecondAction.messages).toHaveLength(5)
        expect(afterSecondAction.messages.slice(0, 3)).toEqual(beforeActions.messages)
        expect(afterSecondAction.messages.slice(0, 4)).toEqual(afterFirstAction.messages)
        expect(afterSecondAction.messages[3]).toMatchObject({
            localId: 'agy:conv-late-action:step:2:0',
            anchor: 'step:2:0',
            content: {
                role: 'agent',
                content: {
                    type: 'codex',
                    data: {
                        type: 'tool-call-result',
                        callId: 'agy-wakeup-conv-late-action-1-0',
                        output: 'ENOENT: missing a.txt',
                        is_error: true
                    }
                }
            }
        })

        expect(output.tail.pending).toContain('still flushing')
        expect(output.tail.error).toBeUndefined()
        expect(output.tail.count).toBe(2)
        expect(output.rewritten).toBe('bravo')

        const { beforeFull, afterFull, headError, emptyError } = output.truncated
        expect(beforeFull.importError).toContain('still flushing')
        expect(afterFull.messages).toHaveLength(3)
        expect(afterFull.messages[2]).toMatchObject({
            localId: 'agy:conv-trunc-prefix:step:2:text',
            content: {
                role: 'agent',
                content: {
                    type: 'codex',
                    data: { type: 'message', message: 'Full unclipped second answer' }
                }
            }
        })
        expect(headError).toContain('still flushing')
        expect(emptyError).toContain('still flushing')
        expect(output.truncated.batchIds).toEqual(expect.arrayContaining(['conv-trunc-head', 'conv-empty-file', 'conv-trunc-prefix']))

        expect(output.runningPlanner.beforeSettled.importError).toContain('still flushing')
        expect(output.runningPlanner.afterSettled.importError).toBeUndefined()
        expect(output.runningPlanner.afterSettled.messages).toHaveLength(2)
    })

    it('checks whether individual transcript steps have settled', () => {
        expect(isAgyTranscriptStepSettled({
            step_index: 0,
            source: 'USER_EXPLICIT',
            type: 'USER_INPUT',
            status: 'DONE',
            content: '<USER_REQUEST>\nhi\n</USER_REQUEST>'
        })).toBe(true)
        expect(isAgyTranscriptStepSettled({
            step_index: 1,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'RUNNING',
            content: 'streaming...'
        })).toBe(false)
        expect(isAgyTranscriptStepSettled({
            step_index: 2,
            source: 'MODEL',
            type: 'GENERIC',
            status: 'RUNNING',
            content: 'Tool is running as a background task with task id: conv-1/task-1'
        })).toBe(true)
        expect(isAgyTranscriptStepSettled({
            step_index: 3,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            truncated_fields: ['content'],
            content: 'clipped'
        })).toBe(false)
    })

    it('rejects malformed rows on fresh import reads while keeping incremental wakeup reads tolerant', async () => {
        const root = mkdtempSync(join(tmpdir(), 'hapi-agy-malformed-'))
        try {
            const sessionId = 'conv-malformed'
            const logsDir = join(root, 'brain', sessionId, '.system_generated', 'logs')
            mkdirSync(logsDir, { recursive: true })
            writeFileSync(
                join(logsDir, 'transcript.jsonl'),
                [
                    JSON.stringify({
                        step_index: 0,
                        source: 'USER_EXPLICIT',
                        type: 'USER_INPUT',
                        status: 'DONE',
                        content: '<USER_REQUEST>\nhello\n</USER_REQUEST>'
                    }),
                    '{not valid json',
                    JSON.stringify({
                        step_index: 2,
                        source: 'MODEL',
                        type: 'PLANNER_RESPONSE',
                        status: 'DONE',
                        content: 'world'
                    })
                ].join('\n') + '\n'
            )

            const imported = await listLocalAgySessionsWithMessagesByIds(new Set([sessionId]), {
                appDataDir: root,
                opener: async () => null
            })
            expect(imported).toHaveLength(1)
            expect(imported[0]?.importError).toContain('malformed step row')

            // Incremental wakeup reads remain tolerant and still return valid steps.
            const incremental = readAgyTranscriptStepsAfter(join(root, 'brain'), sessionId, -1)
            expect(incremental.map((step) => step.step_index)).toEqual([0, 2])
        } finally {
            rmSync(root, { recursive: true, force: true })
        }
    })

    it('rejects syntactically valid rows with corrupted step payloads on fresh import reads', async () => {
        const cases: Array<{ name: string; badRow: Record<string, unknown> }> = [
            {
                name: 'USER_INPUT numeric content',
                badRow: { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 123 }
            },
            {
                name: 'SYSTEM_MESSAGE object content',
                badRow: { step_index: 1, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: { text: 'bad' } }
            },
            {
                name: 'PLANNER_RESPONSE non-array tool_calls',
                badRow: { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: 'oops' }
            },
            {
                name: 'PLANNER_RESPONSE tool_call missing valid name',
                badRow: { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 42, args: {} }] }
            },
            {
                name: 'PLANNER_RESPONSE tool_call non-object args',
                badRow: { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: 'bad' }] }
            },
            {
                name: 'MODEL action numeric content',
                badRow: { step_index: 1, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 99 }
            }
        ]

        const root = mkdtempSync(join(tmpdir(), 'hapi-agy-bad-payload-'))
        try {
            for (let i = 0; i < cases.length; i += 1) {
                const sessionId = `conv-bad-payload-${i}`
                const logsDir = join(root, 'brain', sessionId, '.system_generated', 'logs')
                mkdirSync(logsDir, { recursive: true })
                writeFileSync(
                    join(logsDir, 'transcript.jsonl'),
                    [
                        JSON.stringify({
                            step_index: 0,
                            source: 'USER_EXPLICIT',
                            type: 'USER_INPUT',
                            status: 'DONE',
                            content: '<USER_REQUEST>\nvalid\n</USER_REQUEST>'
                        }),
                        JSON.stringify(cases[i]!.badRow),
                        JSON.stringify({
                            step_index: 2,
                            source: 'MODEL',
                            type: 'PLANNER_RESPONSE',
                            status: 'DONE',
                            content: 'after'
                        })
                    ].join('\n') + '\n'
                )

                const imported = await listLocalAgySessionsWithMessagesByIds(new Set([sessionId]), {
                    appDataDir: root,
                    opener: async () => null
                })
                expect(imported[0]?.importError, cases[i]!.name).toContain('malformed step row')

                // Incremental wakeup reads remain tolerant.
                const incremental = readAgyTranscriptStepsAfter(join(root, 'brain'), sessionId, -1)
                expect(incremental.map((step) => step.step_index), cases[i]!.name).toEqual([0, 1, 2])
            }
        } finally {
            rmSync(root, { recursive: true, force: true })
        }
    })

    it('emits a terminal stopped tool_result with a stable anchor when manage_task kills a background command', async () => {
        const root = mkdtempSync(join(tmpdir(), 'hapi-agy-bg-kill-'))
        try {
            const sessionId = 'conv-bg-kill'
            const logsDir = join(root, 'brain', sessionId, '.system_generated', 'logs')
            mkdirSync(logsDir, { recursive: true })
            writeFileSync(
                join(logsDir, 'transcript.jsonl'),
                [
                    {
                        step_index: 0,
                        source: 'USER_EXPLICIT',
                        type: 'USER_INPUT',
                        status: 'DONE',
                        created_at: '2026-12-08T01:00:00Z',
                        content: '<USER_REQUEST>\nstart and stop server\n</USER_REQUEST>'
                    },
                    {
                        step_index: 1,
                        source: 'MODEL',
                        type: 'PLANNER_RESPONSE',
                        status: 'DONE',
                        created_at: '2026-12-08T01:00:01Z',
                        tool_calls: [{ name: 'run_command', args: { CommandLine: '"sleep 60"', Cwd: '"/tmp/repo"' } }]
                    },
                    {
                        step_index: 2,
                        source: 'MODEL',
                        type: 'RUN_COMMAND',
                        status: 'RUNNING',
                        created_at: '2026-12-08T01:00:02Z',
                        content: `Tool is running as a background task with task id: ${sessionId}/task-1`
                    },
                    {
                        step_index: 3,
                        source: 'MODEL',
                        type: 'PLANNER_RESPONSE',
                        status: 'DONE',
                        created_at: '2026-12-08T01:00:03Z',
                        tool_calls: [{ name: 'manage_task', args: { Action: '"kill"', TaskId: '"task-1"' } }]
                    },
                    {
                        step_index: 4,
                        source: 'MODEL',
                        type: 'MANAGE_TASK',
                        status: 'DONE',
                        created_at: '2026-12-08T01:00:04Z',
                        content: 'Killed task-1'
                    }
                ].map((row) => JSON.stringify(row)).join('\n') + '\n'
            )

            const first = (await listLocalAgySessionsWithMessagesByIds(new Set([sessionId]), {
                appDataDir: root,
                opener: async () => null
            }))[0]!
            const second = (await listLocalAgySessionsWithMessagesByIds(new Set([sessionId]), {
                appDataDir: root,
                opener: async () => null
            }))[0]!

            expect(first.importError).toBeUndefined()
            expect(first.messages).toEqual(second.messages)

            const killedResult = first.messages.find((message) => message.anchor === 'step:4:killed')
            expect(killedResult).toMatchObject({
                localId: `agy:${sessionId}:step:4:killed`,
                anchor: 'step:4:killed',
                content: {
                    role: 'agent',
                    content: {
                        type: 'codex',
                        data: {
                            type: 'tool-call-result',
                            callId: `agy-wakeup-${sessionId}-1-0`,
                            output: { stdout: 'Background task stopped.' },
                            is_error: false
                        }
                    }
                }
            })
        } finally {
            rmSync(root, { recursive: true, force: true })
        }
    })

    it('applies workspace-root filtering before enforcing the discovery limit in both SQLite and fallback modes', async () => {
        const root = mkdtempSync(join(tmpdir(), 'hapi-agy-limit-'))
        try {
            const mkTranscript = (id: string, mtimeMs?: number) => {
                const logsDir = join(root, 'brain', id, '.system_generated', 'logs')
                mkdirSync(logsDir, { recursive: true })
                const file = join(logsDir, 'transcript.jsonl')
                writeFileSync(
                    file,
                    JSON.stringify({
                        step_index: 0,
                        source: 'USER_EXPLICIT',
                        type: 'USER_INPUT',
                        status: 'DONE',
                        content: `<USER_REQUEST>\n${id}\n</USER_REQUEST>`
                    }) + '\n'
                )
                return file
            }

            mkTranscript('conv-disallowed-1')
            mkTranscript('conv-disallowed-2')
            mkTranscript('conv-allowed-old')

            const sqliteRows = [
                {
                    conversation_id: 'conv-disallowed-1',
                    title: 'Disallowed 1',
                    preview: 'nope',
                    step_count: 1,
                    last_modified_time: '2026-12-08T03:00:00Z',
                    workspace_uris: JSON.stringify(['file:///outside/1'])
                },
                {
                    conversation_id: 'conv-disallowed-2',
                    title: 'Disallowed 2',
                    preview: 'nope',
                    step_count: 1,
                    last_modified_time: '2026-12-08T02:00:00Z',
                    workspace_uris: JSON.stringify(['file:///outside/2'])
                },
                {
                    conversation_id: 'conv-allowed-old',
                    title: 'Allowed older',
                    preview: 'yes',
                    step_count: 1,
                    last_modified_time: '2026-12-08T01:00:00Z',
                    workspace_uris: JSON.stringify(['file:///allowed/project'])
                }
            ]

            const filtered = await listLocalAgySessionSummaries({
                appDataDir: root,
                limit: 1,
                opener: async () => ({
                    query: (sql: string) => ({
                        all: () => sql.includes('sqlite_master') ? [{ name: 'conversation_summaries' }] : sqliteRows
                    }),
                    close: () => {}
                }),
                isWithinWorkspaceRoots: async (session) => session.cwd === '/allowed/project'
            })
            expect(filtered.map((item) => item.id)).toEqual(['conv-allowed-old'])

            // Fallback mode also rejects unverified null-cwd transcripts before filling the limit.
            const fallbackFiltered = await listLocalAgySessionSummaries({
                appDataDir: root,
                limit: 1,
                opener: async () => null,
                isWithinWorkspaceRoots: async (session) => Boolean(session.cwd)
            })
            expect(fallbackFiltered).toEqual([])
        } finally {
            rmSync(root, { recursive: true, force: true })
        }
    })
})
