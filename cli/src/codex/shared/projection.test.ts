import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import type { ApiSessionClient } from '@/api/apiSession';
import type { Metadata } from '@/api/types';
import { SharedCodexProjection, inputText } from './projection';
import { codexPlanProposalId } from './plan';
import { extractNotifySummary } from '@hapi/protocol/messages';
import { asyncQuestionsForItem } from './asyncQuestions';
import {
    clearGeneratedImages,
    flushGeneratedImageDiskWritesForTesting,
    resetGeneratedImageMemoryCacheForTesting,
    resetGeneratedMediaSessionForTesting,
    resolveGeneratedImage,
    setGeneratedMediaSession
} from '@/modules/common/generatedImages';
import { configuration } from '@/configuration';

/** Stores image rows the way the hub does: first write wins, legacy IDs migrate by compare-and-swap. */
function imageHub(sessionId: string, rows = new Map<string, string>()) {
    const send = vi.fn((body: any, localId: string, options?: { legacyGeneratedImageId?: string }) => {
        const stored = rows.get(localId);
        if (stored === undefined || stored === options?.legacyGeneratedImageId) rows.set(localId, body.imageId);
    });
    const session = {
        sessionId, getMetadata: () => ({}), sendAgentMessage: send,
        getStoredGeneratedImageId: async (localId: string) => rows.get(localId) ?? null
    } as unknown as ApiSessionClient;
    return { rows, send, session };
}

describe('shared history projection', () => {
    it('folds backlog and repeated reconnects into one metadata write while preserving fork points', async () => {
        let metadata: Metadata = { path: '/tmp', host: 'fixture' };
        const updates: Array<(current: Metadata) => Metadata> = [];
        const sendUserMessage = vi.fn();
        const projection = new SharedCodexProjection({
            getMetadata: () => metadata,
            updateMetadata: (update: (current: Metadata) => Metadata) => updates.push(update),
            sendUserMessage
        } as unknown as ApiSessionClient, 'thread', async () => {});
        const turns = Array.from({ length: 1_000 }, (_, index) => ({
            id: `turn-${index}`, status: 'completed', items: [{
                id: `item-${index}`, clientId: `prompt-${index}`, type: 'userMessage',
                content: [{ type: 'text', text: `Prompt ${index}` }]
            }]
        }));
        await projection.history({ id: 'thread', turns });
        projection.resetAfterHubReconnect();
        await projection.history({ id: 'thread', turns });
        expect(updates).toHaveLength(1);

        metadata = updates[0]!({ ...metadata, conversationHistoryTurns: { imported: 'other-thread' } });
        expect(Object.keys(metadata.conversationHistoryTurns ?? {})).toHaveLength(1_001);
        expect(metadata.conversationHistoryTurns?.['prompt-999']).toBe('turn-999');
        expect(metadata.conversationHistoryTurns?.imported).toBe('other-thread');
        expect(Object.keys(metadata.conversationHistoryPoints ?? {})).toHaveLength(1_000);
        expect(updates[0]!(metadata)).toBe(metadata);

        projection.resetAfterHubReconnect();
        await projection.history({ id: 'thread', turns });
        expect(updates).toHaveLength(1);
        expect(sendUserMessage).toHaveBeenCalledWith('Prompt 999', undefined, 'prompt-999');
    });

    it('queues emitted fork points immediately during replay when a later item stalls, then coalesces the rest', async () => {
        let metadata: Metadata = { path: '/tmp', host: 'fixture' };
        const updates: Array<(current: Metadata) => Metadata> = [];
        const sentUsers = new Set<string>();
        let releaseSecond!: () => void;
        const secondCommitted = new Promise<void>(resolve => { releaseSecond = resolve; });
        const committed = vi.fn(async (id: string) => {
            if (id === 'u-2') await secondCommitted;
        });

        const projection = new SharedCodexProjection({
            getMetadata: () => metadata,
            updateMetadata: (update: (current: Metadata) => Metadata) => updates.push(update),
            sendUserMessage: (_text: string, _meta?: unknown, localId?: string) => {
                if (localId) sentUsers.add(localId);
            }
        } as unknown as ApiSessionClient, 'thread', committed);

        const turns = [
            { id: 'turn-1', status: 'completed', items: [{ id: 'i1', clientId: 'u-1', type: 'userMessage', content: [{ type: 'text', text: 'First' }] }] },
            { id: 'turn-2', status: 'completed', items: [{ id: 'i2', clientId: 'u-2', type: 'userMessage', content: [{ type: 'text', text: 'Second' }] }] },
            { id: 'turn-3', status: 'completed', items: [{ id: 'i3', clientId: 'u-3', type: 'userMessage', content: [{ type: 'text', text: 'Third' }] }] }
        ];

        const replayPromise = projection.history({ id: 'thread', turns });
        await vi.waitFor(() => expect(committed).toHaveBeenCalledWith('u-2', expect.anything(), undefined));
        expect([...sentUsers]).toEqual(['u-1']);
        expect(updates).toHaveLength(1);

        metadata = updates[0]!(metadata);
        expect(metadata.conversationHistoryTurns).toEqual({ 'u-1': 'turn-1' });
        expect(metadata.conversationHistoryPoints).toEqual({ 'u-1': true });

        releaseSecond();
        await replayPromise;
        expect([...sentUsers]).toEqual(['u-1', 'u-2', 'u-3']);
        expect(updates).toHaveLength(2);

        metadata = updates[1]!(metadata);
        expect(metadata.conversationHistoryTurns).toEqual({ 'u-1': 'turn-1', 'u-2': 'turn-2', 'u-3': 'turn-3' });
        expect(metadata.conversationHistoryPoints).toEqual({ 'u-1': true, 'u-2': true, 'u-3': true });

        projection.resetAfterHubReconnect();
        await projection.history({ id: 'thread', turns });
        expect(updates).toHaveLength(2);
    });

    it('does not publish cached history metadata on codexLegacyTurns early return', async () => {
        let metadata: Metadata = {
            path: '/tmp', host: 'fixture',
            conversationHistoryTurns: { seeded: 'seed-turn' },
            conversationHistoryPoints: { seeded: true }
        };
        const updateMetadata = vi.fn();
        const sendAgentMessage = vi.fn();
        const projection = new SharedCodexProjection({
            getMetadata: () => metadata,
            updateMetadata,
            sendUserMessage: vi.fn(),
            sendAgentMessage
        } as unknown as ApiSessionClient, 'thread', async () => []);

        metadata = { path: '/tmp', host: 'fixture', codexLegacyTurns: {} };
        await projection.history({ id: 'thread', turns: [{ id: 'old', status: 'completed', items: [{ id: 'a', type: 'agentMessage', text: 'old' }] }] });
        expect(sendAgentMessage).not.toHaveBeenCalled();
        expect(updateMetadata).not.toHaveBeenCalled();
    });

    it('publishes media under the originating session after a second session starts', async () => {
        const directory = await mkdtemp(join(tmpdir(), 'shared-media-scope-'));
        const oldToken = configuration.cliApiToken;
        const oldCacheDir = process.env.HAPI_GENERATED_MEDIA_CACHE_DIR;
        try {
            process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = directory;
            configuration._setCliApiToken('shared-projection-test');
            resetGeneratedMediaSessionForTesting();
            setGeneratedMediaSession('first-session');
            const { send, session } = imageHub('first-session');
            const projection = new SharedCodexProjection(session, 'thread', async () => {});
            setGeneratedMediaSession('second-session');
            const path = join(directory, 'image.png');
            await writeFile(path, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
            await projection.notification('item/completed', {
                threadId: 'thread', turnId: 'turn',
                item: { type: 'imageView', id: 'view-1', path }
            });
            const imageId = send.mock.calls[0]?.[0]?.imageId;
            expect(imageId).toBeTruthy();
            expect(await resolveGeneratedImage(imageId, 'first-session')).not.toBeNull();
            expect(await resolveGeneratedImage(imageId, 'second-session')).toBeNull();
        } finally {
            clearGeneratedImages();
            await flushGeneratedImageDiskWritesForTesting();
            resetGeneratedMediaSessionForTesting();
            configuration._setCliApiToken(oldToken);
            if (oldCacheDir === undefined) delete process.env.HAPI_GENERATED_MEDIA_CACHE_DIR;
            else process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = oldCacheDir;
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('emits legacyGeneratedImageId when replay recovers a pre-PR Codex image under a content-addressed ID', async () => {
        const directory = await mkdtemp(join(tmpdir(), 'shared-media-upgrade-'));
        const oldToken = configuration.cliApiToken;
        const oldCacheDir = process.env.HAPI_GENERATED_MEDIA_CACHE_DIR;
        try {
            process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = directory;
            configuration._setCliApiToken('shared-projection-upgrade-test');
            resetGeneratedMediaSessionForTesting();
            setGeneratedMediaSession('upgrade-session');
            const originalBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
            const changedBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9, 9]);
            const path = join(directory, 'shot.png');
            await writeFile(path, originalBytes);

            const { rows, send, session } = imageHub('upgrade-session');
            const projection = new SharedCodexProjection(session, 'thread-1', async () => {});
            const item = { type: 'imageView', id: 'view-legacy', path };
            const rowId = 'codex:thread-1:turn-1:view-legacy:viewed_image';
            rows.set(rowId, createHash('sha256').update('thread-1:turn-1:view-legacy:viewed_image').digest('hex'));
            await projection.history({ turns: [{ id: 'turn-1', status: 'completed', items: [item] }] });

            const key = 'turn-1:view-legacy:viewed_image';
            const legacyId = createHash('sha256').update(`thread-1:${key}`).digest('hex');
            const expectedContentId = createHash('sha256').update(legacyId).update(originalBytes).digest('hex');
            expect(send).toHaveBeenCalledOnce();
            expect(send.mock.calls[0]?.[0]).toMatchObject({ type: 'generated-image', imageId: expectedContentId });
            expect(send.mock.calls[0]?.[1]).toBe('codex:thread-1:turn-1:view-legacy:viewed_image');
            expect(send.mock.calls[0]?.[2]).toEqual({ legacyGeneratedImageId: legacyId });
            expect(await resolveGeneratedImage(legacyId, 'upgrade-session')).toBeNull();
            expect((await resolveGeneratedImage(expectedContentId, 'upgrade-session'))?.content).toEqual(originalBytes);

            expect(rows.get(rowId)).toBe(expectedContentId);

            // Cache loss plus an edited source: the hub keeps its ID, so nothing new is admitted.
            await flushGeneratedImageDiskWritesForTesting();
            clearGeneratedImages();
            await writeFile(path, changedBytes);
            projection.reset();
            send.mockClear();
            await projection.history({ turns: [{ id: 'turn-1', status: 'completed', items: [item] }] });
            const changedContentId = createHash('sha256').update(legacyId).update(changedBytes).digest('hex');
            expect(send).not.toHaveBeenCalled();
            expect(await resolveGeneratedImage(changedContentId, 'upgrade-session')).toBeNull();

            // The original bytes can still be restored under the published ID.
            await writeFile(path, originalBytes);
            await projection.history({ turns: [{ id: 'turn-1', status: 'completed', items: [item] }] });
            expect(send.mock.calls[0]?.[0]).toMatchObject({ imageId: expectedContentId });
            expect((await resolveGeneratedImage(expectedContentId, 'upgrade-session'))?.content).toEqual(originalBytes);
        } finally {
            clearGeneratedImages();
            await flushGeneratedImageDiskWritesForTesting();
            resetGeneratedMediaSessionForTesting();
            configuration._setCliApiToken(oldToken);
            if (oldCacheDir === undefined) delete process.env.HAPI_GENERATED_MEDIA_CACHE_DIR;
            else process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = oldCacheDir;
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('never evicts other snapshots to restore a published image, but does for a new one', async () => {
        const directory = await mkdtemp(join(tmpdir(), 'shared-media-full-'));
        const oldToken = configuration.cliApiToken;
        const oldCacheDir = process.env.HAPI_GENERATED_MEDIA_CACHE_DIR;
        try {
            process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = directory;
            configuration._setCliApiToken('shared-projection-full-test');
            resetGeneratedMediaSessionForTesting();
            setGeneratedMediaSession('full-session');
            const cache = join(directory, 'generated-media');
            await mkdir(cache);
            const others = Array.from({ length: 200 }, (_, index) => `${index.toString(16).padStart(64, '0')}.bin`);
            await Promise.all(others.map(name => writeFile(join(cache, name), 'x')));
            const snapshots = async () => (await readdir(cache)).filter(name => name.endsWith('.bin')).sort();

            const path = join(directory, 'shot.png');
            const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
            await writeFile(path, bytes);
            const { rows, send, session } = imageHub('full-session');
            const projection = new SharedCodexProjection(session, 'thread', async () => {});
            const legacyId = createHash('sha256').update('thread:turn-1:view-old:viewed_image').digest('hex');
            const publishedId = createHash('sha256').update(legacyId).update(bytes).digest('hex');
            rows.set('codex:thread:turn-1:view-old:viewed_image', publishedId);
            const replay = { turns: [{ id: 'turn-1', status: 'completed', items: [{ type: 'imageView', id: 'view-old', path }] }] };

            await projection.history(replay);
            await flushGeneratedImageDiskWritesForTesting();
            expect(await snapshots()).toEqual(others);
            expect((await resolveGeneratedImage(publishedId, 'full-session'))?.content).toEqual(bytes);

            // The hub does not answer and the source changed: still nothing is evicted.
            await writeFile(path, Buffer.concat([bytes, bytes]));
            const lookup = vi.spyOn(session, 'getStoredGeneratedImageId').mockResolvedValue(undefined);
            resetGeneratedImageMemoryCacheForTesting();
            projection.reset();
            await projection.history(replay);
            await flushGeneratedImageDiskWritesForTesting();
            expect(await snapshots()).toEqual(others);
            lookup.mockRestore();

            send.mockClear();
            await projection.notification('item/completed', {
                threadId: 'thread', turnId: 'turn-2', item: { type: 'imageView', id: 'view-new', path }
            });
            await flushGeneratedImageDiskWritesForTesting();
            resetGeneratedImageMemoryCacheForTesting();
            expect(await resolveGeneratedImage(send.mock.calls[0]?.[0].imageId, 'full-session')).not.toBeNull();
            expect(await snapshots()).toHaveLength(200);
        } finally {
            clearGeneratedImages();
            await flushGeneratedImageDiskWritesForTesting();
            resetGeneratedMediaSessionForTesting();
            configuration._setCliApiToken(oldToken);
            if (oldCacheDir === undefined) delete process.env.HAPI_GENERATED_MEDIA_CACHE_DIR;
            else process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = oldCacheDir;
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('does not repeat hub lookups or cache scans for already-published images deferred by a full cache', async () => {
        const directory = await mkdtemp(join(tmpdir(), 'shared-media-full-repeat-'));
        const oldToken = configuration.cliApiToken;
        const oldCacheDir = process.env.HAPI_GENERATED_MEDIA_CACHE_DIR;
        try {
            process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = directory;
            configuration._setCliApiToken('shared-projection-full-repeat-test');
            resetGeneratedMediaSessionForTesting();
            setGeneratedMediaSession('full-repeat-session');
            const cache = join(directory, 'generated-media');
            await mkdir(cache);
            const others = Array.from({ length: 200 }, (_, index) => `${index.toString(16).padStart(64, '0')}.bin`);
            await Promise.all(others.map(name => writeFile(join(cache, name), 'x')));

            const path = join(directory, 'shot.png');
            const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]);
            await writeFile(path, bytes);
            const { rows, send, session } = imageHub('full-repeat-session');
            const lookup = vi.spyOn(session, 'getStoredGeneratedImageId');
            const projection = new SharedCodexProjection(session, 'thread', async () => {});
            const legacyId = createHash('sha256').update('thread:turn-1:view-old:viewed_image').digest('hex');
            const publishedId = createHash('sha256').update(legacyId).update(bytes).digest('hex');
            rows.set('codex:thread:turn-1:view-old:viewed_image', publishedId);
            const replay = { turns: [{ id: 'turn-1', status: 'completed', items: [{ type: 'imageView', id: 'view-old', path }] }] };

            await projection.history(replay);
            await flushGeneratedImageDiskWritesForTesting();
            expect(send).toHaveBeenCalledOnce();
            expect(lookup).toHaveBeenCalledTimes(1);

            // Repeated refreshes on the same projection must skip the already-published image completely.
            await projection.history(replay);
            await projection.history(replay);
            expect(send).toHaveBeenCalledOnce();
            expect(lookup).toHaveBeenCalledTimes(1);
        } finally {
            clearGeneratedImages();
            await flushGeneratedImageDiskWritesForTesting();
            resetGeneratedMediaSessionForTesting();
            configuration._setCliApiToken(oldToken);
            if (oldCacheDir === undefined) delete process.env.HAPI_GENERATED_MEDIA_CACHE_DIR;
            else process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = oldCacheDir;
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('prefetches historical image IDs with bounded concurrency instead of serial round trips', async () => {
        const directory = await mkdtemp(join(tmpdir(), 'shared-media-prefetch-'));
        const oldToken = configuration.cliApiToken;
        const oldCacheDir = process.env.HAPI_GENERATED_MEDIA_CACHE_DIR;
        try {
            process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = directory;
            configuration._setCliApiToken('shared-projection-prefetch-test');
            resetGeneratedMediaSessionForTesting();
            setGeneratedMediaSession('prefetch-session');
            const path = join(directory, 'shot.png');
            const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 8]);
            await writeFile(path, bytes);

            let inFlight = 0;
            let maxInFlight = 0;
            const lookupCalls = new Set<string>();
            const send = vi.fn();
            const session = {
                sessionId: 'prefetch-session',
                getMetadata: () => ({}),
                sendAgentMessage: send,
                getStoredGeneratedImageId: vi.fn(async (localId: string) => {
                    lookupCalls.add(localId);
                    inFlight += 1;
                    maxInFlight = Math.max(maxInFlight, inFlight);
                    await new Promise(resolve => setTimeout(resolve, 25));
                    inFlight -= 1;
                    return null;
                }),
            } as unknown as ApiSessionClient;
            const turns = Array.from({ length: 32 }, (_, index) => ({
                id: `turn-${index}`,
                status: 'completed',
                items: [{ type: 'imageView', id: `view-${index}`, path }],
            }));

            const startedAt = Date.now();
            await new SharedCodexProjection(session, 'thread-prefetch', async () => {}).history({ turns });
            const elapsedMs = Date.now() - startedAt;

            expect(lookupCalls.size).toBe(32);
            expect(session.getStoredGeneratedImageId).toHaveBeenCalledTimes(32);
            expect(maxInFlight).toBeGreaterThan(1);
            expect(maxInFlight).toBeLessThanOrEqual(16);
            // Serial execution would take >= 800ms (32 * 25ms); bounded batching finishes much faster.
            expect(elapsedMs).toBeLessThan(600);
            expect(send).toHaveBeenCalledTimes(32);
        } finally {
            clearGeneratedImages();
            await flushGeneratedImageDiskWritesForTesting();
            resetGeneratedMediaSessionForTesting();
            configuration._setCliApiToken(oldToken);
            if (oldCacheDir === undefined) delete process.env.HAPI_GENERATED_MEDIA_CACHE_DIR;
            else process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = oldCacheDir;
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('withholds legacyGeneratedImageId until the snapshot is persisted to disk', async () => {
        const directory = await mkdtemp(join(tmpdir(), 'shared-media-persist-'));
        const oldToken = configuration.cliApiToken;
        const oldCacheDir = process.env.HAPI_GENERATED_MEDIA_CACHE_DIR;
        const blockedCacheFile = join(directory, 'blocked-cache');
        const workingCacheDir = join(directory, 'working-cache');
        try {
            configuration._setCliApiToken('shared-projection-persist-test');
            resetGeneratedMediaSessionForTesting();
            setGeneratedMediaSession('persist-session');
            const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 4, 5, 6]);
            const path = join(directory, 'shot.png');
            await writeFile(path, pngBytes);
            await writeFile(blockedCacheFile, 'not-a-directory');

            const { send, session } = imageHub('persist-session');
            const projection = new SharedCodexProjection(session, 'thread-persist', async () => {});
            const item = { type: 'imageView', id: 'view-persist', path };
            const key = 'turn-1:view-persist:viewed_image';
            const legacyId = createHash('sha256').update(`thread-persist:${key}`).digest('hex');
            const expectedContentId = createHash('sha256').update(legacyId).update(pngBytes).digest('hex');

            // First replay fails to persist to disk: must NOT emit legacyGeneratedImageId.
            process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = blockedCacheFile;
            await projection.history({ turns: [{ id: 'turn-1', status: 'completed', items: [item] }] });
            expect(send).toHaveBeenCalledOnce();
            expect(send.mock.calls[0]?.[0]).toMatchObject({ type: 'generated-image', imageId: expectedContentId });
            expect(send.mock.calls[0]?.[2]).toBeUndefined();

            // After disk persistence recovers, replay persists the snapshot and emits migration.
            process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = workingCacheDir;
            projection.reset();
            send.mockClear();
            await projection.history({ turns: [{ id: 'turn-1', status: 'completed', items: [item] }] });
            expect(send).toHaveBeenCalledOnce();
            expect(send.mock.calls[0]?.[0]).toMatchObject({ type: 'generated-image', imageId: expectedContentId });
            expect(send.mock.calls[0]?.[2]).toEqual({ legacyGeneratedImageId: legacyId });
            resetGeneratedImageMemoryCacheForTesting();
            expect((await resolveGeneratedImage(expectedContentId, 'persist-session'))?.content).toEqual(pngBytes);
        } finally {
            clearGeneratedImages();
            await flushGeneratedImageDiskWritesForTesting();
            resetGeneratedMediaSessionForTesting();
            configuration._setCliApiToken(oldToken);
            if (oldCacheDir === undefined) delete process.env.HAPI_GENERATED_MEDIA_CACHE_DIR;
            else process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = oldCacheDir;
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('reuses the originally published snapshot across repeated replays in-process and after restart', async () => {
        const directory = await mkdtemp(join(tmpdir(), 'shared-media-replay-pin-'));
        const oldToken = configuration.cliApiToken;
        const oldCacheDir = process.env.HAPI_GENERATED_MEDIA_CACHE_DIR;
        try {
            process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = directory;
            configuration._setCliApiToken('shared-projection-replay-pin-test');
            resetGeneratedMediaSessionForTesting();
            setGeneratedMediaSession('replay-pin-session');
            const originalBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 10, 20, 30]);
            const path = join(directory, 'live.png');
            await writeFile(path, originalBytes);

            const { rows, send, session } = imageHub('replay-pin-session');
            const projection = new SharedCodexProjection(session, 'thread-pin', async () => {});
            const item = { type: 'imageView', id: 'view-pin', path };
            const key = 'turn-1:view-pin:viewed_image';
            const legacyId = createHash('sha256').update(`thread-pin:${key}`).digest('hex');
            const originalId = createHash('sha256').update(legacyId).update(originalBytes).digest('hex');

            await projection.history({ turns: [{ id: 'turn-1', status: 'completed', items: [item] }] });
            expect(send).toHaveBeenCalledOnce();
            expect(send.mock.calls[0]?.[0]).toMatchObject({ type: 'generated-image', imageId: originalId });

            // Same process: repeated source rewrites + history() replays must not touch cache or emit new snapshots.
            const createdVersions: string[] = [];
            for (let i = 1; i <= 3; i++) {
                const updated = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 100 + i]);
                createdVersions.push(createHash('sha256').update(legacyId).update(updated).digest('hex'));
                await writeFile(path, updated);
                await projection.history({ turns: [{ id: 'turn-1', status: 'completed', items: [item] }] });
            }
            expect(send).toHaveBeenCalledOnce();
            for (const versionId of createdVersions) {
                expect(await resolveGeneratedImage(versionId, 'replay-pin-session')).toBeNull();
            }

            // Simulate process restart (empty memory cache + brand new projection) with rewritten source file.
            await flushGeneratedImageDiskWritesForTesting();
            resetGeneratedImageMemoryCacheForTesting();
            const { send: restartedSend, session: restartedSession } = imageHub('replay-pin-session', rows);
            const restartedProjection = new SharedCodexProjection(restartedSession, 'thread-pin', async () => {});
            for (let i = 10; i <= 12; i++) {
                const updated = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 100 + i]);
                createdVersions.push(createHash('sha256').update(legacyId).update(updated).digest('hex'));
                await writeFile(path, updated);
                await restartedProjection.history({ turns: [{ id: 'turn-1', status: 'completed', items: [item] }] });
            }
            expect(restartedSend).toHaveBeenCalledOnce();
            expect(restartedSend.mock.calls[0]?.[0]).toMatchObject({ type: 'generated-image', imageId: originalId });
            expect(restartedSend.mock.calls[0]?.[2]).toEqual({ legacyGeneratedImageId: legacyId });
            for (const versionId of createdVersions) {
                expect(await resolveGeneratedImage(versionId, 'replay-pin-session')).toBeNull();
            }
            expect((await resolveGeneratedImage(originalId, 'replay-pin-session'))?.content).toEqual(originalBytes);
        } finally {
            clearGeneratedImages();
            await flushGeneratedImageDiskWritesForTesting();
            resetGeneratedMediaSessionForTesting();
            configuration._setCliApiToken(oldToken);
            if (oldCacheDir === undefined) delete process.env.HAPI_GENERATED_MEDIA_CACHE_DIR;
            else process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = oldCacheDir;
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('restores an evicted published snapshot only from bytes that still produce its ID', async () => {
        const directory = await mkdtemp(join(tmpdir(), 'shared-media-evicted-'));
        const oldToken = configuration.cliApiToken;
        const oldCacheDir = process.env.HAPI_GENERATED_MEDIA_CACHE_DIR;
        try {
            process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = directory;
            configuration._setCliApiToken('shared-projection-evicted-test');
            resetGeneratedMediaSessionForTesting();
            setGeneratedMediaSession('evicted-session');
            const originalBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
            const path = join(directory, 'shot.png');
            await writeFile(path, originalBytes);
            const { send, session } = imageHub('evicted-session');
            const history = { turns: [{ id: 'turn-1', status: 'completed', items: [{ type: 'imageView', id: 'view-1', path }] }] };
            const cacheDir = join(directory, 'generated-media');
            const snapshots = async () => (await readdir(cacheDir)).filter(name => name.endsWith('.bin'));

            await new SharedCodexProjection(session, 'thread', async () => {}).history(history);
            const imageId = send.mock.calls[0]?.[0]?.imageId;
            const published = await snapshots();
            expect(published).toHaveLength(1);

            // Disk pruning evicts the snapshot; the CLI then restarts.
            for (const name of await readdir(cacheDir)) {
                if (/\.(?:bin|json)$/.test(name)) await rm(join(cacheDir, name));
            }
            resetGeneratedImageMemoryCacheForTesting();
            await writeFile(path, Buffer.concat([originalBytes, Buffer.from([2])]));
            send.mockClear();
            const restarted = new SharedCodexProjection(session, 'thread', async () => {});
            await restarted.history(history);
            await flushGeneratedImageDiskWritesForTesting();
            expect(await snapshots()).toEqual([]);
            expect(send).not.toHaveBeenCalled();

            await writeFile(path, originalBytes);
            await restarted.history(history);
            await flushGeneratedImageDiskWritesForTesting();
            expect(await snapshots()).toEqual(published);
            expect(send).toHaveBeenCalledOnce();
            expect(send.mock.calls[0]?.[0]).toMatchObject({ imageId });
        } finally {
            clearGeneratedImages();
            await flushGeneratedImageDiskWritesForTesting();
            resetGeneratedMediaSessionForTesting();
            configuration._setCliApiToken(oldToken);
            if (oldCacheDir === undefined) delete process.env.HAPI_GENERATED_MEDIA_CACHE_DIR;
            else process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = oldCacheDir;
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('retries a failed legacy migration on an ordinary refresh without a reset', async () => {
        const directory = await mkdtemp(join(tmpdir(), 'shared-media-retry-'));
        const oldToken = configuration.cliApiToken;
        const oldCacheDir = process.env.HAPI_GENERATED_MEDIA_CACHE_DIR;
        try {
            configuration._setCliApiToken('shared-projection-retry-test');
            resetGeneratedMediaSessionForTesting();
            setGeneratedMediaSession('retry-session');
            const path = join(directory, 'shot.png');
            const blocked = join(directory, 'blocked');
            await writeFile(path, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]));
            await writeFile(blocked, 'not-a-directory');
            const { rows, send, session } = imageHub('retry-session');
            const rowId = 'codex:thread:turn-1:view-1:viewed_image';
            const legacyId = createHash('sha256').update('thread:turn-1:view-1:viewed_image').digest('hex');
            rows.set(rowId, legacyId);
            const projection = new SharedCodexProjection(session, 'thread', async () => {});
            const history = { turns: [{ id: 'turn-1', status: 'completed', items: [{ type: 'imageView', id: 'view-1', path }] }] };

            process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = blocked;
            await projection.history(history);
            await projection.history(history);
            expect(send).toHaveBeenCalledOnce();
            expect(send.mock.calls[0]?.[2]).toBeUndefined();

            // The retry uses the published bytes even though the source is gone.
            await rm(path);
            process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = join(directory, 'working');
            await projection.history(history);
            expect(send).toHaveBeenCalledTimes(2);
            expect(send.mock.calls[1]?.[0]).toEqual(send.mock.calls[0]?.[0]);
            expect(send.mock.calls[1]?.[1]).toBe(send.mock.calls[0]?.[1]);
            expect(send.mock.calls[1]?.[2]).toEqual({ legacyGeneratedImageId: legacyId });
            expect(rows.get(rowId)).toBe(send.mock.calls[0]?.[0]?.imageId);
            resetGeneratedImageMemoryCacheForTesting();
            expect(await resolveGeneratedImage(send.mock.calls[1]?.[0]?.imageId, 'retry-session')).not.toBeNull();

            await projection.history(history);
            expect(send).toHaveBeenCalledTimes(2);
        } finally {
            clearGeneratedImages();
            await flushGeneratedImageDiskWritesForTesting();
            resetGeneratedMediaSessionForTesting();
            configuration._setCliApiToken(oldToken);
            if (oldCacheDir === undefined) delete process.env.HAPI_GENERATED_MEDIA_CACHE_DIR;
            else process.env.HAPI_GENERATED_MEDIA_CACHE_DIR = oldCacheDir;
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('replays nothing for a legacy row until its turns are captured (#2086)', async () => {
        let metadata: Record<string, unknown> = { codexLegacyTurns: {} };
        const user = vi.fn();
        const session = { getMetadata: () => metadata, updateMetadata: vi.fn(), sendUserMessage: vi.fn(),
            sendAgentMessage: user } as unknown as ApiSessionClient;
        const root = new SharedCodexProjection(session, 'thread', async () => []);
        const child = new SharedCodexProjection(session, 'child', async () => [], 'thread');
        const userTurn = (id: string, text: string) => ({ id, status: 'completed', items: [{ id: `${id}-answer`, type: 'agentMessage', text }] });
        await root.history({ id: 'thread', turns: [userTurn('old', 'old')] });
        await child.history({ id: 'child', turns: [userTurn('child-old', 'child old')] });
        expect(user).not.toHaveBeenCalled();

        metadata = { codexLegacyTurns: { thread: ['old'], child: ['child-old'] } };
        await root.history({ id: 'thread', turns: [userTurn('old', 'old'), userTurn('new', 'new')] });
        expect(user.mock.calls.map(([body]) => body.message)).toEqual(['new']);

        // Captured legacy child turns must not emit traces or agent-run lifecycle updates.
        user.mockClear();
        await child.history({ id: 'child', turns: [userTurn('child-old', 'child old')] });
        expect(user).not.toHaveBeenCalled();

        // A post-resume child turn still replays both its trace and its lifecycle status.
        await child.history({ id: 'child', turns: [userTurn('child-old', 'child old'), userTurn('child-new', 'child new')] });
        expect(user.mock.calls.map(([body]) => body)).toEqual([
            expect.objectContaining({ type: 'agent-run-trace', message: expect.objectContaining({ type: 'message', message: 'child new' }) }),
            expect.objectContaining({ type: 'agent-run-update', agentId: 'child', agentTurnId: 'child-new', status: 'completed' }),
        ]);
    });

    it('projects accepted batch members under their original IDs and one native turn', async () => {
        let metadata: Record<string, unknown> = {};
        const user = vi.fn();
        const content = [{ type: 'text', text: 'A' }, { type: 'text', text: 'B' }];
        const aliases = [{ id: 'original-A', input: [content[0]] }, { id: 'original-B', input: [content[1]] }];
        const committed = vi.fn(async () => aliases);
        const session = {
            getMetadata: () => metadata,
            updateMetadata: (fn: (value: Record<string, unknown>) => Record<string, unknown>) => { metadata = fn(metadata); },
            sendUserMessage: user, sendAgentMessage: vi.fn()
        } as unknown as ApiSessionClient;
        const projection = new SharedCodexProjection(session, 'thread', committed);
        await projection.notification('item/completed', { threadId: 'thread', turnId: 'turn',
            item: { id: 'item', type: 'userMessage', clientId: 'native-batch', content } });
        expect(committed).toHaveBeenCalledWith('native-batch', content, undefined);
        expect(user.mock.calls).toEqual([['A', undefined, 'original-A'], ['B', undefined, 'original-B']]);
        expect(metadata.conversationHistoryTurns).toEqual({ 'original-A': 'turn', 'original-B': 'turn' });
        expect(metadata.conversationHistoryPoints).toEqual({ 'original-A': true });
    });

    it('does not echo or create history points for an unproven batch version', async () => {
        const user = vi.fn(); const update = vi.fn();
        const session = { getMetadata: () => ({}), updateMetadata: update, sendUserMessage: user,
            sendAgentMessage: vi.fn() } as unknown as ApiSessionClient;
        const projection = new SharedCodexProjection(session, 'thread', async () => []);
        await projection.notification('item/completed', { threadId: 'thread', turnId: 'turn',
            item: { id: 'item', type: 'userMessage', clientId: 'native-batch', content: [{ type: 'text', text: 'unconfirmed' }] } });
        expect(user).not.toHaveBeenCalled();
        expect(update).not.toHaveBeenCalled();
        expect(projection.turnFor('native-batch')).toBeUndefined();
    });

    it('keeps batch aliases and a failed native command consistent through history replay', async () => {
        let metadata: Record<string, unknown> = {};
        const user = vi.fn(); const agent = vi.fn();
        const input = [{ type: 'text', text: 'first' }, { type: 'text', text: 'second' }];
        const committed = vi.fn(async () => [{ id: 'first-id', input: [input[0]] }, { id: 'second-id', input: [input[1]] }]);
        const session = {
            getMetadata: () => metadata,
            updateMetadata: (fn: (value: Record<string, unknown>) => Record<string, unknown>) => { metadata = fn(metadata); },
            sendUserMessage: user, sendAgentMessage: agent
        } as unknown as ApiSessionClient;
        const projection = new SharedCodexProjection(session, 'thread', committed);
        const items = [
            { id: 'batch-item', type: 'userMessage', clientId: 'native-batch', content: input },
            { id: 'stopped-command', type: 'commandExecution', command: 'sleep 100', status: 'cancelled', exitCode: -1 }
        ];
        for (const item of items) {
            await projection.notification('item/started', { threadId: 'thread', turnId: 'turn', item });
            await projection.notification('item/completed', { threadId: 'thread', turnId: 'turn', item });
        }
        const live = agent.mock.calls.slice();
        const assertProjection = () => {
            expect([...new Map(user.mock.calls.map(([text, , id]) => [id, text]))]).toEqual([['first-id', 'first'], ['second-id', 'second']]);
            expect(metadata.conversationHistoryTurns).toEqual({ 'first-id': 'turn', 'second-id': 'turn' });
            expect(metadata.conversationHistoryPoints).toEqual({ 'first-id': true });
            expect(agent.mock.calls.map(([body]) => body).filter(body => body.type === 'tool-call-result'))
                .toMatchObject([{ callId: 'stopped-command', is_error: true, output: { exit_code: -1 } }]);
        };
        assertProjection();
        projection.reset(); user.mockClear(); agent.mockClear();
        await projection.history({ turns: [{ id: 'turn', status: 'interrupted', items }] });
        assertProjection();
        expect(agent.mock.calls).toEqual(live);
    });

    it('displays async answers as readable user messages while preserving native IDs', async () => {
        const sendUserMessage = vi.fn(); const committed = vi.fn(async () => {});
        const observe = vi.fn();
        const session = { getMetadata: () => ({}), updateMetadata: vi.fn(), sendUserMessage } as unknown as ApiSessionClient;
        const projection = new SharedCodexProjection(session, 'thread', committed, undefined, undefined, observe);
        const text = `<send_user_message_question_reply>\n${JSON.stringify([{
            questionItemId: '["request_user_input_async","call_async",0]', question: 'Which client?', answer: 'Web'
        }])}\n</send_user_message_question_reply>`;
        const item = { type: 'userMessage', id: 'native-answer', clientId: 'client-answer', content: [{ type: 'text', text }] };
        await projection.notification('item/completed', { threadId: 'thread', turnId: 'turn', item });
        expect(observe).toHaveBeenCalledWith('thread', item);
        expect(committed).toHaveBeenCalledWith('client-answer', item.content, undefined);
        expect(sendUserMessage).toHaveBeenCalledWith('Which client?\nWeb', undefined, 'client-answer');
    });
    it('displays async answers per original batch member and retains the first fork boundary', async () => {
        let metadata: Record<string, unknown> = {};
        const user = vi.fn();
        const text = `<send_user_message_question_reply>\n${JSON.stringify([{
            questionItemId: '["request_user_input_async","call_async",0]', question: 'Which client?', answer: 'Web'
        }])}\n</send_user_message_question_reply>`;
        const content = [{ type: 'text', text }, { type: 'text', text: 'Ordinary follow-up' }];
        const aliases = [{ id: 'answer-original', input: [content[0]] }, { id: 'followup-original', input: [content[1]] }];
        const committed = vi.fn(async () => aliases); const observe = vi.fn();
        const session = { getMetadata: () => metadata,
            updateMetadata: (fn: (value: Record<string, unknown>) => Record<string, unknown>) => { metadata = fn(metadata); },
            sendUserMessage: user, sendAgentMessage: vi.fn() } as unknown as ApiSessionClient;
        const projection = new SharedCodexProjection(session, 'thread', committed, undefined, undefined, observe);
        const item = { id: 'native-answer', type: 'userMessage', clientId: 'native-batch', content };
        await projection.notification('item/completed', { threadId: 'thread', turnId: 'turn', item });
        expect(committed).toHaveBeenCalledWith('native-batch', content, undefined);
        expect(user.mock.calls).toEqual([['Which client?\nWeb', undefined, 'answer-original'], ['Ordinary follow-up', undefined, 'followup-original']]);
        expect(metadata.conversationHistoryTurns).toEqual({ 'answer-original': 'turn', 'followup-original': 'turn' });
        expect(metadata.conversationHistoryPoints).toEqual({ 'answer-original': true });
        expect(observe).toHaveBeenCalledWith('thread', item);
    });
    it.each([undefined, 'root'])('projects async questions as actionable cards, including active snapshots (parent: %s)', async parentThreadId => {
        const send = vi.fn();
        const observe = vi.fn();
        const session = { getMetadata: () => ({}), sendAgentMessage: send } as unknown as ApiSessionClient;
        const projection = new SharedCodexProjection(session, 'thread', async () => {}, parentThreadId, undefined, observe);
        const item = { type: 'agentMessage', id: 'call_async', delivery: 'async', phase: 'final_answer',
            text: 'Which client?\n- Web\n- Terminal', questions: [{ title: 'Which client?', options: ['Web', 'Terminal'] }] };
        await projection.notification('item/started', { threadId: 'thread', turnId: 'turn', item });
        expect(send).not.toHaveBeenCalled();
        await projection.notification('item/completed', { threadId: 'thread', turnId: 'turn', item });
        await projection.notification('item/completed', { threadId: 'thread', turnId: 'turn', item });
        expect(send).toHaveBeenCalledOnce();
        const question = asyncQuestionsForItem('thread', item)[0];
        const body = parentThreadId ? send.mock.calls[0][0].message : send.mock.calls[0][0];
        expect(body).toMatchObject({ type: 'tool-call', name: 'request_user_input', callId: question.id, input: question.input });
        expect(observe).toHaveBeenCalledWith('thread', item);
        const live = send.mock.calls.slice();
        projection.reset(); send.mockClear();
        await projection.history({ turns: [{ id: 'turn', status: 'inProgress', items: [item] }] });
        expect(send.mock.calls.filter(([body]) => body.type !== 'agent-run-update')).toEqual(live);
        if (parentThreadId) expect(send.mock.lastCall?.[0]).toMatchObject({ type: 'agent-run-update', status: 'running' });
        // Async notifications with no questions still render their ordinary text.
        await projection.notification('item/completed', { threadId: 'thread', turnId: 'turn',
            item: { ...item, id: 'update', text: 'Still working', questions: null } });
        expect(parentThreadId ? send.mock.lastCall![0].message : send.mock.lastCall![0]).toMatchObject({ type: 'message', message: 'Still working' });
    });
    it('projects viewed images as inline media tied to the view_image call', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'hapi-view-image-'));
        try {
            const path = join(dir, 'shot.png');
            await writeFile(path, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]));
            const { send, session } = imageHub('view-session');
            const projection = new SharedCodexProjection(session, 'thread', async () => {});
            const item = { id: 'exec-view', type: 'imageView', path };
            await projection.notification('item/started', { threadId: 'thread', turnId: 'turn', item });
            expect(send).not.toHaveBeenCalled();
            await projection.notification('item/completed', { threadId: 'thread', turnId: 'turn', item });
            expect(send).toHaveBeenCalledOnce();
            expect(send.mock.calls[0][0]).toMatchObject({
                type: 'generated-image', fileName: 'shot.png', mimeType: 'image/png',
                source: { ingress: 'tool_result', flavor: 'codex', toolName: 'view_image', toolCallId: 'exec-view' }
            });
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });
    it.each([undefined, 'root'])('projects command outcomes for live output and replay (parent: %s)', async parentThreadId => {
        const send = vi.fn();
        const session = { getMetadata: () => ({}), sendAgentMessage: send } as unknown as ApiSessionClient;
        const projection = new SharedCodexProjection(session, 'thread', async () => {}, parentThreadId);
        const items = [
            { id: 'failed', type: 'commandExecution', command: 'sleep 100', status: 'failed', exitCode: -1, durationMs: 2000 },
            { id: 'cancelled', type: 'commandExecution', command: 'sleep 100', status: 'cancelled' },
            { id: 'exit', type: 'commandExecution', command: 'exit 2', status: 'completed', exitCode: 2 },
            { id: 'ok', type: 'commandExecution', command: 'echo ok', status: 'completed', exitCode: 0 }
        ];
        for (const item of items) await projection.notification('item/completed', { threadId: 'thread', turnId: 'turn', item });
        const results = () => send.mock.calls.map(([body]) => parentThreadId ? body.message : body).filter(body => body?.type === 'tool-call-result');
        expect(results().map(body => body.is_error)).toEqual([true, true, true, false]);
        expect(results()[0].output).toMatchObject({ command: 'sleep 100', exit_code: -1, duration_ms: 2000 });
        projection.reset(); send.mockClear();
        await projection.history({ turns: [{ id: 'turn', status: 'completed', items }] });
        expect(results().map(body => body.is_error)).toEqual([true, true, true, false]);
    });
    it.each([undefined, 'root'])('publishes only final summaries in live output and history replay (parent: %s)', async parentThreadId => {
        const send = vi.fn();
        const session = { getMetadata: () => ({}), sendAgentMessage: send } as unknown as ApiSessionClient;
        const projection = new SharedCodexProjection(session, 'thread', async () => {}, parentThreadId);
        const footer = 'AGENT_NOTIFY_SUMMARY {"status":"done","summary":"Finished"}';
        const items = [
            { id: 'progress', type: 'agentMessage', phase: 'commentary', text: `Still working.\n${footer}` },
            { id: 'partial', type: 'agentMessage', phase: 'partial_answer', text: `More work.\n${footer}` },
            { id: 'footer-only', type: 'agentMessage', phase: 'commentary', text: footer },
            { id: 'final', type: 'agentMessage', phase: 'final_answer', text: `Finished.\n${footer}` }
        ];
        for (const item of items) {
            await projection.notification('item/completed', { threadId: 'thread', turnId: 'turn', item });
        }
        const live = send.mock.calls.slice();
        const bodies = live.map(([body]) => parentThreadId ? body.message : body);
        expect(bodies.map(body => body.message)).toEqual(['Still working.', 'More work.', `Finished.\n${footer}`]);
        expect(bodies.filter(body => extractNotifySummary(body.message))).toHaveLength(1);
        projection.reset(); send.mockClear();
        await projection.history({ turns: [{ id: 'turn', status: 'completed', items }] });
        expect(send.mock.calls.filter(([body]) => body.type !== 'agent-run-update')).toEqual(live);
    });

    it('keeps plan cards distinct across native turns and stable within each turn', async () => {
        const send = vi.fn();
        const session = { getMetadata: () => ({}), sendAgentMessage: send } as unknown as ApiSessionClient;
        const projection = new SharedCodexProjection(session, 'thread', async () => {});
        for (const turnId of ['first', 'second']) {
            for (const status of ['pending', 'completed']) {
                await projection.notification('turn/plan/updated', { threadId: 'thread', turnId,
                    plan: [{ step: 'work', status }] });
            }
        }
        for (const type of ['tool-call', 'tool-call-result']) {
            expect(send.mock.calls.map(([body]) => body).filter(body => body.type === type).map(body => body.callId)).toEqual([
                'codex-plan-state:first', 'codex-plan-state:first',
                'codex-plan-state:second', 'codex-plan-state:second'
            ]);
        }
    });

    it.each([undefined, 'root'])('persists proposals without approval and replays the same IDs (parent: %s)', async parentThreadId => {
        const send = vi.fn();
        const session = { getMetadata: () => ({}), sendAgentMessage: send } as unknown as ApiSessionClient;
        const projection = new SharedCodexProjection(session, 'thread', async () => {}, parentThreadId);
        const item = { id: 'plan', type: 'plan', text: '# Final plan' };
        const params = { threadId: 'thread', turnId: 'turn', item };
        await projection.notification('item/completed', { ...params, item: { id: 'before', type: 'agentMessage', text: 'Preface' } });
        await projection.notification('item/started', params);
        await projection.notification('item/plan/delta', { ...params, itemId: 'plan', delta: '# Provisional' });
        await projection.notification('item/completed', params);
        await projection.notification('item/completed', params);
        await projection.notification('item/completed', { ...params, item: { id: 'after', type: 'agentMessage', text: 'Postscript' } });
        expect(send).toHaveBeenCalledTimes(4);
        const bodies = send.mock.calls.map(([body]) => parentThreadId ? body.message : body);
        const callId = codexPlanProposalId('thread', 'turn', 'plan');
        expect(bodies).toEqual([
            expect.objectContaining({ type: 'message', message: 'Preface' }),
            expect.objectContaining({ type: 'tool-call', name: 'ExitPlanMode', callId, input: { plan: '# Final plan' } }),
            expect.objectContaining({ type: 'tool-call-result', callId, output: null }),
            expect.objectContaining({ type: 'message', message: 'Postscript' })
        ]);
        const original = send.mock.calls.slice(1, 3);
        projection.reset(); send.mockClear();
        await projection.history({ turns: [{ id: 'turn', status: 'completed', items: [item] }] });
        expect(send.mock.calls.filter(([body]) => body.type !== 'agent-run-update')).toEqual(original);
    });

    it('waits for final proposal content after an active snapshot', async () => {
        const send = vi.fn();
        const session = { getMetadata: () => ({}), sendAgentMessage: send } as unknown as ApiSessionClient;
        const projection = new SharedCodexProjection(session, 'thread', async () => {});
        await projection.history({ turns: [{ id: 'turn', status: 'inProgress', items: [{ id: 'plan', type: 'plan', text: 'partial' }] }] });
        expect(send).not.toHaveBeenCalled();
        await projection.notification('item/completed', { threadId: 'thread', turnId: 'turn', item: { id: 'plan', type: 'plan', text: 'final' } });
        expect(send.mock.calls[0][0]).toMatchObject({ input: { plan: 'final' } });
        expect(send.mock.calls[1][0]).toMatchObject({ output: null });
    });

    it.each([undefined, 'root'])('emits canonical error flags for tools (parent: %s)', async parentThreadId => {
        const send = vi.fn();
        const session = { getMetadata: () => ({}), sendAgentMessage: send } as unknown as ApiSessionClient;
        const projection = new SharedCodexProjection(session, 'thread', async () => {}, parentThreadId);
        for (const failed of [true, false]) {
            for (const type of ['mcpToolCall', 'collabAgentToolCall']) {
                const item = { id: `${type}-${failed}`, type, server: 'test', tool: 'spawnAgent',
                    status: failed ? 'failed' : 'completed', error: failed ? { message: 'failed' } : null,
                    result: { Ok: 'done' } };
                await projection.notification('item/completed', { threadId: 'thread', turnId: 'turn', item });
                const body = send.mock.lastCall?.[0];
                const result = parentThreadId ? body.message : body;
                expect(result).toMatchObject({ type: 'tool-call-result', is_error: failed });
                expect(result).not.toHaveProperty('isError');
            }
        }
    });
    it('keeps a preseeded fork title when inherited history replays a successful rename', async () => {
        const summary = { text: 'Fork: Source title', updatedAt: 123 };
        let metadata: { name?: string; summary?: typeof summary } = { summary };
        const session = {
            getMetadata: () => metadata,
            updateMetadata: (fn: (value: typeof metadata) => typeof metadata) => { metadata = fn(metadata) },
            sendAgentMessage: vi.fn()
        } as unknown as ApiSessionClient;
        const projection = new SharedCodexProjection(session, 'child', async () => {});

        await projection.history({
            id: 'child',
            turns: [{
                id: 'turn',
                status: 'completed',
                items: [{
                    id: 'rename', type: 'mcpToolCall', server: 'hapi', tool: 'change_title',
                    status: 'completed', arguments: { title: 'Source title' }, result: { Ok: { title: 'Source title' } }
                }]
            }]
        });

        expect(metadata).toEqual({ summary });
    });

    it('persists a live duration once and never times history snapshots', async () => {
        const send = vi.fn();
        const session = { getMetadata: () => ({}), sendAgentMessage: send } as unknown as ApiSessionClient;
        const projection = new SharedCodexProjection(session, 'thread', async () => {});
        await projection.history({ turns: [{ id: 'old', status: 'completed', items: [{ id: 'old-answer', type: 'agentMessage', text: 'history' }] }] });
        await projection.notification('turn/completed', { threadId: 'thread', turn: { id: 'old', status: 'completed' } }, undefined, 5000);
        await projection.history({ turns: [{ id: 'already-running', status: 'inProgress', items: [] }] });
        await projection.notification('turn/completed', { threadId: 'thread', turn: { id: 'already-running', status: 'completed' } }, undefined, 6000);
        expect(send.mock.calls.map(([body]) => body).filter(body => body.type === 'turn_duration')).toEqual([]);
        await projection.notification('turn/started', { threadId: 'thread', turn: { id: 'live' } }, undefined, 10_000);
        projection.reset();
        await projection.history({ turns: [{ id: 'live', status: 'inProgress', items: [] }] });
        await projection.notification('turn/completed', { threadId: 'thread', turn: { id: 'old', status: 'completed' } }, undefined, 15_000);
        await projection.notification('turn/completed', { threadId: 'thread', turn: { id: 'live', status: 'completed' } }, undefined, 49_426);
        await projection.notification('turn/completed', { threadId: 'thread', turn: { id: 'live', status: 'completed' } }, undefined, 50_000);
        expect(send.mock.calls.map(([body]) => body).filter(body => body.type === 'turn_duration')).toEqual([
            expect.objectContaining({ durationMs: 39_426, turn_id: 'live' })
        ]);
    });

    it('fills the live turn duration with generation time and round output tokens', async () => {
        const send = vi.fn();
        const session = { getMetadata: () => ({}), sendAgentMessage: send } as unknown as ApiSessionClient;
        const projection = new SharedCodexProjection(session, 'thread', async () => {});
        // Pre-round cumulative usage: the token baseline for the round.
        await projection.notification('thread/tokenUsage/updated', {
            threadId: 'thread', tokenUsage: { total: { output_tokens: 1_000 } }
        }, undefined, 500);
        await projection.notification('turn/started', { threadId: 'thread', turn: { id: 'turn' } }, undefined, 1_000);
        await projection.notification('item/started', {
            threadId: 'thread', turnId: 'turn', item: { id: 'cmd', type: 'commandExecution', command: 'ls', startedAtMs: 2_000 }
        }, undefined, 2_050);
        await projection.notification('thread/tokenUsage/updated', {
            threadId: 'thread', tokenUsage: { total: { output_tokens: 1_050 } }
        }, undefined, 3_000);
        await projection.notification('item/completed', {
            threadId: 'thread', turnId: 'turn', item: { id: 'cmd', type: 'commandExecution', status: 'completed', durationMs: 1_800, completedAtMs: 4_000 }
        }, undefined, 4_050);
        await projection.notification('turn/completed', { threadId: 'thread', turn: { id: 'turn', status: 'completed' } }, undefined, 5_000);

        const durations = send.mock.calls.map(([body]) => body).filter(body => body.type === 'turn_duration');
        // 4 s round, Codex-measured 1.8 s command: 2.2 s of generation for 50 tokens.
        expect(durations).toEqual([expect.objectContaining({
            turn_id: 'turn', durationMs: 4_000, generationMs: 2_200, generationOutputTokens: 50
        })]);
    });

    it('splits the turn at a steered message but not at its own prompt', async () => {
        const send = vi.fn();
        const session = { getMetadata: () => ({}), sendAgentMessage: send, sendUserMessage: vi.fn(), updateMetadata: vi.fn() } as unknown as ApiSessionClient;
        const projection = new SharedCodexProjection(session, 'thread', async () => {});
        const notify = (method: string, params: object, at: number) =>
            projection.notification(method, { threadId: 'thread', turnId: 'turn', ...params }, undefined, at);
        const message = (id: string) => ({ item: { id: `native-${id}`, type: 'userMessage', clientId: id, content: [{ type: 'text', text: id }] } });
        projection.seedFreshUsage();
        await notify('turn/started', { turn: { id: 'turn' } }, 1_000);
        await notify('item/started', message('prompt'), 1_100);
        await notify('thread/tokenUsage/updated', { tokenUsage: { total: { outputTokens: 40 } } }, 3_000);
        await notify('item/started', message('steer'), 4_000);
        await notify('item/completed', message('steer'), 4_100);
        await notify('thread/tokenUsage/updated', { tokenUsage: { total: { outputTokens: 100 } } }, 5_000);
        await notify('turn/completed', { turn: { id: 'turn', status: 'completed' } }, 6_000);

        const duration = send.mock.calls.map(([body]) => body).find(body => body.type === 'turn_duration');
        expect(duration.segments).toEqual([
            expect.objectContaining({ duration_ms: 3_000, output_tokens: 40 }),
            expect.objectContaining({ steer_local_id: 'steer', duration_ms: 2_000, output_tokens: 60 })
        ]);
    });

    it('does not split a turn at the queued messages its prompt was joined from', async () => {
        const send = vi.fn();
        const session = { getMetadata: () => ({}), sendAgentMessage: send, sendUserMessage: vi.fn(), updateMetadata: vi.fn() } as unknown as ApiSessionClient;
        const input = (text: string) => [{ type: 'text', text }];
        const projection = new SharedCodexProjection(session, 'thread', async () => [
            { id: 'first', input: input('first') }, { id: 'second', input: input('second') }
        ]);
        const notify = (method: string, params: object, at: number) =>
            projection.notification(method, { threadId: 'thread', turnId: 'turn', ...params }, undefined, at);
        const batch = { item: { id: 'native-batch', type: 'userMessage', clientId: 'batch', content: [...input('first'), ...input('second')] } };
        projection.seedFreshUsage();
        await notify('turn/started', { turn: { id: 'turn' } }, 1_000);
        await notify('item/started', batch, 1_100);
        await notify('item/completed', batch, 1_200);
        await notify('thread/tokenUsage/updated', { tokenUsage: { total: { outputTokens: 100 } } }, 5_000);
        await notify('turn/completed', { turn: { id: 'turn', status: 'completed' } }, 6_000);

        const duration = send.mock.calls.map(([body]) => body).find(body => body.type === 'turn_duration');
        expect(duration).toMatchObject({ generationOutputTokens: 100 });
        expect(duration).not.toHaveProperty('segments');
    });

    it('does not split a running turn at a steer it only finds in replayed history', async () => {
        const send = vi.fn();
        const session = { getMetadata: () => ({}), sendAgentMessage: send, sendUserMessage: vi.fn(), updateMetadata: vi.fn() } as unknown as ApiSessionClient;
        const projection = new SharedCodexProjection(session, 'thread', async () => {});
        const notify = (method: string, params: object, at: number) =>
            projection.notification(method, { threadId: 'thread', turnId: 'turn', ...params }, undefined, at);
        const item = (id: string) => ({ id: `native-${id}`, type: 'userMessage', clientId: id, content: [{ type: 'text', text: id }] });
        projection.seedFreshUsage();
        await notify('turn/started', { turn: { id: 'turn' } }, 1_000);
        await notify('item/started', { item: item('prompt') }, 1_100);
        await projection.history({ turns: [{ id: 'turn', status: 'inProgress', items: [item('prompt'), item('steer')] }] });
        await notify('thread/tokenUsage/updated', { tokenUsage: { total: { outputTokens: 100 } } }, 5_000);
        await notify('turn/completed', { turn: { id: 'turn', status: 'completed' } }, 6_000);

        const duration = send.mock.calls.map(([body]) => body).find(body => body.type === 'turn_duration');
        expect(duration).toMatchObject({ generationOutputTokens: 100 });
        expect(duration).not.toHaveProperty('segments');
    });

    it('emits a steered turn as segments without the pair when no usage baseline exists', async () => {
        const send = vi.fn();
        const session = { getMetadata: () => ({}), sendAgentMessage: send, sendUserMessage: vi.fn(), updateMetadata: vi.fn() } as unknown as ApiSessionClient;
        const projection = new SharedCodexProjection(session, 'thread', async () => {});
        const notify = (method: string, params: object, at: number) =>
            projection.notification(method, { threadId: 'thread', turnId: 'turn', ...params }, undefined, at);
        const message = (id: string) => ({ item: { id: `native-${id}`, type: 'userMessage', clientId: id, content: [{ type: 'text', text: id }] } });
        // A resumed thread: the first snapshot lands mid-turn, so no baseline.
        await notify('turn/started', { turn: { id: 'turn' } }, 1_000);
        await notify('item/started', message('prompt'), 1_100);
        await notify('thread/tokenUsage/updated', { tokenUsage: { total: { outputTokens: 500 } } }, 3_000);
        await notify('item/started', message('steer'), 4_000);
        await notify('thread/tokenUsage/updated', { tokenUsage: { total: { outputTokens: 550 } } }, 5_000);
        await notify('turn/completed', { turn: { id: 'turn', status: 'completed' } }, 6_000);

        const duration = send.mock.calls.map(([body]) => body).find(body => body.type === 'turn_duration');
        expect(duration).toMatchObject({ turn_id: 'turn', durationMs: 5_000 });
        expect(duration).not.toHaveProperty('generationMs');
        expect(duration).not.toHaveProperty('generationOutputTokens');
        expect(duration.segments).toEqual([
            { duration_ms: 3_000 },
            { steer_local_id: 'steer', duration_ms: 2_000, output_tokens: 50, generation_ms: 2_000, generation_output_tokens: 50 }
        ]);
    });

    it('omits the generation pair without a pre-turn usage baseline', async () => {
        const send = vi.fn();
        const session = { getMetadata: () => ({}), sendAgentMessage: send } as unknown as ApiSessionClient;
        const projection = new SharedCodexProjection(session, 'thread', async () => {});
        await projection.notification('turn/started', { threadId: 'thread', turn: { id: 'turn' } }, undefined, 1_000);
        await projection.notification('item/started', {
            threadId: 'thread', turnId: 'turn', item: { id: 'cmd', type: 'commandExecution', command: 'ls' }
        }, undefined, 1_100);
        await projection.notification('item/completed', {
            threadId: 'thread', turnId: 'turn', item: { id: 'cmd', type: 'commandExecution', status: 'completed' }
        }, undefined, 2_000);
        await projection.notification('turn/completed', { threadId: 'thread', turn: { id: 'turn', status: 'completed' } }, undefined, 3_000);

        const durations = send.mock.calls.map(([body]) => body).filter(body => body.type === 'turn_duration');
        expect(durations).toEqual([expect.objectContaining({ turn_id: 'turn', durationMs: 2_000 })]);
        expect(durations[0]).not.toHaveProperty('generationMs');
        expect(durations[0]).not.toHaveProperty('generationOutputTokens');
    });

    it('fills the generation pair for a fresh thread whose usage arrives mid-turn', async () => {
        // Mirrors the captured 2026-11-11 16:40 E2E rollout: a new thread's
        // first tokenUsage notifications land between turn/started and
        // turn/completed (wire shape per codex rust-v0.167.0
        // ThreadTokenUsageUpdatedNotification: camelCase breakdowns). The
        // CLI seeds a thread it created in this process to zero right after
        // thread/start; resumed or forked threads instead receive the
        // app-server's attach-time usage replay.
        const send = vi.fn();
        const session = { getMetadata: () => ({}), sendAgentMessage: send } as unknown as ApiSessionClient;
        const projection = new SharedCodexProjection(session, 'thread', async () => {});
        projection.seedFreshUsage();
        await projection.notification('turn/started', { threadId: 'thread', turn: { id: 'turn' } }, undefined, 1_000);
        await projection.notification('thread/tokenUsage/updated', {
            threadId: 'thread', tokenUsage: { total: { outputTokens: 50 } }
        }, undefined, 2_000);
        await projection.notification('thread/tokenUsage/updated', {
            threadId: 'thread', tokenUsage: { total: { outputTokens: 63 } }
        }, undefined, 4_000);
        await projection.notification('turn/completed', { threadId: 'thread', turn: { id: 'turn', status: 'completed' } }, undefined, 5_000);

        const durations = send.mock.calls.map(([body]) => body).filter(body => body.type === 'turn_duration');
        expect(durations).toEqual([expect.objectContaining({
            turn_id: 'turn', durationMs: 4_000, generationMs: 4_000, generationOutputTokens: 63
        })]);
    });

    it('preserves the active generation ledger across a hub-only reconnect reset', async () => {
        // The hub reconnect replays history with stable IDs, but the native
        // turn keeps running without a new turn/started: the active round's
        // identity, baseline and windows must survive the reset.
        const send = vi.fn();
        const session = { getMetadata: () => ({}), sendAgentMessage: send } as unknown as ApiSessionClient;
        const projection = new SharedCodexProjection(session, 'thread', async () => {});
        await projection.notification('thread/tokenUsage/updated', {
            threadId: 'thread', tokenUsage: { total: { output_tokens: 100 } }
        }, undefined, 500);
        await projection.notification('turn/started', { threadId: 'thread', turn: { id: 'turn' } }, undefined, 1_000);
        projection.resetAfterHubReconnect();
        await projection.notification('thread/tokenUsage/updated', {
            threadId: 'thread', tokenUsage: { total: { output_tokens: 160 } }
        }, undefined, 3_000);
        await projection.notification('turn/completed', { threadId: 'thread', turn: { id: 'turn', status: 'completed' } }, undefined, 4_000);
        expect(send.mock.calls.map(([body]) => body).filter(body => body.type === 'turn_duration')).toEqual([
            expect.objectContaining({ durationMs: 3_000, generationMs: 3_000, generationOutputTokens: 60 })
        ]);
    });

    it('does not let mid-turn usage stand in for a baseline on a resumed thread', async () => {
        // Cold reopen path: a new app-server process resumes with
        // excludeTurns, so no usage replay arrives (codex rust-v0.167.0
        // thread_processor.rs skips the replay for excludeTurns resumes).
        // The session's token state is still seeded from the rollout, so the
        // first mid-turn cumulative total already includes inherited
        // history: counting it as this turn's output would overstate tok/s.
        const send = vi.fn();
        const session = { getMetadata: () => ({}), sendAgentMessage: send } as unknown as ApiSessionClient;
        const projection = new SharedCodexProjection(session, 'thread', async () => {});
        await projection.notification('turn/started', { threadId: 'thread', turn: { id: 'turn' } }, undefined, 1_000);
        await projection.notification('thread/tokenUsage/updated', {
            threadId: 'thread', tokenUsage: { total: { outputTokens: 47_000 } }
        }, undefined, 2_000);
        await projection.notification('thread/tokenUsage/updated', {
            threadId: 'thread', tokenUsage: { total: { outputTokens: 47_060 } }
        }, undefined, 4_000);
        await projection.notification('turn/completed', { threadId: 'thread', turn: { id: 'turn', status: 'completed' } }, undefined, 5_000);

        const durations = send.mock.calls.map(([body]) => body).filter(body => body.type === 'turn_duration');
        expect(durations).toEqual([expect.objectContaining({ turn_id: 'turn', durationMs: 4_000 })]);
        expect(durations[0]).not.toHaveProperty('generationMs');
        expect(durations[0]).not.toHaveProperty('generationOutputTokens');
    });

    it('does not let history replay feed the generation ledger', async () => {
        const send = vi.fn();
        const session = { getMetadata: () => ({}), sendAgentMessage: send } as unknown as ApiSessionClient;
        const projection = new SharedCodexProjection(session, 'thread', async () => {});
        await projection.history({
            turns: [{ id: 'old', status: 'completed', items: [{
                id: 'cmd', type: 'commandExecution', command: 'long', startedAtMs: 100, completedAtMs: 900, durationMs: 800
            }] }]
        });
        await projection.notification('thread/tokenUsage/updated', {
            threadId: 'thread', tokenUsage: { total: { output_tokens: 100 } }
        }, undefined, 2_000);
        await projection.notification('turn/started', { threadId: 'thread', turn: { id: 'live' } }, undefined, 3_000);
        await projection.notification('thread/tokenUsage/updated', {
            threadId: 'thread', tokenUsage: { total: { output_tokens: 160 } }
        }, undefined, 3_500);
        await projection.notification('turn/completed', { threadId: 'thread', turn: { id: 'live', status: 'completed' } }, undefined, 4_000);

        // Replayed tool windows must not shrink the live round's generation time.
        expect(send.mock.calls.map(([body]) => body).filter(body => body.type === 'turn_duration')).toEqual([
            expect.objectContaining({ durationMs: 1_000, generationMs: 1_000, generationOutputTokens: 60 })
        ]);
    });

    it('resets the generation ledger when a turn fails and measures the next one', async () => {
        const send = vi.fn();
        const session = { getMetadata: () => ({}), sendAgentMessage: send } as unknown as ApiSessionClient;
        const projection = new SharedCodexProjection(session, 'thread', async () => {});
        await projection.notification('thread/tokenUsage/updated', {
            threadId: 'thread', tokenUsage: { total: { output_tokens: 100 } }
        }, undefined, 500);
        await projection.notification('turn/started', { threadId: 'thread', turn: { id: 'a' } }, undefined, 1_000);
        await projection.notification('item/started', {
            threadId: 'thread', turnId: 'a', item: { id: 'cmd', type: 'commandExecution', command: 'ls' }
        }, undefined, 1_100);
        await projection.notification('turn/completed', { threadId: 'thread', turn: { id: 'a', status: 'failed' } }, undefined, 2_000);
        expect(send.mock.calls.map(([body]) => body).filter(body => body.type === 'turn_duration')).toEqual([]);
        await projection.notification('thread/tokenUsage/updated', {
            threadId: 'thread', tokenUsage: { total: { output_tokens: 160 } }
        }, undefined, 2_500);
        await projection.notification('turn/started', { threadId: 'thread', turn: { id: 'b' } }, undefined, 3_000);
        await projection.notification('thread/tokenUsage/updated', {
            threadId: 'thread', tokenUsage: { total: { output_tokens: 260 } }
        }, undefined, 3_500);
        await projection.notification('turn/completed', { threadId: 'thread', turn: { id: 'b', status: 'completed' } }, undefined, 4_000);

        // The failed turn's open tool window must not exclude time from turn b.
        expect(send.mock.calls.map(([body]) => body).filter(body => body.type === 'turn_duration')).toEqual([
            expect.objectContaining({ turn_id: 'b', durationMs: 1_000, generationMs: 1_000, generationOutputTokens: 100 })
        ]);
    });

    it('resets the generation ledger when the projection resets on reconnect', async () => {
        const send = vi.fn();
        const session = { getMetadata: () => ({}), sendAgentMessage: send } as unknown as ApiSessionClient;
        const projection = new SharedCodexProjection(session, 'thread', async () => {});
        await projection.notification('thread/tokenUsage/updated', {
            threadId: 'thread', tokenUsage: { total: { output_tokens: 100 } }
        }, undefined, 500);
        await projection.notification('turn/started', { threadId: 'thread', turn: { id: 'turn' } }, undefined, 1_000);
        await projection.notification('item/started', {
            threadId: 'thread', turnId: 'turn', item: { id: 'cmd', type: 'commandExecution', command: 'ls', startedAtMs: 2_000 }
        }, undefined, 2_050);
        await projection.notification('item/completed', {
            threadId: 'thread', turnId: 'turn', item: { id: 'cmd', type: 'commandExecution', status: 'completed', completedAtMs: 3_000 }
        }, undefined, 3_050);
        // App-server reconnect: the root resets the projection; the ledger must
        // drop the pre-disconnect round so the resumed turn re-measures itself.
        projection.reset();
        await projection.notification('turn/started', { threadId: 'thread', turn: { id: 'turn' } }, undefined, 20_000);
        await projection.notification('thread/tokenUsage/updated', {
            threadId: 'thread', tokenUsage: { total: { output_tokens: 160 } }
        }, undefined, 20_500);
        await projection.notification('turn/completed', { threadId: 'thread', turn: { id: 'turn', status: 'completed' } }, undefined, 21_000);

        // The round wall clock keeps the upstream stale-start behavior (20000),
        // but generation time must be measured from the resume, not the
        // pre-disconnect start, and the stale tool window must not subtract.
        expect(send.mock.calls.map(([body]) => body).filter(body => body.type === 'turn_duration')).toEqual([
            expect.objectContaining({ durationMs: 20_000, generationMs: 1_000, generationOutputTokens: 60 })
        ]);
    });

    it('times an approval wait into the live round through the host hook', async () => {
        const send = vi.fn();
        const session = { getMetadata: () => ({}), sendAgentMessage: send } as unknown as ApiSessionClient;
        const projection = new SharedCodexProjection(session, 'thread', async () => {});
        await projection.notification('thread/tokenUsage/updated', {
            threadId: 'thread', tokenUsage: { total: { output_tokens: 0 } }
        }, undefined, 500);
        await projection.notification('turn/started', { threadId: 'thread', turn: { id: 'turn' } }, undefined, 1_000);
        const answered = projection.beginUserWait(2_000);
        answered(3_500);
        await projection.notification('thread/tokenUsage/updated', {
            threadId: 'thread', tokenUsage: { total: { output_tokens: 10 } }
        }, undefined, 4_000);
        await projection.notification('turn/completed', { threadId: 'thread', turn: { id: 'turn', status: 'completed' } }, undefined, 5_000);

        expect(send.mock.calls.map(([body]) => body).filter(body => body.type === 'turn_duration')).toEqual([
            expect.objectContaining({ durationMs: 4_000, generationMs: 2_500, generationOutputTokens: 10 })
        ]);
    });

    it('keeps each turn model through settings changes, reconnect replay and rerouting', async () => {
        const send = vi.fn();
        const session = { getMetadata: () => ({}), sendAgentMessage: send } as unknown as ApiSessionClient;
        const projection = new SharedCodexProjection(session, 'thread', async () => {});
        await projection.notification('turn/started', { threadId: 'thread', turn: { id: 'old' } }, 'model-a');
        await projection.notification('turn/started', { threadId: 'thread', turn: { id: 'new' } }, 'model-b');
        projection.reset();
        // A replayed start must not rewrite the executing model either.
        await projection.notification('turn/started', { threadId: 'thread', turn: { id: 'old' } }, 'model-b');
        const usage = async (turnId: string) => projection.notification('thread/tokenUsage/updated', {
            threadId: 'thread', turnId, tokenUsage: { last: { inputTokens: 12, outputTokens: 3 } }
        }, 'model-b');
        await usage('old');
        await projection.notification('model/rerouted', { threadId: 'thread', turnId: 'new', fromModel: 'model-b', toModel: 'model-c', reason: 'test' });
        await usage('new');
        const events = send.mock.calls.map(([body]) => body).filter(body => body.type === 'token_count');
        expect(events.map(body => body.model)).toEqual(['model-a', 'model-c']);
    });
    it('keeps image-only native inputs visible without embedding data URLs', () => {
        expect(inputText([{ type: 'image', url: 'data:image/png;base64,large' }])).toBe('[Image]');
        expect(inputText([{ type: 'localImage', path: '/tmp/image.png' }])).toBe('[Image: /tmp/image.png]');
    });
    it('replays after hub reconnect using the same durable local id', async () => {
        const send = vi.fn(); const session = { getMetadata: () => ({}), sendAgentMessage: send } as unknown as ApiSessionClient;
        const projection = new SharedCodexProjection(session, 'thread', async () => {});
        const snapshot = { turns: [{ id: 'turn', status: 'completed', items: [{ id: 'item', type: 'agentMessage', text: 'complete' }] }] };
        await projection.history(snapshot); projection.reset(); await projection.history(snapshot);
        expect(send).toHaveBeenCalledTimes(2); expect(send.mock.calls[0]).toEqual(send.mock.calls[1]);
    });
    it('does not settle an active snapshot under the final message id', async () => {
        const send = vi.fn();
        const session = { getMetadata: () => ({}), sendAgentMessage: send } as unknown as ApiSessionClient;
        const projection = new SharedCodexProjection(session, 'thread', async () => {});
        await projection.history({ turns: [{ id: 'turn', status: 'inProgress', items: [{ id: 'item', type: 'agentMessage', text: 'partial' }] }] });
        expect(send).not.toHaveBeenCalled();
        await projection.notification('item/completed', { threadId: 'thread', turnId: 'turn', item: { id: 'item', type: 'agentMessage', text: 'complete' } });
        expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'message', message: 'complete' }), expect.any(String));
    });
    it('routes descendant answers into a scoped agent trace, not a root message', async () => {
        const send = vi.fn(); const user = vi.fn(); const committed = vi.fn(async () => {});
        const session = { getMetadata: () => ({}), sendAgentMessage: send, sendUserMessage: user } as unknown as ApiSessionClient;
        const projection = new SharedCodexProjection(session, 'child', committed, 'root');
        await projection.notification('item/completed', { threadId: 'child', turnId: 'turn', item: { id: 'item', type: 'agentMessage', text: 'child answer' } });
        expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'agent-run-trace', agentId: 'child', message: expect.objectContaining({ message: 'child answer' }) }), expect.any(String));
        await projection.notification('item/completed', { threadId: 'child', turnId: 'turn', item: { id: 'prompt', type: 'userMessage', content: [{ type: 'text', text: 'child prompt' }], clientId: 'cid' } });
        expect(user).not.toHaveBeenCalled(); expect(committed).not.toHaveBeenCalled();
    });

    it('projects the exact durable summary as a replay-safe enrichment and leaves real output visible', async () => {
        const directory = await mkdtemp(join(tmpdir(), 'codex-project-summary-'));
        try {
            const path = join(directory, 'rollout.jsonl');
            await writeFile(path, [
                { type: 'session_meta', payload: { id: 'thread' } },
                { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn' } },
                { type: 'compacted', payload: { message: 'Actual native checkpoint body', resume_metadata: { last_started_turn_id: 'turn' } } },
                { type: 'event_msg', payload: { type: 'item_completed', thread_id: 'thread', turn_id: 'turn', item: { type: 'ContextCompaction', id: 'compact' } } }
            ].map(x => JSON.stringify(x) + '\n').join(''));
            const send = vi.fn();
            const session = { getMetadata: () => ({}), sendAgentMessage: send, sendSessionEvent: vi.fn() } as unknown as ApiSessionClient;
            const source = { id: 'thread', path };
            const projection = new SharedCodexProjection(session, 'thread', async () => {}, undefined, async () => source);
            const item = { type: 'contextCompaction', id: 'compact' };
            await projection.notification('item/completed', { threadId: 'thread', turnId: 'turn', item });
            expect(send.mock.calls[0][0]).toMatchObject({ type: 'compact-summary', summary: 'Actual native checkpoint body', compactionId: 'codex:thread:turn:compact:context_compacted' });
            const live = send.mock.calls[0];
            projection.reset(); send.mockClear();
            await projection.history({ ...source, turns: [{ id: 'turn', status: 'completed', items: [item] }] });
            expect(send.mock.calls).toEqual([live]);
            await projection.notification('item/completed', { threadId: 'thread', turnId: 'turn', item });
            expect(send).toHaveBeenCalledTimes(1);
            await projection.notification('item/completed', { threadId: 'thread', turnId: 'turn', item: { type: 'agentMessage', id: 'final', text: 'Visible final', phase: 'final_answer' } });
            expect(send.mock.calls.at(-1)?.[0]).toMatchObject({ type: 'message', message: 'Visible final' });
        } finally { await rm(directory, { recursive: true, force: true }); }
    });
    it('projects a source-proven after estimate without inventing a summary or before delta', async () => {
        const directory = await mkdtemp(join(tmpdir(), 'codex-project-context-'));
        try {
            const path = join(directory, 'rollout.jsonl');
            await writeFile(path, [
                { type: 'session_meta', payload: { id: 'thread' } },
                { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn' } },
                { type: 'compacted', payload: { message: '', resume_metadata: { last_started_turn_id: 'turn' } } },
                { type: 'turn_context', payload: { turn_id: 'turn' } },
                { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 99999 }, last_usage_includes_reasoning: true,
                    last_token_usage: { input_tokens: 0, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 0 } } } },
                { type: 'event_msg', payload: { type: 'item_completed', thread_id: 'thread', turn_id: 'turn', item: { type: 'ContextCompaction', id: 'compact' } } }
            ].map(x => JSON.stringify(x) + '\n').join(''));
            const send = vi.fn();
            const session = { getMetadata: () => ({}), sendAgentMessage: send, sendSessionEvent: vi.fn() } as unknown as ApiSessionClient;
            const projection = new SharedCodexProjection(session, 'thread', async () => {}, undefined, async () => ({ id: 'thread', path }));
            await projection.notification('item/completed', { threadId: 'thread', turnId: 'turn', item: { type: 'contextCompaction', id: 'compact' } });
            expect(send.mock.calls[0][0]).toMatchObject({ type: 'compact-summary', summary: '', estimatedTokensAfter: 0, compactionId: 'codex:thread:turn:compact:context_compacted' });
            expect(send.mock.calls[0][0]).not.toHaveProperty('tokensBefore');
            expect(send.mock.calls[0][0]).not.toHaveProperty('tokensAfter');
        } finally { await rm(directory, { recursive: true, force: true }); }
    });
    it('keeps native completion identity across duplicates, reset and history, preserving adjacent output', async () => {
        const send = vi.fn(); const sendEvent = vi.fn(); const user = vi.fn();
        const session = { getMetadata: () => ({}), sendAgentMessage: send, sendSessionEvent: sendEvent,
            sendUserMessage: user, updateMetadata: vi.fn() } as unknown as ApiSessionClient;
        const projection = new SharedCodexProjection(session, 'thread', async () => {});
        const item = { type: 'contextCompaction', id: 'compact', startedAtMs: 10, completedAtMs: 20 };
        const params = { threadId: 'thread', turnId: 'turn', item };
        await projection.notification('item/completed', params);
        await projection.notification('item/completed', params);
        expect(send).toHaveBeenCalledTimes(1);
        const live = send.mock.calls[0];
        expect(live[0]).toMatchObject({ type: 'context_compacted' });
        expect(live[0].summary).toBeUndefined();
        projection.reset(); send.mockClear();
        await projection.history({ turns: [{ id: 'turn', status: 'completed', items: [item] }] });
        expect(send.mock.calls).toEqual([live]);
        expect(sendEvent).not.toHaveBeenCalled();
        await projection.notification('item/completed', { threadId: 'thread', turnId: 'turn', item: {
            type: 'userMessage', id: 'user', content: [{ type: 'text', text: 'Synthetic context summary.' }]
        } });
        await projection.notification('item/completed', { threadId: 'thread', turnId: 'turn', item: {
            type: 'agentMessage', id: 'answer', text: 'Normal answer preserved.', phase: 'final_answer'
        } });
        expect(user).toHaveBeenCalledWith('Synthetic context summary.', undefined, expect.any(String));
        expect(send.mock.calls.at(-1)?.[0]).toMatchObject({ type: 'message', message: 'Normal answer preserved.' });
    });
    it.each(['failed', 'interrupted'])('does not turn a failed or interrupted compaction into a completion (%s)', async status => {
        const send = vi.fn(); const sendEvent = vi.fn();
        const session = { getMetadata: () => ({}), sendAgentMessage: send, sendSessionEvent: sendEvent } as unknown as ApiSessionClient;
        const projection = new SharedCodexProjection(session, 'thread', async () => {});
        await projection.notification('item/started', { threadId: 'thread', turnId: 'failed', item: { type: 'contextCompaction', id: 'attempt' } });
        await projection.notification('turn/completed', { threadId: 'thread', turn: { id: 'failed', status } });
        // Native thread/read omits unfinished compaction items from terminal turns.
        await projection.history({ turns: [{ id: 'failed', status, items: [] }] });
        expect(send.mock.calls.some(([body]) => body.type === 'context_compacted')).toBe(false);
        await projection.notification('item/completed', { threadId: 'thread', turnId: 'retry', item: { type: 'contextCompaction', id: 'retry' } });
        expect(send.mock.calls.filter(([body]) => body.type === 'context_compacted')).toHaveLength(1);
    });
    it('announces parent compaction start via session event, deduping repeats', async () => {
        const send = vi.fn(); const sendEvent = vi.fn();
        const session = { getMetadata: () => ({}), sendAgentMessage: send, sendSessionEvent: sendEvent } as unknown as ApiSessionClient;
        const projection = new SharedCodexProjection(session, 'thread', async () => {});
        const params = { threadId: 'thread', turnId: 'turn', item: { id: 'c1', type: 'contextCompaction' } };
        await projection.notification('item/started', params);
        await projection.notification('item/started', params);
        await projection.notification('item/started', { threadId: 'thread', turnId: 'turn', item: { id: 'c2', type: 'contextCompaction' } });
        expect(send).not.toHaveBeenCalled();
        expect(sendEvent.mock.calls).toEqual([
            [{ type: 'message', message: '📦 Compaction started' }],
            [{ type: 'message', message: '📦 Compaction started' }]
        ]);
    });
    it('keeps child compaction start as trace with statusText, never a parent status', async () => {
        const send = vi.fn(); const sendEvent = vi.fn();
        const session = { getMetadata: () => ({}), sendAgentMessage: send, sendSessionEvent: sendEvent } as unknown as ApiSessionClient;
        const projection = new SharedCodexProjection(session, 'child', async () => {}, 'root');
        await projection.notification('item/started', { threadId: 'child', turnId: 'turn', item: { id: 'c1', type: 'contextCompaction' } });
        expect(sendEvent).not.toHaveBeenCalled();
        expect(send).toHaveBeenCalledTimes(1);
        const [body] = send.mock.calls[0];
        expect(body.type).toBe('agent-run-trace');
        expect(body.message.type).toBe('compaction_started');
        expect(body.message.statusText).toBe('📦 Compaction started');
    });
    it('emits live compaction start but not for completed history replay', async () => {
        const send = vi.fn(); const sendEvent = vi.fn();
        const session = { getMetadata: () => ({}), sendAgentMessage: send, sendSessionEvent: sendEvent } as unknown as ApiSessionClient;
        const projection = new SharedCodexProjection(session, 'thread', async () => {});
        await projection.history({ turns: [{ id: 'turn', status: 'completed',
            items: [{ id: 'c1', type: 'contextCompaction' }] }] });
        expect(sendEvent).not.toHaveBeenCalled();
        expect(send.mock.calls.map(([b]) => b).some((b) => b.message === '📦 Compaction started')).toBe(false);
        expect(send.mock.calls.map(([b]) => b)).toContainEqual(expect.objectContaining({ type: 'context_compacted' }));
        send.mockClear();
        await projection.notification('item/started', { threadId: 'thread', turnId: 'live', item: { id: 'c9', type: 'contextCompaction' } });
        expect(send).not.toHaveBeenCalled();
        expect(sendEvent).toHaveBeenCalledWith({ type: 'message', message: '📦 Compaction started' });
    });
});
