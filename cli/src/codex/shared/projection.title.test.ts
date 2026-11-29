import { describe, expect, it, vi } from 'vitest';
import type { ApiSessionClient } from '@/api/apiSession';
import type { Metadata } from '@/api/types';
import { SharedCodexProjection } from './projection';

function fixture(parentThreadId?: string, deferWrites = false) {
    let metadata: Metadata = { path: '/repo', host: 'test', flavor: 'codex', name: 'Manual name' };
    const queued: Array<(value: Metadata) => Metadata> = [];
    const update = vi.fn((fn: (value: Metadata) => Metadata) => {
        if (deferWrites) queued.push(fn);
        else metadata = fn(metadata);
    });
    const send = vi.fn();
    const committed = vi.fn(async (_id: string) => {});
    const session = {
        getMetadata: () => metadata, updateMetadata: update, sendAgentMessage: send,
        sendUserMessage() {}
    } as unknown as ApiSessionClient;
    return {
        projection: new SharedCodexProjection(session, 'thread', committed, parentThreadId),
        metadata: () => metadata, update, send, committed,
        flush: () => { for (const fn of queued.splice(0)) metadata = fn(metadata); }
    };
}

function titleItem(id: string, title: string) {
    return { id, type: 'mcpToolCall', server: 'hapi', tool: 'change_title', arguments: { title },
        status: 'completed', result: { content: [{ type: 'text', text: 'Successfully changed chat title' }], isError: false } };
}
function params(item: unknown, turnId = 'turn') { return { threadId: 'thread', turnId, item }; }
function history(...items: unknown[]) { return { turns: [{ id: 'turn', status: 'completed', items }] }; }

describe('shared Codex titles', () => {
    it('keeps a user lock on live tool completions and historical title projection', async () => {
        const f = fixture()
        f.update(metadata => ({ ...metadata, titleLocked: true }))
        await f.projection.notification('item/completed', params(titleItem('locked', 'Agent')))
        await f.projection.history(history(titleItem('old-locked', 'Historical')))
        expect(f.metadata()).toMatchObject({ name: 'Manual name', titleLocked: true })
    })

    it('never restores inherited title tools onto a fork, while a new live rename still works', async () => {
        const f = fixture();
        f.update(metadata => ({ ...metadata, name: undefined, forkedFrom: 'parent' }));
        await f.projection.history(history(titleItem('inherited', 'Old parent title')));
        expect(f.metadata().name).toBeUndefined();
        await f.projection.notification('item/completed', params(titleItem('new', 'New child title'), 'new-turn'));
        expect(f.metadata().name).toBe('New child title');
    });

    it('protects a fork title lock from a new live rename', async () => {
        const f = fixture();
        f.update(metadata => ({ ...metadata, name: undefined, forkedFrom: 'parent', titleLocked: true,
            summary: { text: 'Fork: Current title', updatedAt: 1 } }));
        await f.projection.notification('item/completed', params(titleItem('new', 'Unexpected')));
        expect(f.metadata().name).toBeUndefined();
        expect(f.metadata().summary?.text).toBe('Fork: Current title');
    });

    it('rechecks fork ownership when a cold replay metadata write was queued', async () => {
        const f = fixture(undefined, true);
        f.update(metadata => ({ ...metadata, name: undefined })); f.flush();
        await f.projection.history(history(titleItem('old', 'Old parent title')));
        const rename = f.update.mock.calls.at(-1)![0];
        expect(rename({ path: '/repo', host: 'test', forkedFrom: 'parent' }).name).toBeUndefined();
    });
    it('restores a title the child made when its replay arrives without a live event', async () => {
        const f = fixture();
        f.update(metadata => ({ ...metadata, name: undefined, forkedFrom: 'parent' }));
        const inherited = { id: 'inherited-turn', status: 'completed', items: [titleItem('inherited', 'Old parent title')] };
        // Bind-time snapshot: only the inherited chain.
        await f.projection.history({ turns: [inherited] });
        expect(f.metadata().name).toBeUndefined();
        // Reconnect replay: the child's own completed change_title call.
        await f.projection.history({ turns: [
            inherited,
            { id: 'child-turn', status: 'completed', items: [titleItem('child-title', 'Child title after replay')] }
        ] });
        expect(f.metadata().name).toBe('Child title after replay');
    });

    it('does not adopt an inherited title after an empty cold-resume response', async () => {
        const f = fixture();
        f.update(metadata => ({ ...metadata, name: undefined, forkedFrom: 'parent' }));
        // Cold resume answers with excludeTurns, then the full read arrives.
        await f.projection.history({ turns: [] });
        await f.projection.history({ turns: [
            { id: 'inherited-turn', status: 'completed', items: [titleItem('inherited', 'Old parent title')] },
            { id: 'child-turn', status: 'completed', items: [titleItem('child-title', 'Child title')] }
        ] });
        expect(f.metadata().name).toBeUndefined();
    });

    it('renames via metadata.name so a spawn name does not hide change_title', async () => {
        const f = fixture();
        const item = titleItem('title', ' Remote title ');
        await f.projection.notification('item/started', params(item));
        expect(f.update).not.toHaveBeenCalled();
        // Completion may omit the arguments already sent at start.
        await f.projection.notification('item/completed', params({ ...item, arguments: undefined }));
        expect(f.metadata()).toMatchObject({ name: 'Remote title' });
        expect(f.metadata().summary).toBeUndefined();
        expect(f.send.mock.calls.map(([body]) => body.type)).toEqual(['tool-call', 'tool-call-result']);
        expect(f.update).toHaveBeenCalledTimes(1);
        await f.projection.notification('item/completed', params(item));
        f.projection.reset();
        await f.projection.history(history(item));
        await f.projection.notification('item/completed', params(item));
        expect(f.update).toHaveBeenCalledTimes(1);
    });

    it('handles a complete item without a start and orders successive titles across deferred writes', async () => {
        const f = fixture(undefined, true);
        // Start without a spawn name so successive renames are visible on name.
        f.update(metadata => {
            const { name: _ignored, ...rest } = metadata;
            return rest as Metadata;
        });
        f.update.mockClear();
        await f.projection.notification('item/completed', params(titleItem('first', 'First')));
        await f.projection.notification('item/completed', params(titleItem('second', 'Second')));
        f.flush();
        expect(f.metadata().name).toBe('Second');
    });

    it.each([
        { status: 'failed' }, { status: 'cancelled' }, { status: 'inProgress' },
        { error: { message: 'failed' } }, { result: { Err: 'failed' } },
        { result: { isError: true } }, { result: { Ok: { isError: true } } },
        { result: null }, { arguments: { title: '   ' } },
        { server: 'other' }, { tool: 'other' }
    ])('ignores unsuccessful or unrelated tools: %j', async overrides => {
        const f = fixture();
        const item = { ...titleItem('title', 'Wrong'), ...overrides };
        await f.projection.notification('item/started', params(item));
        await f.projection.notification('item/completed', params(item));
        await f.projection.history(history(item));
        expect(f.update).not.toHaveBeenCalled();
    });

    it('isolates child and sibling titles from the root metadata', async () => {
        const child = fixture('parent');
        const item = titleItem('title', 'Child title');
        await child.projection.notification('item/started', params(item));
        await child.projection.notification('item/completed', params(item));
        await child.projection.history(history(item));
        expect(child.update).not.toHaveBeenCalled();
        expect(child.send.mock.calls[0][0].type).toBe('agent-run-trace');
        const root = fixture();
        await root.projection.notification('item/completed', { ...params(item), threadId: 'sibling' });
        expect(root.update).not.toHaveBeenCalled();
    });

    it('restores only the last successful historical title and does not replay earlier names', async () => {
        const f = fixture();
        f.update(metadata => {
            const { name: _ignored, ...rest } = metadata;
            return rest as Metadata;
        });
        f.update.mockClear();
        const first = titleItem('first', 'First');
        const last = titleItem('last', 'Last');
        const snapshot = history(first, last, { ...titleItem('failed', 'Failed'), result: { isError: true } });
        await f.projection.history(snapshot);
        expect(f.metadata().name).toBe('Last');
        expect(f.update).toHaveBeenCalledTimes(1);
        f.projection.reset();
        await f.projection.history(snapshot);
        await f.projection.notification('item/completed', params(first));
        expect(f.metadata().name).toBe('Last');
        expect(f.update).toHaveBeenCalledTimes(1);
    });

    it('never overwrites an existing display title during a cold history replay', async () => {
        const f = fixture();
        f.update(metadata => ({ ...metadata, summary: { text: 'Existing', updatedAt: 123 } }));
        f.update.mockClear();
        await f.projection.history(history(titleItem('old', 'Old')));
        expect(f.update).not.toHaveBeenCalled();
        expect(f.metadata().name).toBe('Manual name');
        expect(f.metadata().summary).toEqual({ text: 'Existing', updatedAt: 123 });
    });

    it('keeps pending inputs from an active snapshot for a later argument-less completion', async () => {
        const f = fixture();
        const item = { ...titleItem('title', 'Resumed'), status: 'inProgress', result: null };
        await f.projection.history({ turns: [{ id: 'turn', status: 'inProgress', items: [item] }] });
        expect(f.update).not.toHaveBeenCalled();
        await f.projection.notification('item/completed', params({ ...titleItem('title', 'unused'), arguments: undefined }));
        expect(f.metadata().name).toBe('Resumed');
    });

    it('does not roll back a live title when a suspended replay or queued metadata callback resumes', async () => {
        const f = fixture(undefined, true);
        f.update(metadata => {
            const { name: _ignored, ...rest } = metadata;
            return rest as Metadata;
        });
        f.update.mockClear();
        let release!: () => void;
        f.committed.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
        const replay = f.projection.history(history(
            { id: 'user', type: 'userMessage', content: [{ type: 'text', text: 'hello' }] },
            titleItem('old', 'Old')
        ));
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        await f.projection.notification('item/completed', params(titleItem('live', 'Live'), 'next'));
        release(); await replay;
        f.flush();
        expect(f.metadata().name).toBe('Live');

        const queued = fixture(undefined, true);
        queued.update(metadata => {
            const { name: _ignored, ...rest } = metadata;
            return rest as Metadata;
        });
        queued.update.mockClear();
        await queued.projection.history(history(titleItem('old', 'Old')));
        await queued.projection.notification('item/completed', params(titleItem('live', 'Live'), 'next'));
        queued.flush();
        expect(queued.metadata().name).toBe('Live');
    });
});
