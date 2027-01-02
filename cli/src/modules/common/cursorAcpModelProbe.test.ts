import { afterEach, describe, expect, test, vi } from 'vitest';

const harness = vi.hoisted(() => ({
    initializeError: null as Error | null,
    constructError: null as Error | null,
    /** Held before onBeforeSpawn fires, simulating an agent-cli spawn lease wait. */
    deferBeforeSpawn: null as Promise<void> | null,
    snapshot: null as {
        availableModels: Array<{ modelId: string; name?: string }>
        currentModelId: string | null
    } | null
}));

vi.mock('@/cursor/utils/cursorAcpBackend', () => ({
    createCursorAcpBackend: vi.fn((opts?: {
        cwd?: string
        onBeforeSpawn?: (identity: { command: string; cursorConfigDir: string; cursorSelector: string | null }) => void
    }) => {
        if (harness.constructError) {
            throw harness.constructError;
        }
        return {
            initialize: vi.fn(async () => {
                // Real AcpStdioTransport.create() can block an arbitrary time
                // on the agent-cli spawn lease before onBeforeSpawn fires --
                // deferBeforeSpawn simulates that wait so a test can assert
                // onCapture has NOT fired while it is still pending.
                if (harness.deferBeforeSpawn) {
                    await harness.deferBeforeSpawn;
                }
                opts?.onBeforeSpawn?.({
                    command: '/fake/cursor-agent',
                    cursorConfigDir: opts?.cwd ?? '/tmp/project',
                    cursorSelector: null
                });
                if (harness.initializeError) {
                    throw harness.initializeError;
                }
            }),
            newSession: vi.fn(async () => 'probe-session'),
            getSessionModelsMetadata: vi.fn(() => harness.snapshot),
            getConfigOptionByCategory: vi.fn(() => null),
            disconnect: vi.fn(async () => {})
        };
    })
}));

import { createCursorAcpBackend } from '@/cursor/utils/cursorAcpBackend';
import {
    cursorProbeResponseHasWireCatalog,
    runCursorAcpModelProbe
} from './cursorAcpModelProbe';

afterEach(() => {
    harness.initializeError = null;
    harness.constructError = null;
    harness.deferBeforeSpawn = null;
    harness.snapshot = null;
    vi.mocked(createCursorAcpBackend).mockClear();
});

describe('runCursorAcpModelProbe', () => {
    test('returns wire catalog from ACP session/new snapshot', async () => {
        harness.snapshot = {
            availableModels: [
                { modelId: 'composer-2.5[fast=true]', name: 'composer-2.5' },
                { modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' }
            ],
            currentModelId: 'composer-2.5[fast=true]'
        };

        const result = await runCursorAcpModelProbe('/tmp/project');

        expect(result).toEqual({
            success: true,
            availableModels: harness.snapshot.availableModels,
            currentModelId: 'composer-2.5[fast=true]'
        });
        expect(cursorProbeResponseHasWireCatalog(result)).toBe(true);
        expect(createCursorAcpBackend).toHaveBeenCalledWith(expect.objectContaining({ cwd: '/tmp/project' }));
    });

    test('returns bare ACP catalog without bracket wires (#1129)', async () => {
        harness.snapshot = {
            availableModels: [
                { modelId: 'composer-2.5', name: 'composer-2.5' },
                { modelId: 'claude-opus-4-8', name: 'claude-opus-4-8' }
            ],
            currentModelId: 'default'
        };

        const result = await runCursorAcpModelProbe('/tmp/project');

        expect(result.success).toBe(true);
        expect(result.availableModels?.map((row) => row.modelId)).toEqual([
            'composer-2.5',
            'claude-opus-4-8'
        ]);
        expect(cursorProbeResponseHasWireCatalog(result)).toBe(true);
    });

    test('preserves a caller-supplied workspace path that ends in a space', async () => {
        // A valid POSIX directory name can legitimately end in a space.
        // Trimming it here would resolve a DIFFERENT (or nonexistent)
        // directory than the one the caller's own profile capture used.
        harness.snapshot = {
            availableModels: [{ modelId: 'composer-2.5[fast=true]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=true]'
        };

        await runCursorAcpModelProbe('/tmp/My Workspace ');

        expect(createCursorAcpBackend).toHaveBeenCalledWith(expect.objectContaining({ cwd: '/tmp/My Workspace ' }));
    });

    test('invokes onCapture only after a held spawn wait resolves, not before runCursorAcpModelProbe is called', async () => {
        // Dimension: the caller must receive an identity captured AFTER
        // whatever the real agent-cli spawn lease wait does, not one taken
        // before this function is even invoked. A wait that resolves
        // instantly (every other test here) cannot distinguish "captured
        // after the wait" from "captured before create() even runs" --
        // both look identical with nothing to hold open. Held via a
        // controllable deferred so the test asserts the call has NOT
        // happened while the wait is still pending.
        harness.snapshot = {
            availableModels: [{ modelId: 'composer-2.5[fast=true]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=true]'
        };
        let releaseWait: (() => void) | undefined;
        harness.deferBeforeSpawn = new Promise((resolve) => {
            releaseWait = resolve;
        });

        const onCapture = vi.fn();
        const resultPromise = runCursorAcpModelProbe('/tmp/project', onCapture);

        await Promise.resolve();
        await Promise.resolve();
        expect(onCapture).not.toHaveBeenCalled();

        releaseWait?.();
        await resultPromise;

        expect(onCapture).toHaveBeenCalledTimes(1);
    });

    test('returns error when ACP initialize fails', async () => {
        harness.initializeError = new Error('agent acp unavailable');

        const result = await runCursorAcpModelProbe();

        expect(result.success).toBe(false);
        expect(result.error).toContain('agent acp unavailable');
    });

    test('returns error when Cursor resolution fails before ACP spawn', async () => {
        harness.constructError = new Error('Cursor Agent CLI could not be resolved');

        const result = await runCursorAcpModelProbe();

        expect(result.success).toBe(false);
        expect(result.error).toContain('Cursor Agent CLI could not be resolved');
    });
});
