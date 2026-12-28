import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const state = vi.hoisted(() => ({ home: '', auth: 'token', processes: new Map<number, string | undefined>() }));
vi.mock('@/configuration', () => ({ configuration: { get happyHomeDir() { return state.home; }, apiUrl: 'hub', get cliApiToken() { return state.auth; } } }));
vi.mock('@/utils/process', () => ({ isProcessAlive: (pid: number) => state.processes.has(pid), getProcessStartMarker: (pid: number) => state.processes.get(pid) }));
import { findAttachedBinding, findColdBinding, findRuntime, readRuntimes, runtimeAlive, runtimeAuthHash, runtimeMayBeAlive, saveRuntime, withThreadOwnership, type CodexRuntimeRecord } from './registry';

const directories: string[] = [];
afterEach(async () => { state.processes.clear(); state.auth = 'token'; await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
async function fixture(): Promise<CodexRuntimeRecord> {
    const home = await mkdtemp(join(tmpdir(), 'hapi-owner-')); directories.push(home); state.home = join(home, 'hapi');
    return { id: 'owner', pid: 1111, marker: 'worker-start', serverPid: 2222, serverMarker: 'server-start', command: 'codex', args: [],
        codexHome: join(home, 'codex'), endpoint: 'unix://private', hub: 'hub', authHash: runtimeAuthHash(),
        sessions: { sid: { threadId: 'thread', namespace: 'ns', active: true } } };
}
describe('shared runtime ownership', () => {
    it('binds simultaneous successful fresh allocations while preserving cold recovery fences', async () => {
        const first = await fixture(); first.sessions = {}; first.pendingCreations = ['root-a'];
        const second = { ...first, id: 'other', pid: 3333, pendingCreations: ['root-b'], sessions: {} };
        state.processes.set(first.pid, first.marker); state.processes.set(second.pid, second.marker);
        await Promise.all([saveRuntime(first), saveRuntime(second)]);
        // Both native mutations have returned distinct IDs, but neither root
        // has yet completed its binding. This was the mutual-rejection window.
        const bind = (owner: CodexRuntimeRecord, sid: string, threadId: string) => withThreadOwnership(
            owner.codexHome, threadId, owner.id, async () => {
                owner.sessions[sid] = { threadId, namespace: 'ns', active: true };
                owner.pendingCreations = [];
                await saveRuntime(owner);
            }, undefined, 'fresh');
        await expect(withThreadOwnership(first.codexHome, 'unknown', 'cold', async () => {})).rejects.toThrow('unconfirmed creation');
        await Promise.all([bind(first, 'root-a', 'thread-a'), bind(second, 'root-b', 'thread-b')]);
        expect((await readRuntimes()).map(owner => Object.values(owner.sessions)[0].threadId).sort()).toEqual(['thread-a', 'thread-b']);
        await expect(withThreadOwnership(first.codexHome, 'thread-a', second.id, async () => {}, undefined, 'fresh'))
            .rejects.toThrow('hapi resume root-a');
    });
    it('does not erase an unknown native outcome when another fresh allocation binds', async () => {
        const owner = await fixture(); owner.pendingCreations = ['unknown-result'];
        state.processes.set(owner.pid, undefined); await saveRuntime(owner);
        await expect(withThreadOwnership(owner.codexHome, 'new-id', 'new', async () => 'bound', undefined, 'fresh')).resolves.toBe('bound');
        await expect(withThreadOwnership(owner.codexHome, 'maybe-created', 'cold', async () => {})).rejects.toThrow('unconfirmed creation');
        await expect(withThreadOwnership(owner.codexHome, 'thread', 'new', async () => {}, undefined, 'fresh')).rejects.toThrow('hapi resume sid');
        expect((await readRuntimes())[0].pendingCreations).toEqual(['unknown-result']);
    });
    it('uses one complete process snapshot without per-record OS probes', async () => {
        const owner = await fixture();
        const probe = vi.spyOn(state.processes, 'has');
        try {
            for (let scan = 0; scan < 3; scan++) {
                for (let index = 0; index < 50; index++) {
                    expect(runtimeMayBeAlive({ ...owner, pid: 3000 + index, serverPid: 4000 + index }, new Map())).toBe(false);
                }
            }
            expect(probe).not.toHaveBeenCalled();
        } finally { probe.mockRestore(); }
    });
    it('retains live wrappers, orphan engines and unknown generations in a fresh snapshot', async () => {
        const owner = await fixture();
        expect(runtimeMayBeAlive(owner, new Map([[1111, owner.marker]]))).toBe(true);
        expect(runtimeMayBeAlive(owner, new Map([[2222, owner.serverMarker!]]))).toBe(true);
        expect(runtimeMayBeAlive(owner, new Map([[1111, null]]))).toBe(true);
        expect(runtimeMayBeAlive({ ...owner, serverMarker: undefined }, new Map([[2222, 'unverified-start']]))).toBe(true);
    });
    it('does not confuse old runtime generations with reused PIDs or retain a stale live snapshot', async () => {
        const owner = await fixture(); state.processes.set(1111, owner.marker);
        expect(runtimeMayBeAlive(owner, new Map([[1111, 'new-wrapper'], [2222, 'new-engine']]))).toBe(false);
        expect(runtimeMayBeAlive(owner, new Map())).toBe(false);
        expect(runtimeMayBeAlive(owner, new Map([[1111, owner.marker]]))).toBe(true);
    });
    it('uses one supplied snapshot without weakening orphan-engine and unknown-marker protection', async () => {
        const owner = await fixture();
        const table: import('@/utils/windowsProcessStop').WindowsProcessTable = new Map([[1111, { parentPid: 1, marker: 'reused', name: '', commandLine: '' }],
            [2222, { parentPid: 1, marker: 'server-start', name: '', commandLine: '' }]]);
        expect(runtimeMayBeAlive(owner, table)).toBe(true);
        table.delete(2222); expect(runtimeMayBeAlive(owner, table)).toBe(false);
        table.set(1111, { parentPid: 1, marker: null, name: '', commandLine: '' });
        expect(runtimeMayBeAlive(owner, table)).toBe(true);
        expect(runtimeMayBeAlive(owner, null)).toBe(true);
    });
    it('distinguishes PID reuse from an unknown generation and a live orphan engine', async () => {
        const owner = await fixture(); state.processes.set(1111, 'different-start');
        expect(runtimeAlive(owner)).toBe(false); expect(runtimeMayBeAlive(owner)).toBe(false);
        state.processes.set(1111, undefined); expect(runtimeMayBeAlive(owner)).toBe(true);
        state.processes.delete(1111); state.processes.set(2222, 'server-start'); expect(runtimeMayBeAlive(owner)).toBe(true);
        await saveRuntime(owner);
        await expect(withThreadOwnership(owner.codexHome, 'thread', 'new', async () => {})).rejects.toThrow('orphaned');
    });
    it('protects one native store even across HAPI homes and scopes attach by authentication', async () => {
        const owner = await fixture(); state.processes.set(1111, owner.marker); await saveRuntime(owner);
        expect(await findRuntime('sid')).toMatchObject({ id: owner.id });
        state.auth = 'other'; expect(await findRuntime('sid')).toBeUndefined();
        state.home = join(directories[0], 'different-hapi');
        await expect(withThreadOwnership(owner.codexHome, 'thread', 'new', async () => {})).rejects.toThrow('hapi resume sid');
        state.processes.clear(); expect(await withThreadOwnership(owner.codexHome, 'thread', 'new', async () => 'safe')).toBe('safe');
    });
    it('holds back a resume until the previous runtime has closed the thread', async () => {
        const owner = await fixture(); state.processes.set(owner.pid, owner.marker);
        owner.sessions.sid = { ...owner.sessions.sid, active: false, closing: true }; await saveRuntime(owner);
        const work = vi.fn(async () => 'resumed');
        const resumed = withThreadOwnership(owner.codexHome, 'thread', 'new', work);
        await expect(withThreadOwnership(owner.codexHome, 'other-thread', 'new', async () => 'independent')).resolves.toBe('independent');
        await new Promise(resolve => setTimeout(resolve, 200));
        expect(work).not.toHaveBeenCalled();
        delete owner.sessions.sid.closing; await saveRuntime(owner);
        await expect(resumed).resolves.toBe('resumed');
    });
    it('rejects a resume when the previous runtime does not finish closing, unless it exited', async () => {
        const owner = await fixture(); state.processes.set(owner.pid, owner.marker);
        owner.sessions.sid = { ...owner.sessions.sid, active: false, closing: true }; await saveRuntime(owner);
        const now = vi.spyOn(Date, 'now');
        try {
            const real = performance.timeOrigin;
            now.mockImplementation(() => real + performance.now() * 100);
            await expect(withThreadOwnership(owner.codexHome, 'thread', 'new', async () => {})).rejects.toThrow('still closing');
        } finally { now.mockRestore(); }
        state.processes.delete(owner.pid);
        await expect(withThreadOwnership(owner.codexHome, 'thread', 'new', async () => 'resumed')).resolves.toBe('resumed');
    });
    it('fails closed on corrupt records and unknown thread IDs after a creation timeout', async () => {
        const owner = await fixture(); owner.pendingCreations = ['unbound']; state.processes.set(1111, owner.marker); await saveRuntime(owner);
        await expect(withThreadOwnership(owner.codexHome, 'unknown-thread', 'new', async () => {})).rejects.toThrow('unconfirmed creation');
        const directory = join(owner.codexHome, 'hapi-runtime-owners'); await mkdir(directory, { recursive: true });
        await writeFile(join(directory, 'broken.json'), '{');
        await expect(withThreadOwnership(owner.codexHome, 'thread', 'new', async () => {})).rejects.toThrow('Cannot verify');
    });
    it('readRuntimes({ strict: true }) fails closed on corrupt hub registry files', async () => {
        // Soft [] would let stopSession argv-sweep tree-kill shared wrappers (#1911).
        const owner = await fixture();
        const directory = join(state.home, 'codex-runtimes');
        await mkdir(directory, { recursive: true });
        await writeFile(join(directory, 'broken.json'), '{');
        expect(await readRuntimes()).toEqual([]);
        await expect(readRuntimes({ strict: true })).rejects.toThrow('Cannot verify');
    });
});

async function attachedFixture(): Promise<CodexRuntimeRecord> {
    const owner = await fixture();
    return { ...owner, kind: 'attached', command: '', serverPid: undefined, serverMarker: undefined,
        nativeEndpoint: 'unix:///private/engine.sock', attachedAt: Date.now() };
}
describe('external bridge ownership', () => {
    it('never permits owned cold resume of an attached thread, even after detach or worker death', async () => {
        const owner = await attachedFixture(); owner.sessions.sid.active = false; await saveRuntime(owner);
        expect(await findColdBinding(owner.codexHome, 'thread')).toBeUndefined();
        await expect(withThreadOwnership(owner.codexHome, 'thread', 'new', async () => {})).rejects.toThrow('use hapi attach');
        expect(await withThreadOwnership(owner.codexHome, 'different', 'new', async () => 'independent')).toBe('independent');
    });
    it('rejects implicit migration of a detached owned binding into an attached view', async () => {
        const owner = await fixture(); owner.sessions.sid.active = false; await saveRuntime(owner);
        await expect(withThreadOwnership(owner.codexHome, 'thread', 'new', async () => {}, undefined, 'attached')).rejects.toThrow('no automatic migration');
    });
    it('excludes a live or unverifiable attached generation across HAPI homes, but allows a dead worker to reattach', async () => {
        const owner = await attachedFixture(); state.processes.set(owner.pid, owner.marker); await saveRuntime(owner);
        state.home = join(directories[0], 'another-hapi');
        const attach = () => withThreadOwnership(owner.codexHome, 'thread', 'new', async () => 'ok', undefined, 'attached');
        await expect(attach()).rejects.toThrow('another Codex runtime');
        state.processes.set(owner.pid, undefined); await expect(attach()).rejects.toThrow('another Codex runtime');
        state.processes.clear(); expect(await attach()).toBe('ok');
        expect(runtimeMayBeAlive({ ...owner, serverPid: 9999 }, new Map([[9999, 'external']]))).toBe(false);
    });
    it('reattaches one stable view and only retires it after an explicit new-view reservation is saved', async () => {
        const owner = await attachedFixture(); owner.sessions.sid.active = false; await saveRuntime(owner);
        expect(await findAttachedBinding(owner.codexHome, 'thread')).toBe('sid');
        state.auth = 'other-namespace'; expect(await findAttachedBinding(owner.codexHome, 'thread')).toBeUndefined();
        state.auth = 'token';
        await saveRuntime({ ...owner, id: 'replacement', supersedes: 'sid', sessions: { fresh: { ...owner.sessions.sid } } });
        expect(await findAttachedBinding(owner.codexHome, 'thread')).toBe('fresh');
        expect(await findColdBinding(owner.codexHome, 'thread')).toBeUndefined();
    });
    it('fails closed if an attached record contains an owned process or executable', async () => {
        const owner = await attachedFixture(); await saveRuntime({ ...owner, serverPid: 2222 });
        await expect(readRuntimes({ strict: true })).rejects.toThrow('Cannot verify');
    });
});
