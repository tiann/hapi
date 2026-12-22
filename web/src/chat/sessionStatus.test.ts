import { describe, expect, it } from 'vitest'
import type { ChatBlock, ToolCallBlock } from '@/chat/types'
import { buildSessionStatusData } from './sessionStatus'

function toolBlock(overrides: Omit<Partial<ToolCallBlock>, 'tool'> & {
    name: string
    tool?: Partial<ToolCallBlock['tool']>
}): ToolCallBlock {
    const { name, tool, ...blockOverrides } = overrides
    return {
        kind: 'tool-call',
        id: overrides.id ?? `block-${name}`,
        localId: null,
        createdAt: overrides.createdAt ?? 100,
        children: overrides.children ?? [],
        tool: {
            id: tool?.id ?? `tool-${name}`,
            name,
            state: tool?.state ?? 'running',
            input: tool?.input ?? {},
            createdAt: overrides.createdAt ?? 100,
            startedAt: tool?.startedAt ?? null,
            startUnavailable: tool?.startUnavailable,
            completedAt: tool?.completedAt ?? null,
            execStartedAt: null,
            execCompletedAt: null,
            description: tool?.description ?? null,
            result: tool?.result
        },
        ...blockOverrides
    }
}

describe('buildSessionStatusData', () => {
    it('returns null when the session has no hidden status', () => {
        expect(buildSessionStatusData({ goal: null, tasks: [], blocks: [] })).toBeNull()
    })

    it('keeps goal and ordered task snapshots', () => {
        const goal = {
            threadId: 'thread-1',
            objective: 'Ship status panel',
            status: 'active' as const,
            tokenBudget: 50_000,
            tokensUsed: 10_000,
            timeUsedSeconds: 120,
            createdAt: 1,
            updatedAt: 2
        }
        const tasks = [
            { id: '1', content: 'Research', priority: 'medium' as const, status: 'completed' as const },
            { id: '2', content: 'Implement', priority: 'high' as const, status: 'in_progress' as const }
        ]

        expect(buildSessionStatusData({ goal, tasks, blocks: [] })).toMatchObject({ goal, tasks })
    })

    it('lists only active or failed subagents', () => {
        const blocks: ChatBlock[] = [
            toolBlock({ name: 'CodexAgent', tool: { id: 'agent-1', state: 'running', input: { summary: 'Inspect API', activity: 'Reading files' } } }),
            toolBlock({ name: 'Agent', tool: { id: 'agent-2', state: 'error', input: { description: 'Review changes' } } }),
            toolBlock({ name: 'Agent', tool: { id: 'agent-pending', state: 'pending', input: { description: 'Needs permission' } } }),
            toolBlock({
                name: 'Task',
                tool: { id: 'agent-3', state: 'completed', input: { description: 'Done' } },
                children: [
                    toolBlock({ name: 'Agent', tool: { id: 'agent-4', input: { description: 'Nested work' } } })
                ]
            })
        ]

        expect(buildSessionStatusData({ goal: null, tasks: [], blocks })?.subagents).toEqual([
            expect.objectContaining({ id: 'agent-1', title: 'Inspect API', detail: 'Reading files', state: 'running', endedAt: null }),
            expect.objectContaining({ id: 'agent-2', title: 'Review changes', state: 'error', endedAt: null }),
            expect.objectContaining({ id: 'agent-pending', state: 'waiting', startedAt: null }),
            expect.objectContaining({ id: 'agent-4', title: 'Nested work', state: 'running' })
        ])
    })

    it('preserves unknown recovered start and finish times', () => {
        const blocks = [
            toolBlock({ name: 'CodexAgent', createdAt: 1_000,
                tool: { id: 'active', state: 'running', startedAt: null, startUnavailable: true } }),
            toolBlock({ name: 'CodexAgent', createdAt: 1_000,
                tool: { id: 'failed', state: 'error', startedAt: 10_000, completedAt: null } })
        ]
        expect(buildSessionStatusData({ blocks, goal: null, tasks: [] })?.subagents).toEqual([
            expect.objectContaining({ id: 'active', state: 'running', startedAt: null, endedAt: null }),
            expect.objectContaining({ id: 'failed', state: 'error', startedAt: 10_000, endedAt: null })
        ])
    })

    it('finds the launch card when the result names an earlier launch first', () => {
        const blocks: ChatBlock[] = [toolBlock({
            name: 'Bash',
            tool: {
                id: 'bash-1',
                state: 'completed',
                input: { command: 'make watch', cwd: '/repo' },
                result: [
                    'Command running in background with ID: old-1',
                    'Command did not complete within its 2m timeout and was moved to the background (ID: bg-9)'
                ].join('\n'),
                startedAt: 50
            }
        })]

        expect(buildSessionStatusData({
            goal: null,
            tasks: [],
            blocks,
            backgroundTasks: [{ id: 'bg-9', type: 'local_bash', description: 'Watch' }]
        })?.terminals).toEqual([
            { id: 'bg-9', command: 'make watch', cwd: '/repo', startedAt: 50 }
        ])
    })

    it('lists Claude background tasks with the command that started them', () => {
        const blocks: ChatBlock[] = [toolBlock({
            name: 'Agent',
            tool: { state: 'completed' },
            children: [
                toolBlock({
                    name: 'Bash',
                    tool: {
                        id: 'bash-1',
                        state: 'completed',
                        input: { command: 'bun run dev', cwd: '/repo/web' },
                        result: 'Command running in background with ID: bg-1',
                        startedAt: 123
                    }
                }),
                toolBlock({
                    name: 'Bash',
                    tool: {
                        id: 'bash-ls',
                        state: 'completed',
                        input: { command: 'ls tasks' },
                        result: 'bg-2.output\nbg-3.output'
                    }
                }),
                toolBlock({
                    name: 'Bash',
                    tool: {
                        id: 'bash-2',
                        state: 'completed',
                        input: { command: 'bun test --watch' },
                        result: [{ type: 'text', text: 'Command was moved to the background (ID: bg-2).' }]
                    }
                })
            ]
        })]

        expect(buildSessionStatusData({
            goal: null,
            tasks: [],
            blocks,
            backgroundTasks: [
                { id: 'bg-2', type: 'local_bash', description: 'Watch tests' },
                { id: 'bg-3', type: 'local_bash', description: 'Start server' },
                { id: 'm-1', type: 'monitor_mcp', description: 'Watch deploy' }
            ]
        })?.terminals).toEqual([
            { id: 'bg-2', command: 'bun test --watch', cwd: null, startedAt: 100 },
            { id: 'bg-3', command: 'Start server', cwd: null, startedAt: null },
            { id: 'm-1', command: 'Watch deploy', cwd: null, startedAt: null }
        ])
        expect(buildSessionStatusData({ goal: null, tasks: [], blocks, backgroundTasks: [] })).toBeNull()
    })

    it('links a task to its card by call id without reading result text', () => {
        const blocks: ChatBlock[] = [toolBlock({
            name: 'Bash',
            tool: {
                id: 'call-1',
                state: 'completed',
                input: { command: 'bun run dev', cwd: '/repo/web' },
                result: 'unrelated output',
                startedAt: 555
            }
        })]

        expect(buildSessionStatusData({
            goal: null,
            tasks: [],
            blocks,
            backgroundTasks: [{ id: 'bash_1', type: 'local_bash', description: 'dev server', callId: 'call-1' }]
        })?.terminals).toEqual([
            { id: 'bash_1', command: 'bun run dev', cwd: '/repo/web', startedAt: 555 }
        ])
    })
})
