import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFile, mkdir, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createKimiWireScanner, type KimiWireScanner } from './kimiWireScanner';

vi.mock('@/modules/watcher/startFileWatcher', () => ({
    startFileWatcher: () => Object.assign(() => {}, { verifyIdentity: () => {} })
}));

const line = (text: string): string => JSON.stringify({ type: 'turn.prompt', input: [{ type: 'text', text }], origin: { kind: 'user' } }) + '\n';
const sha = (s: string): string => createHash('sha256').update(s).digest('hex');

describe('same inode truncation/shortening after attach', () => {
    let testDir: string;
    let wirePath: string;
    let scanner: KimiWireScanner | null = null;
    let events: unknown[] = [];

    beforeEach(async () => {
        testDir = join(tmpdir(), `kimi-truncate-after-${Date.now()}-${Math.random()}`);
        await mkdir(testDir, { recursive: true });
        wirePath = join(testDir, 'wire.jsonl');
        events = [];
    });
    afterEach(async () => {
        if (scanner) await scanner.cleanup();
        scanner = null;
        if (existsSync(testDir)) await rm(testDir, { recursive: true, force: true });
    });

    async function runShortening(shortenedSizeFn: (sizes: { p: number; l: number }) => number): Promise<void> {
        const preLock = line('already mirrored');
        const p = Buffer.byteLength(preLock);
        const beforeLock = line('previous holder');
        const original = preLock + beforeLock;
        const lockedSize = Buffer.byteLength(original);
        await writeFile(wirePath, original);
        const s0 = await stat(wirePath);
        const inode = s0.ino;
        const device = s0.dev;
        scanner = await createKimiWireScanner({
            wirePath,
            wireBaseline: { device, inode, offset: p, prefixHash: sha(preLock), lockedSize },
            onEvent: (e) => events.push(e)
        });
        await scanner.flush();
        expect(events).toHaveLength(0);
        events.length = 0;

        const shortenedSize = shortenedSizeFn({ p, l: lockedSize });
        await truncate(wirePath, shortenedSize);
        const s1 = await stat(wirePath);
        expect(s1.ino).toBe(inode);
        expect(s1.size).toBe(shortenedSize);
        expect(s1.size).toBeLessThan(lockedSize);
        await scanner.flush();
        expect(events).toHaveLength(0);
    }

    it('shortened to prelaunch offset', async () => runShortening(({ p }) => p));
    it('shortened between prelaunch and lockedSize', async () => runShortening(({ p, l }) => Math.floor((p + l) / 2)));
    it('shortened below prelaunch offset', async () => runShortening(({ p }) => Math.floor(p / 2)));
    it('truncated to empty', async () => runShortening(() => 0));

    it('mirrors new appends after a same-inode shortening', async () => {
        const preLock = line('already mirrored');
        const p = Buffer.byteLength(preLock);
        const beforeLock = line('previous holder');
        const original = preLock + beforeLock;
        const lockedSize = Buffer.byteLength(original);
        await writeFile(wirePath, original);
        const s0 = await stat(wirePath);
        scanner = await createKimiWireScanner({
            wirePath,
            wireBaseline: { device: s0.dev, inode: s0.ino, offset: p, prefixHash: sha(preLock), lockedSize },
            onEvent: (e) => events.push(e)
        });
        await scanner.flush();
        expect(events).toHaveLength(0);

        await truncate(wirePath, p);
        const s1 = await stat(wirePath);
        expect(s1.ino).toBe(s0.ino);
        await scanner.flush();
        expect(events).toHaveLength(0);

        const appended = line('new after shorten');
        await appendFile(wirePath, appended);
        await scanner.flush();
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ type: 'turn.prompt', input: [{ type: 'text', text: 'new after shorten' }] });
    });
});
