import { describe, expect, it, vi } from 'vitest';

const transportState = vi.hoisted(() => ({
    calls: [] as Array<{ method: string; params?: unknown }>,
    exitHandlers: [] as Array<() => void>
}));

vi.mock('./AcpStdioTransport', () => {
    class MockAcpStdioTransport {
        static async create(_options: unknown) {
            return new MockAcpStdioTransport();
        }
        onNotification = vi.fn();
        onStderrError = vi.fn();
        onExit = vi.fn((handler: () => void) => { transportState.exitHandlers.push(handler); });
        registerRequestHandler = vi.fn();
        sendRequest = vi.fn(async (method: string, params?: unknown) => {
            transportState.calls.push({ method, params });
            if (method === 'initialize') {
                return { protocolVersion: 1, authMethods: [] };
            }
            return null;
        });
        close = vi.fn(async () => {});
    }
    // AcpSdkBackend imports this alongside the transport class; keep the
    // mock module shape complete.
    return {
        AcpStdioTransport: MockAcpStdioTransport,
        isAcpIndeterminateError: (error: unknown) =>
            typeof error === 'object'
            && error !== null
            && (error as Record<symbol, unknown>)[Symbol.for('acp-indeterminate')] === true
    };
});

import { AcpSdkBackend } from './AcpSdkBackend';

describe('AcpSdkBackend.initialize', () => {
    it.each(['linux', 'win32'])('opts into early exit only on POSIX (%s)', async platform => {
        const original = process.platform;
        Object.defineProperty(process, 'platform', { value: platform });
        try {
            transportState.exitHandlers.length = 0;
            const backend = new AcpSdkBackend({ command: 'opencode', args: ['acp'] });
            const onExit = vi.fn();
            backend.setExitListener(onExit);

            await backend.initialize();
            if (platform === 'win32') {
                expect(transportState.exitHandlers).toHaveLength(0);
                return;
            }
            transportState.exitHandlers[0]();

            expect(onExit).toHaveBeenCalledTimes(1);
        } finally {
            Object.defineProperty(process, 'platform', { value: original });
        }
    });

    it('drains the old message handler after trailing pipe updates', async () => {
        const backend = new AcpSdkBackend({ command: 'opencode', args: ['acp'] });
        const events: string[] = [];
        const close = vi.fn(async () => {
            await Promise.resolve();
            events.push('last update');
            return true;
        });
        Object.assign(backend, {
            exitListener: vi.fn(),
            transport: { isAlive: () => false, close },
            messageHandler: { drainBuffers: () => events.push('drain') }
        });
        await backend.disconnect();
        expect(events).toEqual(['last update', 'drain']);
        expect(close).toHaveBeenCalledOnce();
    });

    it('advertises Cursor-compatible parameterized model picker support', async () => {
        const backend = new AcpSdkBackend({ command: 'agent', args: ['acp'] });

        await backend.initialize();

        expect(transportState.calls).toContainEqual({
            method: 'initialize',
            params: expect.objectContaining({
                clientCapabilities: expect.objectContaining({
                    _meta: expect.objectContaining({
                        parameterizedModelPicker: true
                    })
                })
            })
        });
    });

    it('advertises OpenCode child session updates only when enabled', async () => {
        transportState.calls.length = 0;
        await new AcpSdkBackend({ command: 'opencode', args: ['acp'] }).initialize();
        await new AcpSdkBackend({ command: 'opencode', args: ['acp'], childSessionUpdates: true }).initialize();

        const metas = transportState.calls
            .filter((call) => call.method === 'initialize')
            .map((call) => (call.params as { clientCapabilities: { _meta: Record<string, unknown> } }).clientCapabilities._meta);
        expect(metas).toHaveLength(2);
        expect(metas[0]).not.toHaveProperty(['opencode/child-session-updates']);
        expect(metas[1]).toMatchObject({ 'opencode/child-session-updates': true, parameterizedModelPicker: true });
    });
    it('advertises form elicitation only when enabled', async () => {
        transportState.calls.length = 0;
        await new AcpSdkBackend({ command: 'opencode', args: ['acp'] }).initialize();
        await new AcpSdkBackend({ command: 'opencode', args: ['acp'], elicitationForm: true }).initialize();

        const capabilities = transportState.calls
            .filter((call) => call.method === 'initialize')
            .map((call) => (call.params as { clientCapabilities: Record<string, unknown> }).clientCapabilities);
        expect(capabilities).toHaveLength(2);
        expect(capabilities[0]).not.toHaveProperty('elicitation');
        expect(capabilities[1]).toMatchObject({ elicitation: { form: {} } });
    });
});
