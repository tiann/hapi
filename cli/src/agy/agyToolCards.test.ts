import { describe, expect, it } from 'vitest';
import { AcpMessageHandler } from '@/agent/backends/acp/AcpMessageHandler';
import { convertAgentMessage } from '@/agent/messageConverter';
import type { AgentMessage } from '@/agent/types';
import captured from './__fixtures__/agy-1.5.28-tool-updates.json';
import { mapAgyToolCall, mapAgyToolResult, AGY_BACKGROUND_COMMAND_RESULT } from './agyToolCards';

type ToolCall = Extract<AgentMessage, { type: 'tool_call' }>;

function call(nativeName: string, args: Record<string, unknown>, extra: Partial<ToolCall> = {}): ToolCall {
    return {
        type: 'tool_call',
        id: 'call_1',
        name: 'some title',
        input: args,
        status: 'in_progress',
        title: 'some title',
        kind: 'other',
        nativeName,
        nativeArgs: args,
        ...extra
    };
}

describe('mapAgyToolCall', () => {
    it('maps run_command to Bash and drops the bookkeeping args', () => {
        const mapped = mapAgyToolCall(call('run_command', {
            CommandLine: 'ls -la', Cwd: '/tmp/x', WaitMsBeforeAsync: 5000, toolSummary: 'List files'
        }));
        expect(mapped).toMatchObject({
            name: 'Bash',
            input: { command: 'ls -la', cwd: '/tmp/x', description: 'List files' }
        });
        expect(mapped.input).not.toHaveProperty('WaitMsBeforeAsync');
    });

    it('maps read_file to Read', () => {
        expect(mapAgyToolCall(call('read_file', { Path: '/a/b.md' }))).toMatchObject({
            name: 'Read', input: { file_path: '/a/b.md' }, kind: 'agy-numbered-read'
        });
    });

    it('maps edit_file to an Edit diff input', () => {
        expect(mapAgyToolCall(call('edit_file', { Path: '/a/b.md', Target: 'two', Replacement: 'TWO' }))).toMatchObject({
            name: 'Edit', input: { file_path: '/a/b.md', old_string: 'two', new_string: 'TWO' }
        });
    });

    it('keeps an empty replacement so a deletion edit still has a diff', () => {
        expect(mapAgyToolCall(call('edit_file', { Path: '/a', Target: 'foo', Replacement: '' }))).toMatchObject({
            name: 'Edit',
            input: { file_path: '/a', old_string: 'foo', new_string: '' }
        });
    });

    it('keeps empty content so an empty-file write still renders', () => {
        expect(mapAgyToolCall(call('write_file', { Path: '/a', Content: '' }))).toMatchObject({
            name: 'Write',
            input: { file_path: '/a', content: '' }
        });
    });

    it('maps write_file to Write', () => {
        expect(mapAgyToolCall(call('write_file', { Path: '/a/c.md', Content: 'hello\n' }))).toMatchObject({
            name: 'Write', input: { file_path: '/a/c.md', content: 'hello\n' }
        });
    });

    it('shows an artifact write as a plan without the brain path', () => {
        const mapped = mapAgyToolCall(call('write_file', {
            Path: '/home/u/.gemini/antigravity-cli/brain/abc/plan.md',
            Content: '- [ ] step 1\n',
            ArtifactMetadata: { Summary: 'Haiku Plan', UserFacing: true, RequestFeedback: false }
        }, { title: 'File ../../../.gemini/antigravity-cli/brain/abc/plan.md' }));
        expect(mapped.name).toBe('ExitPlanMode');
        expect(mapped.input).toEqual({ plan: '# Haiku Plan\n\n- [ ] step 1\n' });
        expect(JSON.stringify({ title: mapped.title, input: mapped.input })).not.toContain('brain');
    });

    it('keeps an artifact that starts with its own heading as is', () => {
        const mapped = mapAgyToolCall(call('write_file', {
            Path: '/x/brain/p.md', Content: '# Own title\n\nbody',
            ArtifactMetadata: { Summary: 'Other' }
        }));
        expect(mapped.input).toEqual({ plan: '# Own title\n\nbody' });
    });

    it('maps search_web to WebSearch', () => {
        expect(mapAgyToolCall(call('search_web', { query: 'acp elicitation' }))).toMatchObject({
            name: 'WebSearch', input: { query: 'acp elicitation' }
        });
    });

    it('maps invoke_subagent to Task', () => {
        expect(mapAgyToolCall(call('invoke_subagent', {
            Prompt: 'Draw it', Role: 'Image Generator', TypeName: 'image-generator', Model: 'inherit'
        }))).toMatchObject({
            name: 'Task',
            input: { description: 'Image Generator', prompt: 'Draw it', subagent_type: 'image-generator' }
        });
    });

    it('maps native swarm, post_message, send_message, swarm_wait, and read_board calls', () => {
        expect(mapAgyToolCall(call('swarm', {
            action: 'add',
            name: 'parser',
            brief: 'Fix parser tests',
            model: 'gemini-4-argon-medium'
        }))).toMatchObject({
            name: 'Task',
            input: {
                description: 'Swarm worker: @parser',
                prompt: 'Fix parser tests',
                subagent_type: 'gemini-4-argon-medium'
            }
        });

        expect(mapAgyToolCall(call('swarm', {
            action: 'title',
            title: 'the parser rewrite'
        }))).toMatchObject({
            name: 'TeamCreate',
            input: { team_name: 'the parser rewrite' }
        });

        expect(mapAgyToolCall(call('swarm', {
            action: 'kill',
            name: 'parser'
        }))).toMatchObject({
            name: 'close_agent',
            input: { target: 'parser' }
        });

        expect(mapAgyToolCall(call('swarm', {
            action: 'status'
        }))).toMatchObject({
            name: 'list_agents',
            input: { path_prefix: 'status' }
        });

        expect(mapAgyToolCall(call('swarm', {
            action: 'model',
            name: 'parser',
            model: 'gemini-4-carbon-high'
        }))).toMatchObject({
            name: 'swarm',
            title: 'Switch @parser model',
            input: { name: 'gemini-4-carbon-high' }
        });

        expect(mapAgyToolCall(call('post_message', {
            text: '@parser check src/api.rs',
            channel: 'parser'
        }))).toMatchObject({
            name: 'SendMessage',
            input: {
                recipient: '#parser',
                summary: '@parser check src/api.rs'
            }
        });

        expect(mapAgyToolCall(call('send_message', {
            Recipient: 'conv-123',
            Message: 'Done with research'
        }))).toMatchObject({
            name: 'SendMessage',
            input: {
                recipient: 'conv-123',
                summary: 'Done with research'
            }
        });

        expect(mapAgyToolCall(call('swarm_wait', {
            since: 4
        }))).toMatchObject({
            name: 'wait_agent',
            input: { target: 'board > #4' }
        });

        expect(mapAgyToolCall(call('read_board', {
            since: 2,
            channel: 'parser'
        }))).toMatchObject({
            name: 'read_board',
            title: 'Read swarm board (#parser)',
            input: { name: 'since #2' }
        });
    });

    it('maps call_mcp_tool to the mcp card, parsing string arguments', () => {
        expect(mapAgyToolCall(call('call_mcp_tool', {
            ServerName: 'hapi', ToolName: 'change_title', Arguments: { title: 'T' }
        }))).toMatchObject({ name: 'mcp__hapi__change_title', input: { title: 'T' } });
        expect(mapAgyToolCall(call('call_mcp_tool', {
            ServerName: 'hapi', ToolName: 'change_title', Arguments: '{"title":"S"}'
        }))).toMatchObject({ name: 'mcp__hapi__change_title', input: { title: 'S' } });
    });

    it('leaves unknown agy tools, ask_question and calls without a native name alone', () => {
        const unknown = call('manage_task', { Action: 'update', TaskId: 'session/task-1' });
        expect(mapAgyToolCall(unknown)).toBe(unknown);
        const question = call('ask_question', { questions: [] });
        expect(mapAgyToolCall(question)).toBe(question);
        const plain: ToolCall = { type: 'tool_call', id: 'x', name: 'Read', input: {}, status: 'pending' };
        expect(mapAgyToolCall(plain)).toBe(plain);
    });

    it('keeps id, status, title and kind of the mapped call', () => {
        const mapped = mapAgyToolCall(call('edit_file', { Path: '/a' }, { status: 'pending', kind: 'edit' }));
        expect(mapped).toMatchObject({ type: 'tool_call', id: 'call_1', status: 'pending', title: 'some title', kind: 'edit' });
    });
});

describe('captured agy 1.5.28 ACP updates', () => {
    it.each([
        ['multiEdit', 'MultiEdit', {
            file_path: '/workspace/sample.txt',
            edits: [
                { old_string: 'alpha', new_string: 'ALPHA' },
                { old_string: 'gamma', new_string: 'GAMMA' }
            ]
        }, 'edit'],
        ['singleEdit', 'Edit', {
            file_path: '/workspace/sample.txt', old_string: 'GAMMA', new_string: 'GAMMA\ndelta'
        }, 'edit'],
        ['read', 'Read', { file_path: '/workspace/sample.txt' }, 'agy-numbered-read']
    ] as const)('converts %s to a canonical wire card', async (key, name, input, nativeKind) => {
        const frame = captured[key].params.update;
        expect(convertAgentMessage(mapAgyToolCall(await capturedCall(frame)))).toMatchObject({
            type: 'tool-call', callId: frame.toolCallId, name, input, nativeKind, status: 'completed'
        });
    });

    it.each([
        ['taskStatus', 'Check background task (task-10)'],
        ['taskKill', 'Stop background task (task-10)']
    ] as const)('converts %s to a Bash card titled by its action, without input', async (key, nativeTitle) => {
        const frame = captured[key].params.update;
        const converted = convertAgentMessage(mapAgyToolCall(await capturedCall(frame)));
        expect(converted).toMatchObject({ type: 'tool-call', callId: frame.toolCallId, name: 'Bash', nativeTitle });
        expect(JSON.parse(JSON.stringify(converted))).not.toHaveProperty('input');
    });

    async function capturedCall(frame: unknown): Promise<ToolCall> {
        const messages: AgentMessage[] = [];
        const handler = new AcpMessageHandler((message) => messages.push(message), { flavor: 'agy' });
        await handler.handleUpdate(frame as Parameters<AcpMessageHandler['handleUpdate']>[0]);
        const call = messages.find((message): message is ToolCall => message.type === 'tool_call');
        if (!call) throw new Error('Missing tool call');
        return call;
    }
});

describe('mapAgyToolResult', () => {
    it('strips run_command framing into stdout', () => {
        const result: Extract<AgentMessage, { type: 'tool_result' }> = {
            type: 'tool_result', id: 'c', status: 'completed',
            output: { output: 'Command exited with code 0.\n\nCommand output:\nhello\r\nworld\r\n', exit_code: 0 }
        };
        expect(mapAgyToolResult(result, 'run_command')).toMatchObject({
            output: { stdout: 'hello\nworld', exit_code: 0 }
        });
    });

    it('leaves other results alone', () => {
        const result: Extract<AgentMessage, { type: 'tool_result' }> = {
            type: 'tool_result', id: 'c', status: 'completed', output: { a: 1 }
        };
        expect(mapAgyToolResult(result, 'read_file')).toBe(result);
        expect(mapAgyToolResult(result, undefined)).toBe(result);
    });

    it('exposes the background placeholder as Bash stdout', () => {
        expect(AGY_BACKGROUND_COMMAND_RESULT).toMatchObject({ stdout: expect.stringContaining('background') });
    });
});
