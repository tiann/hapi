import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { spawnMock, initializeMock } = vi.hoisted(() => ({
    spawnMock: vi.fn(),
    initializeMock: vi.fn()
}));

vi.mock('node:child_process', async (importOriginal) => ({
    ...await importOriginal<typeof import('node:child_process')>(),
    spawn: spawnMock
}));

vi.mock('@/copilot/utils/copilotBackend', () => ({
    createCopilotBackend: () => ({
        initialize: initializeMock,
        disconnect: async () => {}
    })
}));

import { listCopilotModelsForCwd } from './copilotModels';

function createFakeChild(stdin: Writable) {
    return Object.assign(new EventEmitter(), {
        stdin,
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        killed: false,
        kill: vi.fn(() => true)
    });
}

describe('listCopilotModelsForCwd headless probe', () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };

    beforeEach(() => {
        unhandled.length = 0;
        spawnMock.mockReset();
        initializeMock.mockReset().mockRejectedValue(new Error('copilot unavailable'));
        process.on('unhandledRejection', onUnhandled);
    });

    afterEach(() => {
        process.off('unhandledRejection', onUnhandled);
        vi.useRealTimers();
    });

    async function settleRejections() {
        // unhandledRejection is emitted after the microtask queue drains.
        await new Promise((resolve) => setTimeout(resolve, 20));
    }

    it('returns an error without an unhandled rejection when the binary is missing', async () => {
        spawnMock.mockImplementation(() => {
            // A failed spawn destroys stdin before the first write reaches it.
            const stdin = new PassThrough();
            stdin.destroy();
            const child = createFakeChild(stdin);
            setImmediate(() => child.emit('error', new Error('spawn copilot ENOENT')));
            return child;
        });

        const response = await listCopilotModelsForCwd('/probe/missing');
        await settleRejections();

        expect(response).toEqual({
            success: false,
            error: 'copilot unavailable',
            availableModels: [],
            currentModelId: null
        });
        expect(unhandled).toEqual([]);
    });

    it('fails fast without an unhandled rejection when stdin breaks but the process lingers', async () => {
        spawnMock.mockImplementation(() => createFakeChild(new Writable({
            write(_chunk, _encoding, callback) {
                callback(new Error('write EPIPE'));
            }
        })));

        const response = await listCopilotModelsForCwd('/probe/epipe');
        await settleRejections();

        expect(response.success).toBe(false);
        expect(unhandled).toEqual([]);
    });

    it('returns the models from a working headless server and clears the timeout', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        spawnMock.mockImplementation(() => {
            const child = createFakeChild(new PassThrough());
            let input = '';
            child.stdin.on('data', (chunk: Buffer) => {
                input += chunk.toString();
                const body = input.split('\r\n\r\n')[1];
                if (!body) return;
                const { id, method } = JSON.parse(body) as { id: number; method: string };
                expect(method).toBe('models.list');
                const reply = JSON.stringify({ jsonrpc: '2.0', id, result: { models: [{ id: 'auto', name: 'Auto' }] } });
                child.stdout.write(`Content-Length: ${reply.length}\r\n\r\n${reply}`);
            });
            return child;
        });

        await expect(listCopilotModelsForCwd('/probe/ok')).resolves.toEqual({
            success: true,
            availableModels: [{ modelId: 'auto', name: 'Auto' }],
            currentModelId: 'auto'
        });
        expect(initializeMock).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
    });
});
