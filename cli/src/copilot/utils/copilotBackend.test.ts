import { describe, expect, it, test, vi } from 'vitest';
import { AcpStdioTransport } from '@/agent/backends/acp/AcpStdioTransport';
import type { AgentMessage } from '@/agent/types';
import { buildCopilotAcpArgs, createCopilotBackend } from './copilotBackend';

describe('buildCopilotAcpArgs', () => {
    test('defaults to acp stdio without mode', () => {
        expect(buildCopilotAcpArgs()).toEqual(['--acp', '--stdio']);
        expect(buildCopilotAcpArgs({ agentMode: 'interactive' })).toEqual(['--acp', '--stdio']);
    });

    test('passes --mode for plan and autopilot', () => {
        expect(buildCopilotAcpArgs({ agentMode: 'plan' })).toEqual(['--acp', '--stdio', '--mode', 'plan']);
        expect(buildCopilotAcpArgs({ agentMode: 'autopilot' })).toEqual([
            '--acp',
            '--stdio',
            '--mode',
            'autopilot'
        ]);
    });
});

it('preserves overlapping, repeated and newline text in Copilot ACP deltas', async () => {
    const sessionId = 'copilot-replay';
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
    const backend = createCopilotBackend();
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
