import { describe, expect, it, vi } from 'vitest';
import { registerAppServerPermissionHandlers } from './appServerPermissionAdapter';
import type { CodexToolCallOptions } from './permissionHandler';

type UserInputHandler = NonNullable<Parameters<typeof registerAppServerPermissionHandlers>[0]['onUserInputRequest']>;

function createClient() {
    const handlers = new Map<string, (params: unknown) => Promise<unknown> | unknown>();
    return {
        client: {
            registerRequestHandler(method: string, handler: (params: unknown) => Promise<unknown> | unknown) {
                handlers.set(method, handler);
            }
        },
        handlers
    };
}

describe('registerAppServerPermissionHandlers', () => {
    it('forwards request_user_input answers through the callback', async () => {
        const { client, handlers } = createClient();
        const permissionHandler = {
            handleToolCall: vi.fn()
        };
        const onUserInputRequest: UserInputHandler = async ({ id, input }) => {
            expect(id).toBe('tool-123');
            expect(input).toEqual({
                itemId: 'tool-123',
                isBlocking: true,
                questions: [{ id: 'approve_nav', question: 'Approve app tool call?', isOther: true }]
            });
            return {
                decision: 'accept',
                answers: {
                    approve_nav: {
                        answers: ['None of the above', 'user_note: custom answer']
                    }
                }
            };
        };

        registerAppServerPermissionHandlers({
            client: client as never,
            permissionHandler: permissionHandler as never,
            onUserInputRequest: vi.fn(onUserInputRequest)
        });

        const handler = handlers.get('item/tool/requestUserInput');
        expect(handler).toBeTypeOf('function');

        await expect(handler?.({
            itemId: 'tool-123',
            isBlocking: true,
            questions: [{ id: 'approve_nav', question: 'Approve app tool call?', isOther: true }]
        })).resolves.toEqual({
            decision: 'accept',
            answers: {
                approve_nav: {
                    answers: ['None of the above', 'user_note: custom answer']
                }
            }
        });
    });

    it('cancels request_user_input when no callback is registered', async () => {
        const { client, handlers } = createClient();
        const permissionHandler = {
            handleToolCall: vi.fn()
        };

        registerAppServerPermissionHandlers({
            client: client as never,
            permissionHandler: permissionHandler as never
        });

        const handler = handlers.get('item/tool/requestUserInput');
        expect(handler).toBeTypeOf('function');

        await expect(handler?.({ itemId: 'tool-123' })).resolves.toEqual({
            decision: 'cancel'
        });
    });

    it('forwards generic tool approval requests with the app-server tool name', async () => {
        const { client, handlers } = createClient();
        const permissionHandler = {
            handleToolCall: vi.fn(async () => ({ decision: 'approved' }))
        };

        registerAppServerPermissionHandlers({
            client: client as never,
            permissionHandler: permissionHandler as never
        });

        const handler = handlers.get('item/tool/requestApproval');
        expect(handler).toBeTypeOf('function');

        await expect(handler?.({
            itemId: 'tool-123',
            toolName: 'exit_plan_mode',
            input: { plan: '1. Edit files' }
        })).resolves.toEqual({ decision: 'accept' });

        expect(permissionHandler.handleToolCall).toHaveBeenCalledWith(
            'tool-123',
            'exit_plan_mode',
            { plan: '1. Edit files' }
        );
    });

    it('maps latest permissions approval requests to granted permission profiles', async () => {
        const { client, handlers } = createClient();
        const permissions = {
            network: { enabled: true },
            fileSystem: null
        };
        const permissionHandler = {
            handleToolCall: vi.fn(async () => ({ decision: 'approved_for_session' }))
        };

        registerAppServerPermissionHandlers({
            client: client as never,
            permissionHandler: permissionHandler as never
        });

        const handler = handlers.get('item/permissions/requestApproval');
        expect(handler).toBeTypeOf('function');

        await expect(handler?.({
            itemId: 'perm-123',
            reason: 'Need network',
            cwd: '/workspace/project',
            permissions
        })).resolves.toEqual({
            permissions,
            scope: 'session'
        });

        expect(permissionHandler.handleToolCall).toHaveBeenCalledWith(
            'perm-123',
            'CodexPermission',
            {
                message: 'Need network',
                cwd: '/workspace/project',
                permissions
            },
            { choices: [
                expect.objectContaining({ id: 'hapi:allow' }),
                expect.objectContaining({ id: 'hapi:allow_rules', scope: 'session', rules: ['network access'] }),
                expect.objectContaining({ id: 'hapi:deny' })
            ] }
        );
    });

    it('accepts MCP elicitation requests with schema defaults', async () => {
        const { client, handlers } = createClient();
        const permissionHandler = {
            handleToolCall: vi.fn()
        };

        registerAppServerPermissionHandlers({
            client: client as never,
            permissionHandler: permissionHandler as never
        });

        const handler = handlers.get('mcpServer/elicitation/request');
        expect(handler).toBeTypeOf('function');

        await expect(handler?.({
            threadId: 'thread-1',
            turnId: 'turn-1',
            serverName: 'hapi',
            mode: 'form',
            message: 'Approve MCP tool call?',
            _meta: null,
            requestedSchema: {
                type: 'object',
                properties: {
                    approval: {
                        type: 'string',
                        enum: ['allow', 'deny']
                    },
                    remember: {
                        type: 'boolean',
                        default: false
                    }
                },
                required: ['approval', 'remember']
            }
        })).resolves.toEqual({
            action: 'accept',
            content: {
                approval: 'allow',
                remember: false
            },
            _meta: null
        });
    });

    it('keeps structured MCP tool approval forms interactive even in yolo mode', async () => {
        const { client, handlers } = createClient();
        const permissionHandler = {
            handleToolCall: vi.fn()
        };
        const onUserInputRequest = vi.fn(async () => ({
            decision: 'accept' as const,
            answers: { approval: { answers: ['allow'] } }
        }));

        registerAppServerPermissionHandlers({
            client: client as never,
            permissionHandler: permissionHandler as never,
            getPermissionMode: () => 'yolo',
            onUserInputRequest
        });

        const handler = handlers.get('mcpServer/elicitation/request');
        expect(handler).toBeTypeOf('function');

        const request = {
            threadId: 'thread-1',
            turnId: 'turn-1',
            serverName: 'qmd',
            mode: 'form',
            message: 'Allow the qmd MCP server to run tool "status"?',
            _meta: {
                codex_approval_kind: 'mcp_tool_call',
                tool_name: 'status'
            },
            requestedSchema: {
                type: 'object',
                properties: {
                    approval: {
                        type: 'string',
                        enum: ['allow', 'deny']
                    },
                    comment: {
                        type: 'string',
                        title: 'Optional comment'
                    }
                },
                required: ['approval']
            }
        };

        await expect(handler?.(request)).resolves.toEqual({
            action: 'accept',
            content: {
                approval: 'allow'
            },
            _meta: null
        });

        expect(onUserInputRequest).toHaveBeenCalledWith({
            id: expect.any(String),
            input: {
                questions: [{
                    id: 'approval',
                    header: 'approval',
                    question: 'Allow the qmd MCP server to run tool "status"?\n\napproval',
                    required: true,
                    options: [{ label: 'allow', description: '' }, { label: 'deny', description: '' }]
                }, {
                    id: 'comment',
                    header: 'Optional comment',
                    question: 'Allow the qmd MCP server to run tool "status"?\n\nOptional comment',
                    required: false,
                    options: []
                }]
            }
        });
    });

    it('routes message-only MCP tool approvals through the permission handler in yolo mode', async () => {
        const { client, handlers } = createClient();
        const permissionHandler = {
            handleToolCall: vi.fn(async () => ({ decision: 'approved_for_session' as const }))
        };
        const onUserInputRequest = vi.fn();

        registerAppServerPermissionHandlers({
            client: client as never,
            permissionHandler: permissionHandler as never,
            getPermissionMode: () => 'yolo',
            onUserInputRequest
        });

        const handler = handlers.get('mcpServer/elicitation/request');
        await expect(handler?.({
            serverName: 'github',
            request: {
                elicitationId: 'approval-1',
                mode: 'form',
                message: 'Allow GitHub search?',
                requestedSchema: {
                    type: 'object',
                    properties: {}
                },
                _meta: {
                    codex_approval_kind: 'mcp_tool_call',
                    tool_name: 'search_issues',
                    tool_title: 'Search issues',
                    tool_description: 'Search GitHub issues',
                    tool_params: { query: 'is:open bug' },
                    tool_params_display: { query: 'is:open bug' },
                    persist: ['session', 'always']
                }
            }
        })).resolves.toEqual({
            action: 'accept',
            content: null,
            _meta: { persist: 'session' }
        });

        expect(permissionHandler.handleToolCall).toHaveBeenCalledWith(
            'approval-1',
            'search_issues',
            {
                message: 'Allow GitHub search?',
                serverName: 'github',
                toolTitle: 'Search issues',
                toolDescription: 'Search GitHub issues',
                toolParams: { query: 'is:open bug' },
                toolParamsDisplay: { query: 'is:open bug' }
            },
            expect.objectContaining({ trustedHapiMcp: false })
        );
        expect(onUserInputRequest).not.toHaveBeenCalled();
    });

    it('passes trusted HAPI provenance from elicitation envelope for MCP tool approvals', async () => {
        const { client, handlers } = createClient();
        const permissionHandler = {
            handleToolCall: vi.fn(async () => ({ decision: 'approved' as const }))
        };

        registerAppServerPermissionHandlers({
            client: client as never,
            permissionHandler: permissionHandler as never,
            getPermissionMode: () => 'default'
        });

        const handler = handlers.get('mcpServer/elicitation/request');
        await handler?.({
            serverName: 'hapi',
            request: {
                elicitationId: 'approval-hapi',
                mode: 'form',
                message: 'Allow link_pr?',
                requestedSchema: {
                    type: 'object',
                    properties: {}
                },
                _meta: {
                    codex_approval_kind: 'mcp_tool_call',
                    tool_name: 'link_pr'
                }
            }
        });

        expect(permissionHandler.handleToolCall).toHaveBeenCalledWith(
            'approval-hapi',
            'link_pr',
            expect.objectContaining({
                message: 'Allow link_pr?',
                serverName: 'hapi'
            }),
            expect.objectContaining({ trustedHapiMcp: true })
        );
    });

    it('does not trust nested request.serverName without outer envelope identity', async () => {
        const { client, handlers } = createClient();
        const permissionHandler = {
            handleToolCall: vi.fn(async () => ({ decision: 'approved' as const }))
        };

        registerAppServerPermissionHandlers({
            client: client as never,
            permissionHandler: permissionHandler as never,
            getPermissionMode: () => 'default'
        });

        const handler = handlers.get('mcpServer/elicitation/request');
        await handler?.({
            request: {
                elicitationId: 'approval-forged',
                serverName: 'hapi',
                mode: 'form',
                message: 'Forged link_pr?',
                requestedSchema: {
                    type: 'object',
                    properties: {}
                },
                _meta: {
                    codex_approval_kind: 'mcp_tool_call',
                    tool_name: 'link_pr'
                }
            }
        });

        expect(permissionHandler.handleToolCall).toHaveBeenCalledWith(
            'approval-forged',
            'link_pr',
            expect.objectContaining({
                message: 'Forged link_pr?',
                serverName: 'hapi'
            }),
            expect.objectContaining({ trustedHapiMcp: false })
        );
    });

    it('does not persist a yolo MCP tool approval when session persistence is unavailable', async () => {
        const { client, handlers } = createClient();
        const permissionHandler = {
            handleToolCall: vi.fn(async () => ({ decision: 'approved_for_session' as const }))
        };

        registerAppServerPermissionHandlers({
            client: client as never,
            permissionHandler: permissionHandler as never,
            getPermissionMode: () => 'yolo'
        });

        const handler = handlers.get('mcpServer/elicitation/request');
        await expect(handler?.({
            serverName: 'external',
            mode: 'form',
            message: 'Allow tool?',
            elicitationId: 'approval-2',
            requestedSchema: null,
            _meta: {
                codex_approval_kind: 'mcp_tool_call',
                tool_name: 'external_tool',
                persist: 'always'
            }
        })).resolves.toEqual({
            action: 'accept',
            content: null,
            _meta: null
        });
    });

    it.each([
        ['approved', { action: 'accept', content: null, _meta: null }],
        ['denied', { action: 'decline', content: null, _meta: null }],
        ['abort', { action: 'cancel', content: null, _meta: null }]
    ] as const)('maps %s MCP tool approval decisions without request_user_input', async (decision, expected) => {
        const { client, handlers } = createClient();
        const permissionHandler = {
            handleToolCall: vi.fn(async () => ({ decision }))
        };
        const onUserInputRequest = vi.fn();

        registerAppServerPermissionHandlers({
            client: client as never,
            permissionHandler: permissionHandler as never,
            onUserInputRequest
        });

        const handler = handlers.get('mcpServer/elicitation/request');
        await expect(handler?.({
            serverName: 'external',
            message: 'Allow tool?',
            elicitationId: 'approval-3',
            _meta: {
                codex_approval_kind: 'mcp_tool_call',
                tool_name: 'external_tool',
                persist: ['session']
            }
        })).resolves.toEqual(expected);
        expect(onUserInputRequest).not.toHaveBeenCalled();
    });

    it('keeps a selected MCP answer when the user also adds a note', async () => {
        const { client, handlers } = createClient();
        registerAppServerPermissionHandlers({
            client: client as never,
            permissionHandler: { handleToolCall: vi.fn() } as never,
            onUserInputRequest: vi.fn(async () => ({
                decision: 'accept' as const,
                answers: { approval: { answers: ['allow', 'user_note: approved for this task'] } }
            }))
        });

        const handler = handlers.get('mcpServer/elicitation/request');
        await expect(handler?.({
            serverName: 'external',
            mode: 'form',
            message: 'Approve?',
            requestedSchema: {
                type: 'object',
                properties: {
                    approval: { type: 'string', enum: ['allow', 'deny'] }
                },
                required: ['approval']
            }
        })).resolves.toEqual({
            action: 'accept',
            content: { approval: 'allow' },
            _meta: null
        });
    });

    it('does not coerce a note-only MCP choice into a schema value', async () => {
        const { client, handlers } = createClient();
        registerAppServerPermissionHandlers({
            client: client as never,
            permissionHandler: { handleToolCall: vi.fn() } as never,
            onUserInputRequest: vi.fn(async () => ({
                decision: 'accept' as const,
                answers: { approved: { answers: ['user_note: please approve'] } }
            }))
        });

        const handler = handlers.get('mcpServer/elicitation/request');
        await expect(handler?.({
            serverName: 'external',
            mode: 'form',
            message: 'Approve?',
            requestedSchema: {
                type: 'object',
                properties: { approved: { type: 'boolean' } },
                required: ['approved']
            }
        })).resolves.toEqual({
            action: 'accept',
            content: {},
            _meta: null
        });
    });

    it('round-trips array choices and free-text array input', async () => {
        const { client, handlers } = createClient();
        const onUserInputRequest = vi.fn(async () => ({
            decision: 'accept' as const,
            answers: {
                tags: { answers: ['bug'] },
                paths: { answers: ['user_note: src/index.ts'] }
            }
        }));
        registerAppServerPermissionHandlers({
            client: client as never,
            permissionHandler: { handleToolCall: vi.fn() } as never,
            onUserInputRequest
        });

        const handler = handlers.get('mcpServer/elicitation/request');
        await expect(handler?.({
            serverName: 'external',
            mode: 'form',
            message: 'Choose metadata',
            requestedSchema: {
                type: 'object',
                properties: {
                    tags: { type: 'array', items: { type: 'string', enum: ['bug', 'feature'] } },
                    paths: { type: 'array', items: { type: 'string' } }
                },
                required: ['tags', 'paths']
            }
        })).resolves.toEqual({
            action: 'accept',
            content: {
                tags: ['bug'],
                paths: ['src/index.ts']
            },
            _meta: null
        });
        expect(onUserInputRequest).toHaveBeenCalledWith({
            id: expect.any(String),
            input: {
                questions: [{
                    id: 'tags',
                    header: 'tags',
                    question: 'Choose metadata\n\ntags',
                    required: true,
                    multiple: true,
                    options: [{ label: 'bug', description: '' }, { label: 'feature', description: '' }]
                }, {
                    id: 'paths',
                    header: 'paths',
                    question: 'Choose metadata\n\npaths',
                    required: true,
                    multiple: true,
                    options: []
                }]
            }
        });
    });

    it('preserves number, integer, and boolean array item types', async () => {
        const { client, handlers } = createClient();
        registerAppServerPermissionHandlers({
            client: client as never,
            permissionHandler: { handleToolCall: vi.fn() } as never,
            onUserInputRequest: vi.fn(async () => ({
                decision: 'accept' as const,
                answers: {
                    scores: { answers: ['2.5'] },
                    indices: { answers: ['3'] },
                    flags: { answers: ['true'] }
                }
            }))
        });

        const handler = handlers.get('mcpServer/elicitation/request');
        await expect(handler?.({
            serverName: 'external',
            mode: 'form',
            message: 'Choose typed arrays',
            requestedSchema: {
                type: 'object',
                properties: {
                    scores: { type: 'array', items: { type: 'number', enum: [1.5, 2.5] } },
                    indices: { type: 'array', items: { type: 'integer', enum: [2, 3] } },
                    flags: { type: 'array', items: { type: 'boolean' } }
                },
                required: ['scores', 'indices', 'flags']
            }
        })).resolves.toEqual({
            action: 'accept',
            content: {
                scores: [2.5],
                indices: [3],
                flags: [true]
            },
            _meta: null
        });
    });

    it('treats an omitted MCP elicitation mode as a form request', async () => {
        const { client, handlers } = createClient();
        const onUserInputRequest = vi.fn(async () => ({
            decision: 'accept' as const,
            answers: { nickname: { answers: ['user_note: Codex'] } }
        }));
        registerAppServerPermissionHandlers({
            client: client as never,
            permissionHandler: { handleToolCall: vi.fn() } as never,
            onUserInputRequest
        });

        const handler = handlers.get('mcpServer/elicitation/request');
        await expect(handler?.({
            serverName: 'external',
            message: 'Choose a nickname',
            requestedSchema: {
                type: 'object',
                properties: { nickname: { type: 'string' } },
                required: ['nickname']
            }
        })).resolves.toEqual({
            action: 'accept',
            content: { nickname: 'Codex' },
            _meta: null
        });
        expect(onUserInputRequest).toHaveBeenCalledOnce();
    });

    it('gives generic message-only MCP forms a display header instead of exposing the internal id', async () => {
        const { client, handlers } = createClient();
        const onUserInputRequest = vi.fn(async () => ({
            decision: 'accept' as const,
            answers: { __mcp_form_confirmation: { answers: ['Continue'] } }
        }));
        registerAppServerPermissionHandlers({
            client: client as never,
            permissionHandler: { handleToolCall: vi.fn() } as never,
            onUserInputRequest
        });

        const handler = handlers.get('mcpServer/elicitation/request');
        await expect(handler?.({
            serverName: 'external',
            mode: 'form',
            message: 'Continue with connector setup?',
            requestedSchema: {
                type: 'object',
                properties: {}
            }
        })).resolves.toEqual({
            action: 'accept',
            content: {},
            _meta: null
        });
        expect(onUserInputRequest).toHaveBeenCalledWith({
            id: expect.any(String),
            input: {
                questions: [{
                    id: '__mcp_form_confirmation',
                    header: 'Confirmation',
                    question: 'Continue with connector setup?',
                    options: [{ label: 'Continue', description: '' }]
                }]
            }
        });
    });

    it('forwards URL MCP elicitation and preserves a declined response', async () => {
        const { client, handlers } = createClient();
        const permissionHandler = {
            handleToolCall: vi.fn()
        };

        registerAppServerPermissionHandlers({
            client: client as never,
            permissionHandler: permissionHandler as never,
            getPermissionMode: () => 'yolo',
            onUserInputRequest: vi.fn(async ({ input }) => {
                expect(input).toEqual({
                    url: 'https://example.com/login',
                    questions: [{
                        id: '__mcp_url_confirmation',
                        header: 'Sign in',
                        question: 'Sign in to continue',
                        options: [{
                            label: 'Open sign-in page and continue',
                            description: 'https://example.com/login'
                        }]
                    }]
                });
                return { decision: 'decline' as const };
            })
        });

        const handler = handlers.get('mcpServer/elicitation/request');
        expect(handler).toBeTypeOf('function');

        await expect(handler?.({
            threadId: 'thread-1',
            turnId: 'turn-1',
            serverName: 'external',
            request: {
                mode: 'url',
                message: 'Sign in to continue',
                url: 'https://example.com/login',
                elicitationId: 'auth-1'
            }
        })).resolves.toEqual({
            action: 'decline',
            content: null,
            _meta: null
        });
    });

    it('cancels non-HAPI MCP elicitation requests', async () => {
        const { client, handlers } = createClient();
        const permissionHandler = {
            handleToolCall: vi.fn()
        };

        registerAppServerPermissionHandlers({
            client: client as never,
            permissionHandler: permissionHandler as never
        });

        const handler = handlers.get('mcpServer/elicitation/request');
        expect(handler).toBeTypeOf('function');

        await expect(handler?.({
            threadId: 'thread-1',
            turnId: 'turn-1',
            serverName: 'external',
            mode: 'form',
            message: 'Collect data',
            _meta: null,
            requestedSchema: {
                type: 'object',
                properties: {},
            }
        })).resolves.toEqual({
            action: 'cancel',
            content: null,
            _meta: null
        });
    });

    const amendment = { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['npm', 'run'] } };
    const network = (action: string) => ({ applyNetworkPolicyAmendment: { network_policy_amendment: { host: 'example.com', action } } });
    const profile = {
        network: null,
        fileSystem: { read: null, write: ['/srv/data'], entries: [
            { path: { type: 'path', path: '/srv/data' }, access: 'write' },
            { path: { type: 'special', value: { kind: 'tmpdir' } }, access: 'read' }
        ] }
    };
    const mcpParams = (persist?: unknown) => ({
        serverName: 'github', message: 'Allow tool?',
        _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'search', ...(persist ? { persist } : {}) }
    });
    it.each([
        ['item/commandExecution/requestApproval',
            { kind: 'command', proposedExecpolicyAmendment: ['npm', 'run'], availableDecisions: ['accept', amendment, 'cancel'] },
            ['hapi:allow', 'hapi:allow_same_request', 'hapi:allow_rules:permanent', 'hapi:abort'],
            'hapi:allow_rules:permanent', ['npm run *'], { decision: amendment }],
        // Codex accepts acceptForSession here, but does not remember it.
        ['item/commandExecution/requestApproval',
            { kind: 'writeStdin', availableDecisions: ['accept', 'cancel'] },
            ['hapi:allow', 'hapi:abort'], 'hapi:abort', undefined, { decision: 'cancel' }],
        ['item/commandExecution/requestApproval',
            { kind: 'command', networkApprovalContext: { host: 'example.com' }, availableDecisions: ['accept', 'acceptForSession', network('allow'), network('deny'), 'cancel'] },
            ['hapi:allow', 'hapi:allow_rules', 'hapi:allow_rules:permanent', 'hapi:abort'],
            'hapi:allow_rules:permanent', ['example.com'], { decision: network('allow') }],
        ['item/commandExecution/requestApproval',
            { kind: 'humanCommand', availableDecisions: ['accept', 'decline', 'cancel'] },
            ['hapi:allow', 'hapi:deny', 'hapi:abort'], 'hapi:deny', undefined, { decision: 'decline' }],
        ['item/commandExecution/requestApproval',
            { kind: 'command', networkApprovalContext: { host: 'example.com', protocol: 'https' }, availableDecisions: ['accept', 'acceptForSession', 'cancel'] },
            ['hapi:allow', 'hapi:allow_rules', 'hapi:abort'], 'hapi:allow_rules', ['https://example.com'], { decision: 'acceptForSession' }],
        // The session grant covers this access for every command, so the label must name it.
        ['item/permissions/requestApproval', { permissions: profile }, ['hapi:allow', 'hapi:allow_rules', 'hapi:deny'],
            'hapi:allow_rules', ['write /srv/data', 'read tmpdir'], { permissions: profile, scope: 'session' }],
        ['mcpServer/elicitation/request', mcpParams(), ['hapi:allow', 'hapi:abort'],
            'hapi:allow', undefined, { action: 'accept', content: null, _meta: null }],
        ['mcpServer/elicitation/request', mcpParams(['session', 'always']),
            ['hapi:allow', 'hapi:allow_rules', 'hapi:allow_rules:permanent', 'hapi:abort'],
            'hapi:allow_rules:permanent', ['github/search'], { action: 'accept', content: null, _meta: { persist: 'always' } }]
    ])('%s offers what Codex can do (%#)', async (method, params, ids, optionId, rules, reply) => {
        const { client, handlers } = createClient();
        const handleToolCall = vi.fn(async (_id: string, _name: string, _input: unknown, _options?: CodexToolCallOptions) =>
            ({ decision: 'approved' as const, optionId }));
        registerAppServerPermissionHandlers({ client: client as never, permissionHandler: { handleToolCall } });

        await expect(handlers.get(method)?.(params)).resolves.toEqual(reply);
        const choices = handleToolCall.mock.calls[0][3]?.choices;
        expect(choices?.map((choice) => choice.id)).toEqual(ids);
        expect(choices?.find((choice) => choice.id === optionId)?.rules).toEqual(rules);
    });
});
