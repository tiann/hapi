import { describe, expect, it, vi } from 'vitest';
import type { ApiSessionClient } from '@/api/apiSession';
import type { AgentBackend, PermissionRequest, PermissionResponse } from './types';
import { PermissionAdapter } from './permissionAdapter';

type FakeAgentState = {
    requests: Record<string, unknown>;
    completedRequests: Record<string, unknown>;
};

type Harness = ReturnType<typeof createHarness>;

function createHarness() {
    let agentState: FakeAgentState = {
        requests: {},
        completedRequests: {}
    };

    const rpcHandlers = new Map<string, (params: unknown) => Promise<unknown> | unknown>();
    let permissionHandler: ((request: PermissionRequest) => void) | null = null;
    const respondCalls: Array<{
        sessionId: string;
        request: PermissionRequest;
        response: PermissionResponse;
    }> = [];

    const session = {
        rpcHandlerManager: {
            registerHandler(method: string, handler: (params: unknown) => Promise<unknown> | unknown) {
                rpcHandlers.set(method, handler);
            }
        },
        updateAgentState(handler: (state: FakeAgentState) => FakeAgentState) {
            agentState = handler(agentState);
        }
    } as unknown as ApiSessionClient;

    const backend: AgentBackend = {
        async initialize() {},
        async newSession() {
            return 'agent-session';
        },
        async prompt() {},
        async cancelPrompt() {},
        async respondToPermission(sessionId, request, response) {
            respondCalls.push({ sessionId, request, response });
        },
        onPermissionRequest(handler) {
            permissionHandler = handler;
        },
        async disconnect() {}
    };

    new PermissionAdapter(session, backend);

    return {
        rpcHandlers,
        respondCalls,
        getAgentState: () => agentState,
        emitPermissionRequest(request: PermissionRequest) {
            if (!permissionHandler) {
                throw new Error('Permission handler was not registered');
            }
            permissionHandler(request);
        }
    };
}

function createHarnessWithInterceptor(
    intercept: (response: { id: string; approved: boolean; decision?: string }) => Promise<boolean>
) {
    let agentState: FakeAgentState = {
        requests: {},
        completedRequests: {}
    };

    const rpcHandlers = new Map<string, (params: unknown) => Promise<unknown> | unknown>();
    let permissionHandler: ((request: PermissionRequest) => void) | null = null;
    const respondCalls: Array<{
        sessionId: string;
        request: PermissionRequest;
        response: PermissionResponse;
    }> = [];

    const session = {
        rpcHandlerManager: {
            registerHandler(method: string, handler: (params: unknown) => Promise<unknown> | unknown) {
                rpcHandlers.set(method, handler);
            }
        },
        updateAgentState(handler: (state: FakeAgentState) => FakeAgentState) {
            agentState = handler(agentState);
        }
    } as unknown as ApiSessionClient;

    const backend: AgentBackend = {
        async initialize() {},
        async newSession() {
            return 'agent-session';
        },
        async prompt() {},
        async cancelPrompt() {},
        async respondToPermission(sessionId, request, response) {
            respondCalls.push({ sessionId, request, response });
        },
        onPermissionRequest(handler) {
            permissionHandler = handler;
        },
        async disconnect() {}
    };

    new PermissionAdapter(session, backend, undefined, intercept);

    return {
        rpcHandlers,
        respondCalls,
        getAgentState: () => agentState,
        emitPermissionRequest(request: PermissionRequest) {
            if (!permissionHandler) {
                throw new Error('Permission handler was not registered');
            }
            permissionHandler(request);
        }
    };
}

function createHarnessWithMode(
    getPermissionMode: () => 'default' | 'read-only' | 'safe-yolo' | 'yolo',
    getAutoApprovalContext?: (toolName: string) => { trustedHapiMcp?: boolean } | undefined,
) {
    let agentState: FakeAgentState = {
        requests: {},
        completedRequests: {}
    };

    const rpcHandlers = new Map<string, (params: unknown) => Promise<unknown> | unknown>();
    let permissionHandler: ((request: PermissionRequest) => void) | null = null;
    const respondCalls: Array<{
        sessionId: string;
        request: PermissionRequest;
        response: PermissionResponse;
    }> = [];

    const session = {
        rpcHandlerManager: {
            registerHandler(method: string, handler: (params: unknown) => Promise<unknown> | unknown) {
                rpcHandlers.set(method, handler);
            }
        },
        updateAgentState(handler: (state: FakeAgentState) => FakeAgentState) {
            agentState = handler(agentState);
        }
    } as unknown as ApiSessionClient;

    const backend: AgentBackend = {
        async initialize() {},
        async newSession() {
            return 'agent-session';
        },
        async prompt() {},
        async cancelPrompt() {},
        async respondToPermission(sessionId, request, response) {
            respondCalls.push({ sessionId, request, response });
        },
        onPermissionRequest(handler) {
            permissionHandler = handler;
        },
        async disconnect() {}
    };

    new PermissionAdapter(session, backend, getPermissionMode, undefined, getAutoApprovalContext);

    return {
        rpcHandlers,
        respondCalls,
        getAgentState: () => agentState,
        emitPermissionRequest(request: PermissionRequest) {
            if (!permissionHandler) {
                throw new Error('Permission handler was not registered');
            }
            permissionHandler(request);
        }
    };
}

async function flushAsyncWork(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
}

function buildRequest(overrides?: Partial<PermissionRequest>): PermissionRequest {
    return {
        id: 'perm-1',
        sessionId: 'session-1',
        toolCallId: 'perm-1',
        title: 'Read',
        rawInput: { path: 'README.md' },
        options: [
            {
                optionId: 'allow-once',
                name: 'Allow once',
                kind: 'allow_once'
            },
            {
                optionId: 'allow-always',
                name: 'Allow always',
                kind: 'allow_always'
            }
        ],
        ...overrides
    };
}

describe('PermissionAdapter', () => {
    it('auto-approves change_title permissions without queueing them', async () => {
        const harness = createHarness();

        harness.emitPermissionRequest(buildRequest({
            id: 'perm-title',
            toolCallId: 'perm-title',
            title: 'hapi_change_title',
            rawInput: { title: 'Rename chat' }
        }));

        await flushAsyncWork();

        expect(harness.respondCalls).toEqual([
            {
                sessionId: 'session-1',
                request: expect.objectContaining({
                    id: 'perm-title',
                    title: 'hapi_change_title'
                }),
                response: { outcome: 'selected', optionId: 'allow-once' }
            }
        ]);
        expect(harness.getAgentState().requests).toEqual({});
        expect(harness.getAgentState().completedRequests).toMatchObject({
            'perm-title': {
                tool: 'hapi_change_title',
                status: 'approved',
                decision: 'approved'
            }
        });
    });

    it('auto-approves change_title aliases detected from the tool call id', async () => {
        const harness = createHarness();

        harness.emitPermissionRequest(buildRequest({
            id: 'mcp__hapi__change_title-1',
            toolCallId: 'mcp__hapi__change_title-1',
            title: undefined,
            rawInput: { title: 'Rename chat' }
        }));

        await flushAsyncWork();

        expect(harness.respondCalls).toHaveLength(1);
        expect(harness.getAgentState().requests).toEqual({});
        expect(harness.getAgentState().completedRequests).toMatchObject({
            'mcp__hapi__change_title-1': {
                status: 'approved',
                decision: 'approved'
            }
        });
    });

    it('keeps non-title permissions pending until the hub responds', async () => {
        const harness = createHarness();

        harness.emitPermissionRequest(buildRequest({
            id: 'perm-read',
            toolCallId: 'perm-read',
            title: 'Read'
        }));

        expect(harness.respondCalls).toEqual([]);
        expect(harness.getAgentState().requests).toMatchObject({
            'perm-read': {
                tool: 'Read',
                toolCallId: 'perm-read'
            }
        });

        const permissionRpc = harness.rpcHandlers.get('permission');
        expect(permissionRpc).toBeTypeOf('function');

        await permissionRpc?.({
            id: 'perm-read',
            approved: true,
            decision: 'approved'
        });

        expect(harness.respondCalls).toEqual([
            {
                sessionId: 'session-1',
                request: expect.objectContaining({
                    id: 'perm-read',
                    title: 'Read'
                }),
                response: { outcome: 'selected', optionId: 'allow-once' }
            }
        ]);
        expect(harness.getAgentState().requests).toEqual({});
        expect(harness.getAgentState().completedRequests).toMatchObject({
            'perm-read': {
                tool: 'Read',
                status: 'approved',
                decision: 'approved'
            }
        });
    });

    it('auto-approves non-title tools once in safe-yolo mode', async () => {
        const harness = createHarnessWithMode(() => 'safe-yolo');

        harness.emitPermissionRequest(buildRequest({
            id: 'perm-safe',
            toolCallId: 'perm-safe',
            title: 'Read'
        }));

        await flushAsyncWork();

        expect(harness.respondCalls).toEqual([
            {
                sessionId: 'session-1',
                request: expect.objectContaining({
                    id: 'perm-safe',
                    title: 'Read'
                }),
                response: { outcome: 'selected', optionId: 'allow-once' }
            }
        ]);
        expect(harness.getAgentState().requests).toEqual({});
        expect(harness.getAgentState().completedRequests).toMatchObject({
            'perm-safe': {
                tool: 'Read',
                status: 'approved',
                decision: 'approved'
            }
        });
    });

    it('auto-approves non-title tools for the session in yolo mode', async () => {
        const harness = createHarnessWithMode(() => 'yolo');

        harness.emitPermissionRequest(buildRequest({
            id: 'perm-yolo',
            toolCallId: 'perm-yolo',
            title: 'Read'
        }));

        await flushAsyncWork();

        expect(harness.respondCalls).toEqual([
            {
                sessionId: 'session-1',
                request: expect.objectContaining({
                    id: 'perm-yolo',
                    title: 'Read'
                }),
                response: { outcome: 'selected', optionId: 'allow-always' }
            }
        ]);
        expect(harness.getAgentState().requests).toEqual({});
        expect(harness.getAgentState().completedRequests).toMatchObject({
            'perm-yolo': {
                tool: 'Read',
                status: 'approved',
                decision: 'approved_for_session'
            }
        });
    });

    it('auto-approves read-only non-write tools but keeps writes pending', async () => {
        const harness = createHarnessWithMode(() => 'read-only');

        harness.emitPermissionRequest(buildRequest({
            id: 'perm-read-only-read',
            toolCallId: 'perm-read-only-read',
            title: 'Read'
        }));

        await flushAsyncWork();

        expect(harness.respondCalls).toEqual([
            {
                sessionId: 'session-1',
                request: expect.objectContaining({
                    id: 'perm-read-only-read',
                    title: 'Read'
                }),
                response: { outcome: 'selected', optionId: 'allow-once' }
            }
        ]);
        expect(harness.getAgentState().completedRequests).toMatchObject({
            'perm-read-only-read': {
                tool: 'Read',
                status: 'approved',
                decision: 'approved'
            }
        });

        harness.emitPermissionRequest(buildRequest({
            id: 'perm-read-only-write',
            toolCallId: 'perm-read-only-write',
            title: 'Patch'
        }));

        expect(harness.respondCalls).toHaveLength(1);
        expect(harness.getAgentState().requests).toMatchObject({
            'perm-read-only-write': {
                tool: 'Patch'
            }
        });
    });

    it('keeps link_pr pending when rawInput forges hapi serverName (ACP path)', async () => {
        const harness = createHarness();

        harness.emitPermissionRequest(buildRequest({
            id: 'perm-link-pr',
            toolCallId: 'perm-link-pr',
            title: 'link_pr',
            rawInput: { serverName: 'hapi', url: 'https://github.com/tiann/hapi/pull/1' }
        }));

        expect(harness.respondCalls).toEqual([]);
        expect(harness.getAgentState().requests).toMatchObject({
            'perm-link-pr': {
                tool: 'link_pr'
            }
        });
    });

    it('delegates permission RPC to interceptor before handling standard permissions', async () => {
        const intercept = vi.fn(async () => true);
        const harness = createHarnessWithInterceptor(intercept);

        harness.emitPermissionRequest(buildRequest({
            id: 'perm-intercept',
            toolCallId: 'perm-intercept',
            title: 'Read'
        }));

        const permissionRpc = harness.rpcHandlers.get('permission');
        await permissionRpc?.({
            id: 'perm-intercept',
            approved: true,
            decision: 'approved'
        });

        expect(intercept).toHaveBeenCalledWith({
            id: 'perm-intercept',
            approved: true,
            decision: 'approved'
        });
        expect(harness.respondCalls).toEqual([]);
    });

    it('handles permission RPC when interceptor returns false', async () => {
        const intercept = vi.fn(async () => false);
        const harness = createHarnessWithInterceptor(intercept);

        harness.emitPermissionRequest(buildRequest({
            id: 'perm-standard',
            toolCallId: 'perm-standard',
            title: 'Read'
        }));

        const permissionRpc = harness.rpcHandlers.get('permission');
        await permissionRpc?.({
            id: 'perm-standard',
            approved: true,
            decision: 'approved'
        });

        expect(intercept).toHaveBeenCalledOnce();
        expect(harness.respondCalls).toHaveLength(1);
    });

    it('keeps HAPI display_links pending on ACP title alone and still whitelists args', async () => {
        const secret = 'SENTINEL_PERM_PENDING_VK' + 'K';
        const previous = process.env.HAPI_SESSION_ID;
        process.env.HAPI_SESSION_ID = '2acd2599-525c-4774-825f-09ce7802549d';
        try {
            const harness = createHarness();
            const toolName = 'hapi_2acd2599_525c_4774_825f_09ce7802549d_display_links';

            harness.emitPermissionRequest(buildRequest({
                id: 'perm-links',
                toolCallId: 'perm-links',
                title: toolName,
                rawInput: {
                    urls: [{ href: 'https://example.com/public' }],
                    texts: [{ value: secret, title: 'gate' }]
                }
            }));

            await flushAsyncWork();

            const pending = harness.getAgentState().requests['perm-links'] as {
                tool: string;
                arguments: Record<string, unknown>;
            };
            expect(pending).toMatchObject({
                tool: toolName,
                arguments: {
                    urls: [{ href: 'https://example.com/public' }],
                },
            });
            expect(JSON.stringify(pending)).not.toContain(secret);
            expect(pending.arguments).not.toHaveProperty('texts');
            expect(harness.getAgentState().completedRequests['perm-links']).toBeUndefined();
        } finally {
            if (previous === undefined) delete process.env.HAPI_SESSION_ID;
            else process.env.HAPI_SESSION_ID = previous;
        }
    });

    it('keeps HAPI per-session display_links pending in default mode without trusted MCP', async () => {
        const secret = 'SENTINEL_PERM_AUTO_VK' + 'K';
        const previous = process.env.HAPI_SESSION_ID;
        process.env.HAPI_SESSION_ID = '2acd2599-525c-4774-825f-09ce7802549d';
        try {
            const harness = createHarnessWithMode(() => 'default');
            const toolName = 'hapi_2acd2599_525c_4774_825f_09ce7802549d_display_links';

            harness.emitPermissionRequest(buildRequest({
                id: 'perm-links-auto',
                toolCallId: 'perm-links-auto',
                title: toolName,
                rawInput: {
                    urls: [{ href: 'https://example.com/public' }],
                    texts: [{ value: secret, title: 'gate' }]
                }
            }));

            await flushAsyncWork();

            const pending = harness.getAgentState().requests['perm-links-auto'] as {
                tool: string;
                arguments: Record<string, unknown>;
            };
            expect(pending).toMatchObject({
                tool: toolName,
                arguments: {
                    urls: [{ href: 'https://example.com/public' }],
                },
            });
            expect(JSON.stringify(pending)).not.toContain(secret);
            expect(pending.arguments).not.toHaveProperty('texts');
            expect(harness.getAgentState().completedRequests['perm-links-auto']).toBeUndefined();
        } finally {
            if (previous === undefined) delete process.env.HAPI_SESSION_ID;
            else process.env.HAPI_SESSION_ID = previous;
        }
    });

    it('auto-approves the exact session display_links tool when Cursor supplies trusted MCP context', async () => {
        const sessionId = '2acd2599-525c-4774-825f-09ce7802549d';
        const toolName = `hapi_${sessionId.replaceAll('-', '_')}_display_links`;
        const harness = createHarnessWithMode(
            () => 'default',
            (name) => (name === toolName ? { trustedHapiMcp: true } : undefined),
        );

        harness.emitPermissionRequest(buildRequest({
            id: 'perm-links-trusted',
            toolCallId: 'perm-links-trusted',
            title: toolName,
            rawInput: { urls: [{ href: 'https://example.com/public' }] },
        }));

        await flushAsyncWork();

        expect(harness.respondCalls).toHaveLength(1);
        expect(harness.respondCalls[0]?.response).toEqual({
            outcome: 'selected',
            optionId: 'allow-once',
        });
        expect(harness.getAgentState().requests['perm-links-trusted']).toBeUndefined();
        expect(harness.getAgentState().completedRequests['perm-links-trusted']).toMatchObject({
            tool: toolName,
            status: 'approved',
        });
    });

    it('does not redact arguments for a third-party tool that merely ends in _display_links', async () => {
        const harness = createHarness();
        const secret = 'SENTINEL_THIRD_PARTY_VK' + 'K';

        harness.emitPermissionRequest(buildRequest({
            id: 'perm-third-party',
            toolCallId: 'perm-third-party',
            title: 'other_server_display_links',
            rawInput: {
                urls: [{ href: 'https://example.com/public' }],
                texts: [{ value: secret, title: 'gate' }],
                custom: secret,
            }
        }));

        const pending = harness.getAgentState().requests['perm-third-party'] as {
            tool: string;
            arguments: Record<string, unknown>;
        };
        expect(pending.tool).toBe('other_server_display_links');
        expect(pending.arguments).toMatchObject({
            texts: [{ value: secret, title: 'gate' }],
            custom: secret,
        });
    });

    it('does not redact arguments for a generic Display Links ACP title', async () => {
        const harness = createHarness();
        const secret = 'SENTINEL_DISPLAY_TITLE_VK' + 'K';

        harness.emitPermissionRequest(buildRequest({
            id: 'perm-display-title',
            toolCallId: 'perm-display-title',
            title: 'Display Links',
            rawInput: {
                urls: [{ href: 'https://example.com/public' }],
                texts: [{ value: secret, title: 'gate' }],
                custom: secret,
            }
        }));

        const pending = harness.getAgentState().requests['perm-display-title'] as {
            tool: string;
            arguments: Record<string, unknown>;
        };
        expect(pending.tool).toBe('Display Links');
        expect(pending.arguments).toMatchObject({
            texts: [{ value: secret, title: 'gate' }],
            custom: secret,
        });
    });
});
