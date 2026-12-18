import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SharedCodexQueue } from './queue';

const input = (text: string) => [{ type: 'text', text }];
const reason = 'Codex plan allowance at or below 1%. Wait for the limit to reset.';
const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))); });

async function fixture() {
    const dir = await mkdtemp(join(tmpdir(), 'hapi-queue-hook-')); directories.push(dir);
    const native: Array<{ id: string; input: unknown; clientUserMessageId: string }> = [];
    const rpc = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
        if (method === 'thread/queue/add') {
            const item = { id: `native-${native.length}`, input: params.input, clientUserMessageId: String(params.clientUserMessageId) };
            native.push(item); return { queuedSubmission: item };
        }
        if (method === 'thread/queue/list') return { data: [...native], nextCursor: null };
        if (method === 'thread/queue/update') {
            const item = native.find(candidate => candidate.id === params.queuedSubmissionId);
            if (!item) throw new Error('queued submission not found');
            item.input = params.input; return { queuedSubmission: item };
        }
        throw new Error(`Unexpected request: ${method}`);
    });
    const client = { request: async <T>(method: string, params?: unknown) => await rpc(method, params as Record<string, unknown>) as T };
    const consumed = vi.fn(); const uncertain = vi.fn();
    const file = join(dir, 'ledger.json');
    const queue = new SharedCodexQueue(client, 'thread', file, consumed, uncertain);
    await queue.load();
    return { queue, native, consumed, uncertain, client, file };
}

describe('hook-blocked queue turns', () => {
    it('rejects the single drained submission with the hook reason and persists it', async () => {
        const f = await fixture();
        await f.queue.enqueue('a', input('A'));
        f.native.splice(0); await f.queue.reconcile();
        expect(f.queue.state('a')).toBe('unknown');

        await expect(f.queue.hookBlocked(['a'], reason)).resolves.toEqual(['a']);
        expect(f.queue.state('a')).toBe('rejected');
        expect(f.uncertain).toHaveBeenLastCalledWith(['a']);
        expect(f.queue.hookRejections()).toEqual([{ id: 'a', rejection: { source: 'hook', reason } }]);

        const restarted = new SharedCodexQueue(f.client, 'thread', f.file, f.consumed, f.uncertain);
        await restarted.load();
        expect(restarted.hookRejections()).toEqual([{ id: 'a', rejection: { source: 'hook', reason } }]);
        // A rejected entry is definitely undelivered: cancel succeeds and a retry re-adds it.
        await expect(restarted.cancel('a')).resolves.toBe(true);
        expect(restarted.hookRejections()).toEqual([]);
        await restarted.enqueue('a', input('A'));
        expect(restarted.state('a')).toBe('queued');
    });

    it('rejects every member of a drained batch submission together', async () => {
        const f = await fixture();
        await f.queue.enqueue('a', input('A'), false, 'key');
        await f.queue.enqueue('b', input('B'), false, 'key');
        expect(f.native).toHaveLength(1);
        f.native.splice(0); await f.queue.reconcile();
        await expect(f.queue.hookBlocked(['a', 'b'], reason)).resolves.toEqual(['a', 'b']);
        expect([f.queue.state('a'), f.queue.state('b')]).toEqual(['rejected', 'rejected']);
        // Half of a submission is not proof about the whole of it.
        const g = await fixture();
        await g.queue.enqueue('a', input('A'), false, 'key'); await g.queue.enqueue('b', input('B'), false, 'key');
        g.native.splice(0); await g.queue.reconcile();
        await expect(g.queue.hookBlocked(['a'], reason)).resolves.toEqual([]);
        await expect(g.queue.hookBlocked(['a', 'a'], reason)).resolves.toEqual([]);
    });

    it('never overrides a consumed submission', async () => {
        const f = await fixture();
        await f.queue.enqueue('a', input('A'));
        f.native.splice(0); await f.queue.reconcile();
        await f.queue.committed('a');
        await expect(f.queue.hookBlocked(['a'], reason)).resolves.toEqual([]);
        expect(f.queue.state('a')).toBe('consumed');
        expect(f.queue.hookRejections()).toEqual([]);
    });

    it('keeps the outcome unknown when two native submissions vanished in the window', async () => {
        const f = await fixture();
        await f.queue.enqueue('a', input('A'));
        await f.queue.enqueue('b', input('B'));
        f.native.splice(0); await f.queue.reconcile();
        await expect(f.queue.hookBlocked(['a', 'b'], reason)).resolves.toEqual([]);
        expect([f.queue.state('a'), f.queue.state('b')]).toEqual(['unknown', 'unknown']);
    });

    it('keeps the outcome unknown without dequeue evidence or with a partial submission', async () => {
        const f = await fixture();
        await expect(f.queue.hookBlocked([], reason)).resolves.toEqual([]);
        await f.queue.enqueue('a', input('A'));
        // Still present in the native queue: the hook cannot have seen it.
        await expect(f.queue.hookBlocked(['a'], reason)).resolves.toEqual([]);
        expect(f.queue.state('a')).toBe('queued');
        await expect(f.queue.hookBlocked(['missing'], reason)).resolves.toEqual([]);
    });
});
