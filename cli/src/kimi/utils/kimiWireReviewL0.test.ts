import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createKimiWireScanner, type KimiWireScanner } from './kimiWireScanner';

vi.mock('@/modules/watcher/startFileWatcher', () => ({
    startFileWatcher: () => Object.assign(() => {}, { verifyIdentity: () => {} })
}));

const hashPrefix = (content: string): string => createHash('sha256').update(content).digest('hex');
const line = (text: string): string => JSON.stringify({ type: 'turn.prompt', input: [{ type: 'text', text }], origin: { kind: 'user' } }) + '\n';

describe('lockedSize=0 + prefix mismatch', () => {
    let testDir: string;
    let wirePath: string;
    let scanner: KimiWireScanner | null = null;
    let events: unknown[] = [];

    beforeEach(async () => {
        testDir = join(tmpdir(), `kimi-review-l0-${Date.now()}-${Math.random()}`);
        await mkdir(testDir, { recursive: true });
        wirePath = join(testDir, 'wire.jsonl');
        events = [];
    });
    afterEach(async () => {
        if (scanner) await scanner.cleanup();
        scanner = null;
        if (existsSync(testDir)) await rm(testDir, { recursive: true, force: true });
    });

    it('does not replay complete pre-lock records from offset zero', async () => {
        const preLock = line('already mirrored pre-lock turn');
        await writeFile(wirePath, preLock);
        const s = await stat(wirePath);
        scanner = await createKimiWireScanner({
            wirePath,
            wireBaseline: {
                device: s.dev,
                inode: s.ino,
                offset: Buffer.byteLength(preLock),
                prefixHash: hashPrefix('prefix that no longer matches'),
                lockedSize: 0
            },
            onEvent: (event) => events.push(event)
        });
        await scanner.flush();
        expect(events.filter((e) => JSON.stringify(e).includes('already mirrored pre-lock turn'))).toHaveLength(0);
    });
});
