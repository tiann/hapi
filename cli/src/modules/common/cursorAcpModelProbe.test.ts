import { afterEach, describe, expect, test, vi } from 'vitest';

const harness = vi.hoisted(() => ({
    initializeError: null as Error | null,
    constructError: null as Error | null,
    snapshot: null as {
        availableModels: Array<{ modelId: string; name?: string }>
        currentModelId: string | null
    } | null
}));

vi.mock('@/cursor/utils/cursorAcpBackend', () => ({
    createCursorAcpBackend: vi.fn(() => {
        if (harness.constructError) {
            throw harness.constructError;
        }
        return {
            initialize: vi.fn(async () => {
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
        expect(createCursorAcpBackend).toHaveBeenCalledWith({ cwd: '/tmp/project' });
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

        expect(createCursorAcpBackend).toHaveBeenCalledWith({ cwd: '/tmp/My Workspace ' });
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
