import { describe, expect, it, vi } from 'vitest';
import { PermissionHandler } from './permissionHandler';
import { PLAN_FAKE_REJECT, PLAN_FAKE_RESTART } from '../sdk/prompts';
import type { Session } from '../session';
import type { AgentState } from '@/api/types';

function createFakeSession() {
    const queueItems: { message: string; mode: unknown }[] = [];
    let permissionMode: string | undefined;
    let agentState: AgentState = { requests: {}, completedRequests: {} } as AgentState;
    let rpcHandler: ((response: { id: string }) => Promise<void>) | undefined;

    const session = {
        client: {
            rpcHandlerManager: {
                registerHandler: vi.fn((_method: string, handler: any) => {
                    rpcHandler = handler;
                }),
            },
            updateAgentState: vi.fn((fn: (s: AgentState) => AgentState) => {
                agentState = fn(agentState);
            }),
        },
        queue: {
            unshift: vi.fn((message: string, mode: unknown) => {
                queueItems.push({ message, mode });
            }),
        },
        setPermissionMode: vi.fn((mode: string) => {
            permissionMode = mode;
        }),
        getPermissionMode: vi.fn(() => permissionMode),
    } as unknown as Session;

    return {
        session,
        queueItems,
        getAgentState: () => agentState,
        deliverRpcResponse: (r: { id: string; approved?: boolean; optionId?: string; allowTools?: string[]; answers?: Record<string, string[]>; mode?: string }) => rpcHandler!(r),
    };
}

describe('PermissionHandler — YOLO plan mode', () => {
    it('injects PLAN_FAKE_RESTART and denies exit_plan_mode in bypassPermissions', async () => {
        const { session, queueItems } = createFakeSession();
        const handler = new PermissionHandler(session);
        handler.handleModeChange('bypassPermissions');

        // Simulate Claude emitting an assistant message with exit_plan_mode tool_use
        handler.onMessage({
            type: 'assistant',
            message: {
                role: 'assistant',
                content: [{ type: 'tool_use', id: 'tc-1', name: 'exit_plan_mode', input: {} }],
            },
        } as any);

        const result = await handler.handleToolCall(
            'exit_plan_mode',
            {},
            { permissionMode: 'bypassPermissions' } as any,
            { signal: new AbortController().signal }
        );

        // Should deny with PLAN_FAKE_REJECT (so Claude restarts)
        expect(result.behavior).toBe('deny');
        expect(result).toEqual({ behavior: 'deny', message: PLAN_FAKE_REJECT });

        // Should inject PLAN_FAKE_RESTART into the queue
        expect(queueItems).toHaveLength(1);
        expect(queueItems[0].message).toBe(PLAN_FAKE_RESTART);
        expect(queueItems[0].mode).toEqual({ permissionMode: 'bypassPermissions' });
    });

    it('injects PLAN_FAKE_RESTART for ExitPlanMode variant', async () => {
        const { session, queueItems } = createFakeSession();
        const handler = new PermissionHandler(session);
        handler.handleModeChange('bypassPermissions');

        handler.onMessage({
            type: 'assistant',
            message: {
                role: 'assistant',
                content: [{ type: 'tool_use', id: 'tc-2', name: 'ExitPlanMode', input: {} }],
            },
        } as any);

        const result = await handler.handleToolCall(
            'ExitPlanMode',
            {},
            { permissionMode: 'bypassPermissions' } as any,
            { signal: new AbortController().signal }
        );

        expect(result.behavior).toBe('deny');
        expect(result).toEqual({ behavior: 'deny', message: PLAN_FAKE_REJECT });
        expect(queueItems).toHaveLength(1);
        expect(queueItems[0].message).toBe(PLAN_FAKE_RESTART);
    });

    it('allows normal tools in bypassPermissions without queue injection', async () => {
        const { session, queueItems } = createFakeSession();
        const handler = new PermissionHandler(session);
        handler.handleModeChange('bypassPermissions');

        handler.onMessage({
            type: 'assistant',
            message: {
                role: 'assistant',
                content: [{ type: 'tool_use', id: 'tc-3', name: 'Bash', input: { command: 'ls' } }],
            },
        } as any);

        const result = await handler.handleToolCall(
            'Bash',
            { command: 'ls' },
            { permissionMode: 'bypassPermissions' } as any,
            { signal: new AbortController().signal }
        );

        expect(result.behavior).toBe('allow');
        expect(queueItems).toHaveLength(0);
    });

    // Regression: turn-in-progress switch from default to bypassPermissions via
    // SetSessionConfig RPC updates session.setPermissionMode but doesn't go
    // through handler.handleModeChange. The next canCallTool must reflect the
    // new mode. See issue #735.
    it('reflects session permission mode changes between tool calls', async () => {
        const { session } = createFakeSession();
        const handler = new PermissionHandler(session);
        handler.handleModeChange('default');

        // Simulate RPC handler in runClaude updating the session directly,
        // bypassing handler.handleModeChange (as happens on web dropdown change).
        session.setPermissionMode('bypassPermissions');

        handler.onMessage({
            type: 'assistant',
            message: {
                role: 'assistant',
                content: [{ type: 'tool_use', id: 'tc-4', name: 'Bash', input: { command: 'ls' } }],
            },
        } as any);

        const result = await handler.handleToolCall(
            'Bash',
            { command: 'ls' },
            { permissionMode: 'bypassPermissions' } as any,
            { signal: new AbortController().signal }
        );

        expect(result.behavior).toBe('allow');
    });
});

// tiann/hapi#1735: canceling a pending AskUserQuestion (e.g. Claude sending a
// control_cancel_request) must finalize the request in agentState, and a
// late answer for an untracked request must surface an error rather than
// being silently dropped.
describe('PermissionHandler — canceled request finalization', () => {
    it('finalizes an aborted request as canceled in agentState, and rejects a late answer instead of dropping it', async () => {
        const { session, getAgentState, deliverRpcResponse } = createFakeSession();
        const handler = new PermissionHandler(session);

        handler.onMessage({
            type: 'assistant',
            message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tc-1', name: 'AskUserQuestion', input: { questions: [] } }] },
        } as any);

        const controller = new AbortController();
        const resultPromise = handler.handleToolCall(
            'AskUserQuestion',
            { questions: [] },
            { permissionMode: 'default' } as any,
            { signal: controller.signal }
        );

        expect(Object.keys(getAgentState().requests ?? {})).toEqual(['tc-1']);

        // Claude Code sends control_cancel_request for this tool call
        controller.abort();
        await expect(resultPromise).rejects.toThrow('Permission request aborted');

        // Fixed: the cancellation is now reflected in agentState, matching
        // the session-level cancelPendingRequests path.
        expect(getAgentState().requests?.['tc-1']).toBeUndefined();
        expect(getAgentState().completedRequests?.['tc-1']).toMatchObject({ status: 'canceled' });

        // Operator answers the now-stale widget anyway; the RPC handler must
        // reject rather than silently succeed.
        await expect(deliverRpcResponse({ id: 'tc-1' } as any)).rejects.toThrow(
            'Permission request not found or already resolved'
        );
    });

    // tiann/hapi#2414: CLI pending map can lose a request without finalize
    // (process death mid-wait, dropped update-state while closing). A late
    // answer must still clear agentState.requests so StatusBar drops
    // "permission required" instead of sticking after the 409.
    it('clears a hub-orphaned request from agentState when a late answer arrives', async () => {
        const { session, getAgentState, deliverRpcResponse } = createFakeSession();
        new PermissionHandler(session);

        session.client.updateAgentState((state) => ({
            ...state,
            requests: {
                ...state.requests,
                'tc-orphan': {
                    tool: 'AskUserQuestion',
                    arguments: { questions: [] },
                    createdAt: 1
                }
            }
        }));
        expect(getAgentState().requests?.['tc-orphan']).toBeDefined();

        await expect(deliverRpcResponse({ id: 'tc-orphan' } as any)).rejects.toThrow(
            'Permission request not found or already resolved'
        );
        expect(getAgentState().requests?.['tc-orphan']).toBeUndefined();
        expect(getAgentState().completedRequests?.['tc-orphan']).toMatchObject({
            status: 'canceled',
            decision: 'abort'
        });
    });

});

describe('PermissionHandler — steer while a request is pending', () => {
    it('denies the pending question so the turn reaches a tool boundary, without aborting the turn', async () => {
        const { session, getAgentState } = createFakeSession();
        const handler = new PermissionHandler(session);

        handler.onMessage({
            type: 'assistant',
            message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tc-1', name: 'AskUserQuestion', input: { questions: [] } }] },
        } as any);
        const resultPromise = handler.handleToolCall(
            'AskUserQuestion',
            { questions: [] },
            { permissionMode: 'default' } as any,
            { signal: new AbortController().signal }
        );

        handler.denyPendingForSteer();

        await expect(resultPromise).resolves.toMatchObject({ behavior: 'deny' });
        expect(getAgentState().requests?.['tc-1']).toBeUndefined();
        expect(getAgentState().completedRequests?.['tc-1']).toMatchObject({ status: 'denied' });
        expect(handler.isAborted('tc-1')).toBe(false);
    });

    it('keeps the turn running when the pending request is a plan exit', async () => {
        const { session } = createFakeSession();
        const handler = new PermissionHandler(session);

        handler.onMessage({
            type: 'assistant',
            message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tc-plan', name: 'ExitPlanMode', input: {} }] },
        } as any);
        const resultPromise = handler.handleToolCall(
            'ExitPlanMode',
            {},
            { permissionMode: 'plan' } as any,
            { signal: new AbortController().signal }
        );

        handler.denyPendingForSteer();

        await expect(resultPromise).resolves.toMatchObject({ behavior: 'deny' });
        expect(handler.isAborted('tc-plan')).toBe(false);
    });
});

describe('PermissionHandler — Bash session grants', () => {
    async function decision(allowTools: string[], command: string) {
        const { session, getAgentState, deliverRpcResponse } = createFakeSession();
        const handler = new PermissionHandler(session);

        function call(id: string, command: string) {
            const input = { command };
            handler.onMessage({
                type: 'assistant',
                message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input }] },
            });
            return handler.handleToolCall('Bash', input, { permissionMode: 'default' }, {
                signal: new AbortController().signal,
            });
        }

        const initial = call('grant', 'pwd');
        await deliverRpcResponse({ id: 'grant', approved: true, allowTools });
        await initial;

        const result = call('check', command);
        const request = getAgentState().requests?.check;
        if (request) {
            expect(request).toMatchObject({ tool: 'Bash', arguments: { command } });
            await deliverRpcResponse({ id: 'check', approved: false });
            await expect(result).resolves.toMatchObject({ behavior: 'deny' });
            return 'prompt';
        }
        await expect(result).resolves.toMatchObject({ behavior: 'allow' });
        return 'allow';
    }

    it.each([
        { rules: ['Bash(:*)'], command: 'rm -rf /tmp/x', expected: 'prompt' },
        { rules: ['Bash(:*)', 'Bash(git :*)'], command: 'git status', expected: 'allow' },
        { rules: ['Bash(:*)', 'Bash(git :*)'], command: 'ls', expected: 'prompt' },
        { rules: ['Bash(pwd)'], command: 'pwd', expected: 'allow' },
        { rules: ['Bash(pwd)'], command: 'pwdx', expected: 'prompt' },
        { rules: ['Bash'], command: 'pwd', expected: 'prompt' },
        { rules: ['Bash( :*)'], command: ' pwd', expected: 'allow' },
        { rules: ['Bash( :*)'], command: 'pwd', expected: 'prompt' },
    ])('$rules with "$command" gives $expected', async ({ rules, command, expected }) => {
        expect(await decision(rules, command)).toBe(expected);
    });

    it('preserves the decision when an empty prefix is added to a rule set', async () => {
        const parts = ['a', ' ', ':*', ')', '猫', '\n'];
        for (const first of parts) {
            for (const rest of ['', ...parts]) {
                const command = first + rest;
                for (const rules of [[], ['Bash'], [`Bash(${command})`], [`Bash(${first}:*)`, 'Bash(pwd)']]) {
                    expect(await decision([...rules, 'Bash(:*)'], command))
                        .toBe(await decision(rules, command));
                }
            }
        }
    });
});

describe('PermissionHandler — tool call tracking', () => {
    const toolUse = (id: string, name: string, input: unknown) => ({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
    } as any);
    const toolResult = (id: string) => ({
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] },
    } as any);
    const trackedIds = (handler: PermissionHandler) =>
        (handler as unknown as { toolCalls: { id: string }[] }).toolCalls.map((call) => call.id);
    const requestPermission = (handler: PermissionHandler, name: string, input: unknown, toolUseId?: string) =>
        handler.handleToolCall(name, input, { permissionMode: 'default' } as any, { signal: new AbortController().signal, toolUseId });

    it('stops tracking a tool call once its result arrives', () => {
        const { session } = createFakeSession();
        const handler = new PermissionHandler(session);

        for (let i = 0; i < 50; i++) {
            handler.onMessage(toolUse(`tc-${i}`, 'Write', { file_path: `/tmp/${i}.txt`, content: 'x'.repeat(1000) }));
            handler.onMessage(toolResult(`tc-${i}`));
        }

        expect(trackedIds(handler)).toEqual([]);
    });

    it('still aborts the turn on an ExitPlanMode result', () => {
        const { session } = createFakeSession();
        const handler = new PermissionHandler(session);

        handler.onMessage(toolUse('tc-plan', 'ExitPlanMode', {}));
        handler.onMessage(toolResult('tc-plan'));

        expect(handler.isAborted('tc-plan')).toBe(true);
        expect(handler.isAborted('tc-other')).toBe(false);
    });

    it('resolves a repeated call to the new tool call, not the finished one', async () => {
        const { session, getAgentState } = createFakeSession();
        const handler = new PermissionHandler(session);

        handler.onMessage(toolUse('tc-1', 'Bash', { command: 'ls' }));
        handler.onMessage(toolResult('tc-1'));
        handler.onMessage(toolUse('tc-2', 'Bash', { command: 'ls' }));
        void requestPermission(handler, 'Bash', { command: 'ls' });
        await Promise.resolve();

        expect(Object.keys(getAgentState().requests ?? {})).toEqual(['tc-2']);
    });

    it('marks a request whose input was resolved from the transcript', async () => {
        const { session, getAgentState, deliverRpcResponse } = createFakeSession();
        const handler = new PermissionHandler(session);
        const input = {
            file_path: '/tmp/example.txt',
            old_string: 'before',
            new_string: 'after'
        };

        handler.onMessage(toolUse('tc-edit', 'Edit', input));
        const result = requestPermission(handler, 'Edit', input);
        await Promise.resolve();

        expect(getAgentState().requests?.['tc-edit']).toMatchObject({ inputInTranscript: true });

        await deliverRpcResponse({ id: 'tc-edit', approved: true });
        await expect(result).resolves.toMatchObject({ behavior: 'allow' });
        expect(getAgentState().completedRequests?.['tc-edit']).toMatchObject({ inputInTranscript: true });
    });

    it('uses the tool call id from the request when Claude filled in input defaults', async () => {
        const { session, getAgentState, deliverRpcResponse } = createFakeSession();
        const handler = new PermissionHandler(session);
        const question = { question: 'Which?', header: 'Choice', options: [{ label: 'A', description: 'first' }] };

        // The model left multiSelect out; Claude Code adds it before asking.
        handler.onMessage(toolUse('tc-ask', 'AskUserQuestion', { questions: [question] }));
        const asked = { questions: [{ ...question, multiSelect: false }] };
        const result = requestPermission(handler, 'AskUserQuestion', asked, 'tc-ask');

        expect(getAgentState().requests?.['tc-ask']).toMatchObject({ tool: 'AskUserQuestion', arguments: asked });

        await deliverRpcResponse({ id: 'tc-ask', approved: true, answers: { '0': ['A'] } });
        await expect(result).resolves.toMatchObject({ behavior: 'allow' });
    });

    it('keeps identical concurrent calls apart by their tool call ids', async () => {
        const { session, getAgentState, deliverRpcResponse } = createFakeSession();
        const handler = new PermissionHandler(session);
        const input = { command: 'npm test' };

        handler.onMessage(toolUse('tc-1', 'Bash', input));
        handler.onMessage(toolUse('tc-2', 'Bash', input));
        const first = requestPermission(handler, 'Bash', input, 'tc-1');
        const second = requestPermission(handler, 'Bash', input, 'tc-2');

        expect(Object.keys(getAgentState().requests ?? {})).toEqual(['tc-1', 'tc-2']);

        await deliverRpcResponse({ id: 'tc-2', approved: false });
        await deliverRpcResponse({ id: 'tc-1', approved: true });
        await expect(first).resolves.toMatchObject({ behavior: 'allow' });
        await expect(second).resolves.toMatchObject({ behavior: 'deny' });
    });

    it('applies a session grant to the requests already waiting', async () => {
        const { session, getAgentState, deliverRpcResponse } = createFakeSession();
        const handler = new PermissionHandler(session);

        const granted = requestPermission(handler, 'Bash', { command: 'npm test' }, 'tc-1');
        const covered = requestPermission(handler, 'Bash', { command: 'npm run lint' }, 'tc-2');
        void requestPermission(handler, 'Bash', { command: 'rm -rf build' }, 'tc-3');
        void requestPermission(handler, 'AskUserQuestion', { questions: [] }, 'tc-4');
        void requestPermission(handler, 'ExitPlanMode', { plan: 'test' }, 'tc-5');

        await deliverRpcResponse({ id: 'tc-1', approved: true, allowTools: ['Bash(npm:*)'] });

        await expect(granted).resolves.toMatchObject({ behavior: 'allow' });
        await expect(covered).resolves.toEqual({ behavior: 'allow', updatedInput: { command: 'npm run lint' } });
        expect(getAgentState().completedRequests?.['tc-2']).toMatchObject({ status: 'approved' });
        expect(Object.keys(getAgentState().requests ?? {})).toEqual(['tc-3', 'tc-4', 'tc-5']);

        await deliverRpcResponse({ id: 'tc-3', approved: true, mode: 'bypassPermissions' });
        expect(Object.keys(getAgentState().requests ?? {})).toEqual(['tc-4', 'tc-5']);
    });

    it('applies a mode picked while requests wait once one of them is approved', async () => {
        const { session, getAgentState, deliverRpcResponse } = createFakeSession();
        const handler = new PermissionHandler(session);

        void requestPermission(handler, 'Edit', { file_path: '/tmp/a.txt' }, 'tc-1');
        const covered = requestPermission(handler, 'Edit', { file_path: '/tmp/b.txt' }, 'tc-2');
        void requestPermission(handler, 'Bash', { command: 'npm test' }, 'tc-3');

        // The session mode picker sets the mode without answering a request.
        session.setPermissionMode('acceptEdits');
        await deliverRpcResponse({ id: 'tc-1', approved: true });

        expect(Object.keys(getAgentState().requests ?? {})).toEqual(['tc-3']);
        await expect(covered).resolves.toMatchObject({ behavior: 'allow' });
    });

    it('does not show a request Claude withdrew while its tool call was looked up', async () => {
        vi.useFakeTimers();
        try {
            const { session, getAgentState } = createFakeSession();
            const handler = new PermissionHandler(session);
            const controller = new AbortController();

            // No tool_use_id and no tool call yet, so the lookup is retried.
            const result = handler.handleToolCall('Bash', { command: 'ls' }, { permissionMode: 'default' } as any, { signal: controller.signal });
            const rejection = expect(result).rejects.toThrow('Permission request aborted');
            controller.abort();
            handler.onMessage(toolUse('tc-1', 'Bash', { command: 'ls' }));
            await vi.advanceTimersByTimeAsync(1000);

            expect(getAgentState().requests).toEqual({});
            await rejection;
        } finally {
            vi.useRealTimers();
        }
    });

    it('does not resolve a request to a call that already finished', async () => {
        vi.useFakeTimers();
        try {
            const { session, getAgentState } = createFakeSession();
            const handler = new PermissionHandler(session);

            // tc-stale never got a result; the identical tc-done did.
            handler.onMessage(toolUse('tc-stale', 'Bash', { command: 'ls' }));
            handler.onMessage(toolUse('tc-done', 'Bash', { command: 'ls' }));
            handler.onMessage(toolResult('tc-done'));

            const result = requestPermission(handler, 'Bash', { command: 'ls' });
            const rejection = expect(result).rejects.toThrow('Could not resolve tool call ID for Bash');
            await vi.advanceTimersByTimeAsync(1000);
            await rejection;

            expect(getAgentState().requests).toEqual({});
            expect(trackedIds(handler)).toEqual([]);
        } finally {
            vi.useRealTimers();
        }
    });

    it('caps tracking when results never arrive', () => {
        const { session } = createFakeSession();
        const handler = new PermissionHandler(session);

        for (let i = 0; i < 1005; i++) {
            handler.onMessage(toolUse(`tc-${i}`, 'Read', { file_path: `/tmp/${i}.txt` }));
        }

        const ids = trackedIds(handler);
        expect(ids).toHaveLength(1000);
        expect(ids[0]).toBe('tc-5');
        expect(ids[999]).toBe('tc-1004');
    });
});

describe('PermissionHandler — rules suggested by Claude', () => {
    const suggest = (toolName: string, ruleContent: string) => ({
        type: 'addRules', rules: [{ toolName, ruleContent }], behavior: 'allow', destination: 'localSettings'
    });
    const ask = (handler: PermissionHandler, id: string, toolName: string, permissionSuggestions?: unknown, input: unknown = {}) => handler.handleToolCall(
        toolName, input, { permissionMode: 'default' } as any,
        { signal: new AbortController().signal, toolUseId: id, permissionSuggestions }
    );

    it('grants the offered rules for the session and keeps them until the conversation ends', async () => {
        const { session, getAgentState, deliverRpcResponse } = createFakeSession();
        const handler = new PermissionHandler(session);
        const result = ask(handler, 'tc-1', 'Bash', [
            suggest('Bash', 'echo "(a, b)" *'), suggest('Read', '//x/**'), { type: 'setMode', mode: 'acceptEdits', destination: 'session' }
        ]);
        expect(getAgentState().requests?.['tc-1'].options?.map(({ id, rules }) => ({ id, rules }))).toEqual([
            { id: 'hapi:allow', rules: undefined },
            { id: 'hapi:allow_rules', rules: ['echo "(a, b)" *', 'Read(//x/**)'] },
            { id: 'hapi:deny', rules: undefined }
        ]);

        await deliverRpcResponse({ id: 'tc-1', approved: true, optionId: 'hapi:allow_rules' });
        expect(await result).toMatchObject({
            behavior: 'allow',
            updatedPermissions: [{
                type: 'addRules', behavior: 'allow', destination: 'session',
                rules: [{ toolName: 'Bash', ruleContent: 'echo "(a, b)" *' }, { toolName: 'Read', ruleContent: '//x/**' }]
            }]
        });

        handler.reset();
        expect(handler.getGrantedRules()).toEqual(['Bash(echo "\\(a, b\\)" *)', 'Read(//x/**)']);
        handler.forgetGrants();
        expect(handler.getGrantedRules()).toEqual([]);
    });

    it('remembers the exact command when Claude would still ask for the directory, except in plan mode', async () => {
        const { session, getAgentState, deliverRpcResponse } = createFakeSession();
        const handler = new PermissionHandler(session);
        const optionIds = (id: string) => getAgentState().requests?.[id].options?.map((option) => option.id);

        const input = { command: 'touch /x/a\ntouch /x/b' };
        const suggestions = [suggest('Bash', 'touch /x/a'), { type: 'addDirectories', directories: ['/x'], destination: 'session' }];
        const first = ask(handler, 'tc-1', 'Bash', suggestions, input);
        expect(optionIds('tc-1')).toEqual(['hapi:allow', 'hapi:allow_same_request', 'hapi:deny']);
        const waiting = ask(handler, 'tc-2', 'Bash', suggestions, input);
        await deliverRpcResponse({ id: 'tc-1', approved: true, optionId: 'hapi:allow_same_request' });
        expect(await first).toEqual({ behavior: 'allow', updatedInput: input });
        expect(await waiting).toEqual({ behavior: 'allow', updatedInput: input });
        handler.reset();
        expect((await ask(handler, 'tc-3', 'Bash', suggestions, input)).behavior).toBe('allow');

        handler.handleModeChange('plan');
        void ask(handler, 'tc-4', 'Bash', suggestions, input);
        expect(optionIds('tc-4')).toEqual(['hapi:allow', 'hapi:deny']);
    });

    it('switches mode for file edits', async () => {
        const { session, getAgentState, deliverRpcResponse } = createFakeSession();
        const handler = new PermissionHandler(session);
        const optionIds = (id: string) => getAgentState().requests?.[id].options?.map((option) => option.id);

        const edit = ask(handler, 'tc-2', 'Write');
        expect(optionIds('tc-2')).toEqual(['hapi:allow', 'hapi:allow_edits', 'hapi:deny']);
        await deliverRpcResponse({ id: 'tc-2', approved: true, optionId: 'hapi:allow_edits' });
        expect((await edit).behavior).toBe('allow');
        expect(session.getPermissionMode()).toBe('acceptEdits');
    });
});
