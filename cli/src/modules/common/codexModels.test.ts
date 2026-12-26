import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { constructorOptions, listModelsMock, requestMock } = vi.hoisted(() => ({
    constructorOptions: [] as unknown[],
    requestMock: vi.fn(),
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
        request = requestMock;
        async listModels(params: unknown): Promise<{ data: unknown[] }> {
            return listModelsMock(params);
        }
        async disconnect(): Promise<void> {}
    }
}));

import { listCodexModels, _resetCodexModelsCacheForTests } from './codexModels';

describe('listCodexModels cwd', () => {
    const temporaryHomes: string[] = [];
    beforeEach(() => {
        constructorOptions.length = 0;
        listModelsMock.mockReset();
        requestMock.mockReset().mockResolvedValue({ data: [] });
        _resetCodexModelsCacheForTests();
    });
    afterEach(async () => {
        vi.unstubAllEnvs();
        await Promise.all(temporaryHomes.splice(0).map(home => rm(home, { recursive: true, force: true })));
    });

    it('keeps DCL model discovery separate from the cached Codex catalog', async () => {
        listModelsMock.mockResolvedValueOnce({ data: [{ id: 'codex-only' }] })
            .mockResolvedValueOnce({ data: [{ id: 'deepseek' }] });
        await listCodexModels();
        const catalog = await listCodexModels(false, 'dcl');
        expect(catalog.models[0]?.id).toBe('deepseek');
        expect(catalog.permissionModes).toEqual([]);
        expect((await listCodexModels()).models[0]?.id).toBe('codex-only');
        expect(constructorOptions).toEqual([{ cwd: '/neutral-home' }, { cwd: '/neutral-home', flavor: 'dcl' }]);
    });

    it('collects DCL pages and only advertises reported efforts and allowed modes', async () => {
        listModelsMock.mockResolvedValueOnce({
            data: [{ id: 'a', supportedReasoningEfforts: [{ reasoningEffort: 'minimal' }, { reasoningEffort: 'high' }] }],
            nextCursor: 'one'
        }).mockResolvedValueOnce({ data: [], nextCursor: 'two' }).mockResolvedValueOnce({
            data: [null, { model: 'b', isDefault: true, defaultReasoningEffort: 'default', supportedReasoningEfforts: [] }], nextCursor: 'one'
        });
        const plan = { id: 'plan', displayName: 'Plan', description: 'Read only', isDefault: false };
        const auto = { id: 'auto', displayName: 'Auto', description: 'Routine work', isDefault: true };
        requestMock.mockResolvedValueOnce({ data: [
            plan, null, { ...plan, id: 'default' }, { ...plan, id: 'autoReview' }, { ...plan, id: 'future' },
            { ...plan, id: 'ask', isDefault: 'false' }, auto, { ...auto, isDefault: false }
        ] });

        const catalog = await listCodexModels(true, 'dcl');
        expect(requestMock.mock.calls).toEqual([['permissionMode/list', {}]]);
        expect(catalog.permissionModes).toEqual([plan, auto]);
        expect(catalog.models.map(model => model.id)).toEqual(['a', 'b']);
        expect(catalog.models[0]?.supportedReasoningEfforts).toEqual(['minimal', 'high']);
        expect(catalog.models[1]).toMatchObject({ isDefault: true, defaultReasoningEffort: 'default', supportedReasoningEfforts: [] });
        expect(listModelsMock.mock.calls).toEqual([
            [{ includeHidden: true, cursor: undefined }],
            [{ includeHidden: true, cursor: 'one' }],
            [{ includeHidden: true, cursor: 'two' }]
        ]);
    });

    it.each([null, '', '   ', 42, false])('stops at cursor %j and omits missing DCL method results', async nextCursor => {
        listModelsMock.mockResolvedValueOnce({ data: [{ id: 'a' }], nextCursor });
        requestMock.mockRejectedValueOnce(Object.assign(new Error('Unknown method'), { code: -32601 }));
        const catalog = await listCodexModels(false, 'dcl');
        expect(catalog).not.toHaveProperty('permissionModes');
        expect(catalog.models[0]?.supportedReasoningEfforts).toBeUndefined();
        expect(listModelsMock).toHaveBeenCalledTimes(1);
    });

    it('does not turn permission errors or malformed responses into fallback permissions', async () => {
        listModelsMock.mockResolvedValue({ data: [] });
        requestMock.mockRejectedValueOnce(new Error('permissionMode/list timed out')).mockResolvedValueOnce({});
        await expect(listCodexModels(false, 'dcl')).rejects.toThrow('permissionMode/list timed out');
        await expect(listCodexModels(false, 'dcl')).rejects.toThrow();
    });

    it('caches all Codex pages without leaking DCL permissions', async () => {
        listModelsMock.mockResolvedValueOnce({ data: [{ id: 'a', supportedReasoningEfforts: [] }], nextCursor: 'one' })
            .mockResolvedValueOnce({ data: [{ id: 'b' }] });
        const catalog = await listCodexModels();
        expect(catalog.models.map(model => model.id)).toEqual(['a', 'b']);
        expect(catalog).not.toHaveProperty('permissionModes');
        expect(requestMock).not.toHaveBeenCalled();
        expect(catalog.models[0]?.supportedReasoningEfforts).toBeUndefined();
        expect(await listCodexModels()).toEqual(catalog);
        expect(listModelsMock).toHaveBeenCalledTimes(2);
    });

    it('starts discovery from the user home instead of the caller cwd', async () => {
        listModelsMock.mockResolvedValue({ data: [] });

        await listCodexModels();

        expect(constructorOptions).toEqual([{ cwd: '/neutral-home' }]);
    });

    it('caches the model list within the TTL so repeat calls skip the app-server spawn', async () => {
        listModelsMock.mockResolvedValue({
            data: [{ id: 'gpt-5.6-sol', displayName: 'GPT-5.6-Sol', isDefault: true }]
        });

        const first = await listCodexModels();
        const second = await listCodexModels();

        expect(first.models).toEqual([expect.objectContaining({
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
        expect(first.models).toHaveLength(1);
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
        expect((await listCodexModels()).models[0]?.id).toBe('second');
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
        expect((await listCodexModels()).models[0]?.id).toBe('second');
        expect(constructorOptions).toHaveLength(2);
        vi.stubEnv('HAPI_CODEX_MODEL_CATALOG_JSON', '');
        await listCodexModels();
        expect(constructorOptions).toHaveLength(3);
    });

    it('resolves a relative catalog path from the Codex config directory', async () => {
        const home = await mkdtemp(join(tmpdir(), 'hapi-codex-models-'));
        temporaryHomes.push(home);
        vi.stubEnv('CODEX_HOME', home);
        await writeFile(join(home, 'config.toml'), 'model_catalog_json = "models.json"\n');
        const catalog = join(home, 'models.json');
        await writeFile(catalog, 'first');
        listModelsMock.mockResolvedValue({ data: [{ id: 'first' }] });
        await listCodexModels();

        await writeFile(catalog, 'second');
        listModelsMock.mockResolvedValue({ data: [{ id: 'second' }] });
        expect((await listCodexModels()).models[0]?.id).toBe('second');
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

        expect((await listCodexModels()).models[0]?.id).toBe('second');
        expect(constructorOptions).toHaveLength(2);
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
