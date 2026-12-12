import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';

const wire = vi.hoisted(() => ({
    content: Buffer.alloc(0) as Buffer<ArrayBufferLike>,
    readLengths: [] as number[],
    readPositions: [] as number[]
}));

vi.mock('node:fs/promises', () => ({
    open: async (path: string) => {
        if (path.includes('missing')) {
            throw new Error('ENOENT');
        }
        return {
            read: async (buffer: Buffer, offset: number, length: number, position: number) => {
                wire.readLengths.push(length);
                wire.readPositions.push(position);
                const available = Math.max(0, wire.content.length - position);
                const bytesRead = Math.min(length, available);
                wire.content.copy(buffer, offset, position, position + bytesRead);
                return { bytesRead, buffer };
            },
            close: async () => {}
        };
    }
}));

vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

import { hashKimiWirePrefix } from './kimiWireFingerprint';

const fill = (size: number): Buffer => {
    const buffer = Buffer.alloc(size);
    for (let index = 0; index < size; index += 1) {
        buffer[index] = index % 251;
    }
    return buffer;
};

describe('hashKimiWirePrefix', () => {
    beforeEach(() => {
        wire.content = Buffer.alloc(0);
        wire.readLengths = [];
        wire.readPositions = [];
    });

    it('hashes a prefix larger than the read chunk without a buffer of the whole journal', async () => {
        wire.content = fill(4 * 1024 * 1024);

        const hash = await hashKimiWirePrefix('/tmp/wire.jsonl', wire.content.length);

        expect(hash).toBe(createHash('sha256').update(wire.content).digest('hex'));
        expect(wire.readLengths.length).toBeGreaterThan(1);
        expect(Math.max(...wire.readLengths)).toBeLessThanOrEqual(1024 * 1024);
        const expectedPositions: number[] = [];
        let cursor = 0;
        for (const length of wire.readLengths) {
            expectedPositions.push(cursor);
            cursor += length;
        }
        expect(wire.readPositions).toEqual(expectedPositions);
    });
});
