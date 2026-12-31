import { describe, expect, it, vi } from 'vitest';
import { AcpStdioTransport } from '@/agent/backends/acp/AcpStdioTransport';
import type { AgentMessage } from '@/agent/types';
import {
    buildCursorAcpArgs,
    createCursorAcpBackend,
    CURSOR_ACP_REQUIRED_MESSAGE,
    resolveCursorNativeWorktreePath
} from './cursorAcpBackend';
import { homedir } from 'node:os';
import { join } from 'node:path';

describe('createCursorAcpBackend', () => {
    it('uses agent acp command, not stream-json flags', () => {
        const backend = createCursorAcpBackend({ cwd: '/tmp' });
        const internal = backend as unknown as { transport: null; options?: unknown };
        // Backend stores args on the transport after initialize; inspect via build helper.
        expect(buildCursorAcpArgs({ cwd: '/tmp' })).toEqual(['--trust', '--workspace', '/tmp', 'acp']);
        expect(CURSOR_ACP_REQUIRED_MESSAGE).toContain('agent help acp');
        expect(internal).toBeTruthy();
    });

    it('passes --trust --workspace before any other flags, then acp last', () => {
        expect(buildCursorAcpArgs({ cwd: '/tmp/proj' })).toEqual([
            '--trust',
            '--workspace',
            '/tmp/proj',
            'acp'
        ]);
    });

    it('passes --model before acp when a concrete model is requested', () => {
        expect(
            buildCursorAcpArgs({
                cwd: '/tmp',
                model: 'composer-2.5[fast=true]'
            })
        ).toEqual([
            '--trust',
            '--workspace',
            '/tmp',
            '--model',
            'composer-2.5[fast=true]',
            'acp'
        ]);
    });

    it('pins CLI auto with --model auto', () => {
        expect(buildCursorAcpArgs({ cwd: '/tmp', model: 'auto' })).toEqual([
            '--trust',
            '--workspace',
            '/tmp',
            '--model',
            'auto',
            'acp'
        ]);
        expect(buildCursorAcpArgs({ cwd: '/tmp', model: 'default[]' })).toEqual([
            '--trust',
            '--workspace',
            '/tmp',
            '--model',
            'auto',
            'acp'
        ]);
    });

    it('omits --model when spawn model is unset', () => {
        expect(buildCursorAcpArgs({ cwd: '/tmp', model: null })).toEqual(['--trust', '--workspace', '/tmp', 'acp']);
        expect(buildCursorAcpArgs({ cwd: '/tmp' })).toEqual(['--trust', '--workspace', '/tmp', 'acp']);
    });

    it('adds --auto-review, --worktree, and --add-dir after --trust/--workspace, before acp', () => {
        expect(
            buildCursorAcpArgs({
                cwd: '/tmp',
                autoReview: true,
                worktree: 'feature-x',
                addDirs: ['/tmp/a', ' /tmp/b '],
                model: 'composer-2.5'
            })
        ).toEqual([
            '--trust',
            '--workspace',
            '/tmp',
            '--auto-review',
            '--worktree',
            'feature-x',
            '--add-dir',
            '/tmp/a',
            '--add-dir',
            '/tmp/b',
            '--model',
            'composer-2.5',
            'acp'
        ]);
    });

    it('emits bare --worktree when name is omitted', () => {
        expect(buildCursorAcpArgs({ cwd: '/tmp', worktree: true })).toEqual(['--trust', '--workspace', '/tmp', '--worktree', 'acp']);
        expect(buildCursorAcpArgs({ cwd: '/tmp', worktree: '' })).toEqual(['--trust', '--workspace', '/tmp', '--worktree', 'acp']);
    });

    it('omits --trust/--workspace when trustWorkspace is false', () => {
        expect(buildCursorAcpArgs({ cwd: '/tmp', trustWorkspace: false })).toEqual(['acp']);
        expect(buildCursorAcpArgs({ cwd: '/tmp', trustWorkspace: false, model: 'composer-2.5' })).toEqual([
            '--model',
            'composer-2.5',
            'acp'
        ]);
    });

    it('quotes a --workspace value containing a space on win32 (shell:true cmd.exe join has no per-arg quoting)', () => {
        const original = Object.getOwnPropertyDescriptor(process, 'platform');
        Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
        try {
            expect(buildCursorAcpArgs({ cwd: 'C:\\Program Files\\Cursor\\project' })).toEqual([
                '--trust',
                '--workspace',
                '"C:\\Program Files\\Cursor\\project"',
                'acp'
            ]);
        } finally {
            Object.defineProperty(process, 'platform', original!);
        }
    });

    it('leaves --workspace unquoted on win32 when the path has no special characters', () => {
        const original = Object.getOwnPropertyDescriptor(process, 'platform');
        Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
        try {
            expect(buildCursorAcpArgs({ cwd: 'C:\\Users\\hapi\\project' })).toEqual([
                '--trust',
                '--workspace',
                'C:\\Users\\hapi\\project',
                'acp'
            ]);
        } finally {
            Object.defineProperty(process, 'platform', original!);
        }
    });

    it('allows % and ! in a win32 --workspace value — ordinary Windows path characters, not arbitrary command text', () => {
        const original = Object.getOwnPropertyDescriptor(process, 'platform');
        Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
        try {
            expect(buildCursorAcpArgs({ cwd: 'C:\\Users\\hapi\\100% done' })).toEqual([
                '--trust',
                '--workspace',
                '"C:\\Users\\hapi\\100% done"',
                'acp'
            ]);
            expect(buildCursorAcpArgs({ cwd: 'C:\\Users\\hapi\\cool!app' })).toEqual([
                '--trust',
                '--workspace',
                'C:\\Users\\hapi\\cool!app',
                'acp'
            ]);
        } finally {
            Object.defineProperty(process, 'platform', original!);
        }
    });
});

describe('resolveCursorNativeWorktreePath', () => {
    it('matches ~/.cursor/worktrees/<repo>/<name>', () => {
        expect(resolveCursorNativeWorktreePath('/home/u/proj/hapi', 'feature-x')).toBe(
            join(homedir(), '.cursor', 'worktrees', 'hapi', 'feature-x')
        );
    });
});

it('preserves overlapping, repeated and newline text in Cursor ACP deltas', async () => {
    const sessionId = 'cursor-replay';
    let notify: Parameters<AcpStdioTransport['onNotification']>[0] = null;
    const transport = {
        onNotification: (handler: typeof notify) => { notify = handler; },
        onStderrError: vi.fn(),
        registerRequestHandler: vi.fn(),
        close: vi.fn(async () => true),
        sendRequest: vi.fn(async (method: string) => {
            switch (method) {
                case 'initialize':
                    return { protocolVersion: 1, agentCapabilities: {} };
                case 'session/new':
                    return { sessionId };
                case 'session/prompt':
                    for (const text of ['hel', 'lo', '300', '0', '\n', '\n', 'after blank line']) {
                        notify?.('session/update', {
                            sessionId,
                            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }
                        });
                    }
                    return { stopReason: 'end_turn' };
                default:
                    throw new Error(`Unexpected ACP request: ${method}`);
            }
        })
    };
    const createTransport = vi.spyOn(AcpStdioTransport, 'create')
        .mockResolvedValueOnce(transport as unknown as AcpStdioTransport);
    const backend = createCursorAcpBackend({ cwd: process.cwd() });
    const messages: AgentMessage[] = [];
    try {
        await backend.initialize();
        const id = await backend.newSession({ cwd: process.cwd(), mcpServers: [] });
        await backend.prompt(id, [{ type: 'text', text: 'Repeat the sample with a blank line.' }], (msg) => messages.push(msg));
        const text = messages.flatMap((msg) => msg.type === 'text' && !msg.live ? [msg.text] : []).join('');
        expect(text).toBe('hello3000\n\nafter blank line');
    } finally {
        createTransport.mockRestore();
        await backend.disconnect();
    }
});
