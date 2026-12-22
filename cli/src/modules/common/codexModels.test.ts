import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { constructorOptions, disconnectMock, listModelsMock } = vi.hoisted(() => ({
    constructorOptions: [] as unknown[],
    disconnectMock: vi.fn(async () => {}),
    listModelsMock: vi.fn()
}));

vi.mock('node:os', async () => {
    const actual = await vi.importActual<typeof import('node:os')>('node:os');
    return { ...actual, homedir: vi.fn(() => '/neutral-home') };
});

vi.mock('@/codex/codexAppServerClient', () => ({
    CodexAppServerClient: class {
        constructor(options: unknown) {
            constructorOptions.push(options);
        }

        async connect(): Promise<void> {}
        async initialize(): Promise<void> {}
        async listModels(): Promise<{ data: unknown[]; nextCursor?: string }> {
            return listModelsMock();
        }
        disconnect = disconnectMock;
    }
}));

// These tests are about the cache; resolveCodexLaunchModel.test.ts runs real (fake) executables.
vi.mock('@/codex/utils/codexExecutable', () => ({
    resolveCodexCommand: () => ({ command: '/no-such-codex', args: [] })
}));

import { listCodexModels, _resetCodexModelsCacheForTests } from './codexModels';

describe('listCodexModels cwd', () => {
    const temporaryHomes: string[] = [];
    beforeEach(() => {
        constructorOptions.length = 0;
        listModelsMock.mockReset();
        _resetCodexModelsCacheForTests();
    });
    afterEach(async () => {
        vi.unstubAllEnvs();
        await Promise.all(temporaryHomes.splice(0).map(home => rm(home, { recursive: true, force: true })));
    });

    it('starts discovery from the user home instead of the caller cwd', async () => {
        listModelsMock.mockResolvedValue({ data: [] });

        await listCodexModels();

        expect(constructorOptions).toEqual([expect.objectContaining({ cwd: '/neutral-home' })]);
    });

    it('caches the model list within the TTL so repeat calls skip the app-server spawn', async () => {
        listModelsMock.mockResolvedValue({
            data: [{ id: 'gpt-5.6-sol', displayName: 'GPT-5.6-Sol', isDefault: true }]
        });

        const first = await listCodexModels();
        const second = await listCodexModels();

        expect(first).toEqual([expect.objectContaining({
            id: 'gpt-5.6-sol',
            displayName: 'GPT-5.6-Sol',
            isDefault: true
        })]);
        expect(second).toEqual(first);
        expect(constructorOptions).toHaveLength(1);
        expect(listModelsMock).toHaveBeenCalledTimes(1);
    });

    it('keeps visible and hidden model lists in separate cache slots', async () => {
        listModelsMock.mockResolvedValue({ data: [{ id: 'gpt-5.6-sol', displayName: 'GPT-5.6-Sol' }] });

        await listCodexModels(false);
        await listCodexModels(false);
        await listCodexModels(true);
        await listCodexModels(true);

        expect(constructorOptions).toHaveLength(2);
    });

    it('coalesces concurrent requests into a single app-server spawn', async () => {
        let resolveList: (value: { data: unknown[] }) => void = () => undefined;
        listModelsMock.mockImplementationOnce(
            () => new Promise((res) => { resolveList = res; })
        );

        const inflight1 = listCodexModels();
        const inflight2 = listCodexModels();

        await vi.waitFor(() => expect(listModelsMock).toHaveBeenCalledTimes(1));
        resolveList({ data: [{ id: 'gpt-5.6-sol', displayName: 'GPT-5.6-Sol' }] });

        const [first, second] = await Promise.all([inflight1, inflight2]);

        expect(constructorOptions).toHaveLength(1);
        expect(listModelsMock).toHaveBeenCalledTimes(1);
        expect(first).toEqual(second);
        expect(first).toHaveLength(1);
    });

    it('expires the cache after the TTL so a later call respawns the app-server', async () => {
        vi.useFakeTimers();
        try {
            listModelsMock.mockResolvedValue({ data: [{ id: 'gpt-5.6-sol', displayName: 'GPT-5.6-Sol' }] });

            await listCodexModels();
            expect(constructorOptions).toHaveLength(1);

            vi.advanceTimersByTime(5 * 60_000 + 1);
            await listCodexModels();
            expect(constructorOptions).toHaveLength(1);

            vi.advanceTimersByTime(24 * 60 * 60_000);
            await listCodexModels();
            expect(constructorOptions).toHaveLength(2);
        } finally {
            vi.useRealTimers();
        }
    });

    it('rediscovers models once Codex itself has cached a different model list', async () => {
        const home = await mkdtemp(join(tmpdir(), 'hapi-codex-models-'));
        temporaryHomes.push(home);
        vi.stubEnv('CODEX_HOME', home);
        const writeCache = (fetchedAt: string, ...names: string[]) => writeFile(
            join(home, 'models_cache.json'),
            JSON.stringify({ fetched_at: fetchedAt, models: names.map(name => ({ slug: name.split(' ')[0], display_name: name, visibility: 'list' })) })
        );
        listModelsMock.mockResolvedValue({ data: [{ id: 'gpt-6.2-astra' }] });
        await writeCache('1', 'gpt-6.2-astra');
        await listCodexModels();
        // Codex rewrites this file every few minutes; a refresh alone must not start another app-server.
        await writeCache('2', 'gpt-6.2-astra');
        await listCodexModels();
        expect(constructorOptions).toHaveLength(1);

        await writeCache('3', 'gpt-6.3-astra (Preview)', 'gpt-6.2-astra');
        await listCodexModels();
        expect(constructorOptions).toHaveLength(2);

        // The same id leaving preview makes it eligible for its family.
        await writeCache('4', 'gpt-6.3-astra', 'gpt-6.2-astra');
        await listCodexModels();
        expect(constructorOptions).toHaveLength(3);
    });

    it('still lists models when Codex\'s own cache file cannot be read', async () => {
        const home = await mkdtemp(join(tmpdir(), 'hapi-codex-models-'));
        temporaryHomes.push(home);
        vi.stubEnv('CODEX_HOME', home);
        // Unreadable for any user, unlike a chmod that root ignores.
        await mkdir(join(home, 'models_cache.json'));
        listModelsMock.mockResolvedValue({ data: [{ id: 'gpt-6.2-astra' }] });

        await expect(listCodexModels()).resolves.toHaveLength(1);
    });

    it('invalidates successful discovery when the local catalog or auth changes', async () => {
        const home = await mkdtemp(join(tmpdir(), 'hapi-codex-models-'));
        temporaryHomes.push(home);
        vi.stubEnv('CODEX_HOME', home);
        const catalog = join(home, 'models.json');
        await writeFile(join(home, 'config.toml'), `model_catalog_json = ${JSON.stringify(catalog)}\n`);
        await writeFile(catalog, '{"models":["first"]}');
        listModelsMock.mockResolvedValue({ data: [{ id: 'first' }] });

        await listCodexModels();
        await listCodexModels();
        expect(constructorOptions).toHaveLength(1);

        await writeFile(catalog, '{"models":["second"]}');
        listModelsMock.mockResolvedValue({ data: [{ id: 'second' }] });
        expect((await listCodexModels())[0]?.id).toBe('second');
        expect(constructorOptions).toHaveLength(2);

        await writeFile(join(home, 'auth.json'), '{"auth":"changed"}');
        await listCodexModels();
        expect(constructorOptions).toHaveLength(3);

        await writeFile(join(home, 'config.toml'), `model_catalog_json = ${JSON.stringify(catalog)}\nmodel = "second"\n`);
        await listCodexModels();
        expect(constructorOptions).toHaveLength(4);
    });

    it('invalidates the environment-selected catalog and honors its precedence over config.toml', async () => {
        const home = await mkdtemp(join(tmpdir(), 'hapi-codex-env-models-'));
        temporaryHomes.push(home);
        vi.stubEnv('CODEX_HOME', home);
        const configured = join(home, 'configured.json');
        const selected = join(home, 'selected.json');
        await writeFile(join(home, 'config.toml'), `model_catalog_json = ${JSON.stringify(configured)}\n`);
        await writeFile(configured, 'configured');
        await writeFile(selected, 'first');
        vi.stubEnv('HAPI_CODEX_MODEL_CATALOG_JSON', selected);
        listModelsMock.mockResolvedValue({ data: [{ id: 'first' }] });
        await listCodexModels();
        await writeFile(configured, 'unused-change');
        await listCodexModels();
        expect(constructorOptions).toHaveLength(1);
        await writeFile(selected, 'second');
        listModelsMock.mockResolvedValue({ data: [{ id: 'second' }] });
        expect((await listCodexModels())[0]?.id).toBe('second');
        expect(constructorOptions).toHaveLength(2);
        vi.stubEnv('HAPI_CODEX_MODEL_CATALOG_JSON', '');
        await listCodexModels();
        expect(constructorOptions).toHaveLength(3);
    });

    it('resolves a relative catalog path under a quoted key from the Codex config directory', async () => {
        const home = await mkdtemp(join(tmpdir(), 'hapi-codex-models-'));
        temporaryHomes.push(home);
        vi.stubEnv('CODEX_HOME', home);
        await writeFile(join(home, 'config.toml'), '"model_catalog_json" = "models.json"\n');
        const catalog = join(home, 'models.json');
        await writeFile(catalog, 'first');
        listModelsMock.mockResolvedValue({ data: [{ id: 'first' }] });
        await listCodexModels();

        await writeFile(catalog, 'second');
        listModelsMock.mockResolvedValue({ data: [{ id: 'second' }] });
        expect((await listCodexModels())[0]?.id).toBe('second');
        expect(constructorOptions).toHaveLength(2);
    });

    it('does not let an older in-flight lookup replace a newer catalog', async () => {
        const home = await mkdtemp(join(tmpdir(), 'hapi-codex-models-'));
        temporaryHomes.push(home);
        vi.stubEnv('CODEX_HOME', home);
        const catalog = join(home, 'models.json');
        await writeFile(join(home, 'config.toml'), `model_catalog_json = ${JSON.stringify(catalog)}\n`);
        await writeFile(catalog, 'first');
        let resolveFirst: (value: { data: unknown[] }) => void = () => undefined;
        listModelsMock.mockImplementationOnce(() => new Promise(resolve => { resolveFirst = resolve; }));
        const first = listCodexModels();
        await vi.waitFor(() => expect(listModelsMock).toHaveBeenCalledTimes(1));

        await writeFile(catalog, 'second');
        listModelsMock.mockResolvedValue({ data: [{ id: 'second' }] });
        await listCodexModels();
        resolveFirst({ data: [{ id: 'first' }] });
        await first;

        expect((await listCodexModels())[0]?.id).toBe('second');
        expect(constructorOptions).toHaveLength(2);
    });

    it('returns the catalog without waiting for the app-server to stop, which can take long on Windows', async () => {
        disconnectMock.mockReturnValueOnce(new Promise(() => {}));
        listModelsMock.mockResolvedValue({ data: [{ id: 'gpt-6-astra' }] });
        await expect(listCodexModels()).resolves.toHaveLength(1);
    }, 2_000);

    it('refuses a catalog with an unreadable page instead of using the part it could read', async () => {
        listModelsMock
            .mockResolvedValueOnce({ data: [{ id: 'gpt-6-astra' }], nextCursor: '2' })
            .mockResolvedValueOnce({ data: null });
        await expect(listCodexModels()).rejects.toThrow('unreadable model list');
    });

    it('does not cache empty or failed results', async () => {
        listModelsMock.mockResolvedValue({ data: [] });
        await listCodexModels();
        await listCodexModels();
        expect(constructorOptions).toHaveLength(2);

        listModelsMock.mockRejectedValue(new Error('app-server exploded'));
        await expect(listCodexModels()).rejects.toThrow('app-server exploded');
        await expect(listCodexModels()).rejects.toThrow('app-server exploded');
        expect(constructorOptions).toHaveLength(4);
    });
});
