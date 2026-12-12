import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createKimiWireScanner, type KimiWireScanner } from './kimiWireScanner';
import { hashKimiWirePrefix } from './kimiWireFingerprint';

vi.mock('@/modules/watcher/startFileWatcher', () => ({
    startFileWatcher: () => Object.assign(() => {}, { verifyIdentity: () => {} })
}));
vi.mock('./kimiWireFingerprint', async (importOriginal) => {
    const actual = await importOriginal<typeof import('./kimiWireFingerprint')>();
    return { ...actual, hashKimiWirePrefix: vi.fn(actual.hashKimiWirePrefix) };
});

const line = (t: string) => JSON.stringify({ type: 'turn.prompt', input: [{ type: 'text', text: t }], origin: { kind: 'user' } }) + '\n';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

describe('scanner skips prefix hash when the journal grew before the lock', () => {
    let testDir: string;
    let wirePath: string;
    let scanner: KimiWireScanner | null = null;

    beforeEach(async () => {
        testDir = join(tmpdir(), `kimi-prelock-growth-${Date.now()}-${Math.random()}`);
        await mkdir(testDir, { recursive: true });
        wirePath = join(testDir, 'wire.jsonl');
    });

    afterEach(async () => {
        if (scanner) await scanner.cleanup();
        scanner = null;
        if (existsSync(testDir)) await rm(testDir, { recursive: true, force: true });
    });

    it('does not compute prefixHash when grewBeforeLock is true', async () => {
        const oldLine = line('old');
        const foreign = line('previous holder');
        await writeFile(wirePath, oldLine + foreign);
        const s = await stat(wirePath);
        const p = Buffer.byteLength(oldLine);
        vi.mocked(hashKimiWirePrefix).mockClear();
        scanner = await createKimiWireScanner({
            wirePath,
            wireBaseline: { device: s.dev, inode: s.ino, offset: p, prefixHash: sha(oldLine), lockedSize: s.size },
            onEvent: () => {}
        });
        expect(vi.mocked(hashKimiWirePrefix)).not.toHaveBeenCalled();
    });
});
