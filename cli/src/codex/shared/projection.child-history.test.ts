import { describe, expect, it, vi } from 'vitest';
import type { ApiSessionClient } from '@/api/apiSession';
import { SharedCodexProjection } from './projection';

function fixture() {
    const send = vi.fn();
    const session = { getMetadata: () => ({}), sendAgentMessage: send } as unknown as ApiSessionClient;
    const projection = new SharedCodexProjection(session, 'child', async () => {}, 'root');
    const history = (status: string) => ({ id: 'child', turns: [{ id: 'old-turn', status,
        items: [{ id: 'answer', type: 'agentMessage', text: 'Finished yesterday.' }] }] });
    const updates = () => send.mock.calls.map(([body]) => body).filter(body => body.type === 'agent-run-update');
    return { send, projection, history, updates };
}

describe('imported child lifecycle', () => {
    it('deduplicates a detailed native error and its recovered failure across attachments', async () => {
        const persisted = new Map<string, Record<string, unknown>>();
        const session = { getMetadata: () => ({}), sendAgentMessage: (body: Record<string, unknown>, id: string) => {
            if (!persisted.has(id)) persisted.set(id, body);
        } } as unknown as ApiSessionClient;
        const attach = () => new SharedCodexProjection(session, 'child', async () => {}, 'root');
        const error = { message: 'Connection refused' };
        await attach().notification('error', { threadId: 'child', turnId: 'first', error, willRetry: false });
        await attach().history({ id: 'child', turns: [{ id: 'first', status: 'failed', error, items: [] }] });
        const errors = () => [...persisted.values()].filter(row => row.type === 'agent-run-trace');
        expect(errors()).toHaveLength(1);
        expect(errors()[0]).toMatchObject({ message: { message: 'Codex error: Connection refused', turn_id: 'first' } });
        // Different turns and different details still deserve their own rows.
        await attach().notification('error', { threadId: 'child', turnId: 'second', error, willRetry: false });
        await attach().notification('error', { threadId: 'child', turnId: 'first', error: { message: 'Timed out' }, willRetry: false });
        expect(errors()).toHaveLength(3);
    });
    it.each(['reset', 'resetAfterHubReconnect'] as const)('retains turn ordering while %s waits for replacement history', async reset => {
        const persisted = new Map<string, Record<string, unknown>>();
        const session = { getMetadata: () => ({}), sendAgentMessage: (body: Record<string, unknown>, id: string) => {
            if (!persisted.has(id)) persisted.set(id, body);
        } } as unknown as ApiSessionClient;
        const projection = new SharedCodexProjection(session, 'child', async () => {}, 'root');
        const snapshot = { id: 'child', turns: [
            { id: 'old', status: 'completed', items: [] }, { id: 'new', status: 'failed', items: [] }
        ] };
        await projection.history(snapshot);
        projection[reset]();
        // A notification whose trace read was pending drains during reconnect.
        await projection.notification('turn/started', { threadId: 'child', turn: { id: 'old', status: 'inProgress' } });
        await projection.history(snapshot);
        const updates = [...persisted.values()].filter(row => row.type === 'agent-run-update');
        expect(updates).toHaveLength(1);
        expect(updates[0]).toMatchObject({ agentTurnId: 'new', status: 'failed' });
    });
    it('does not add a generic history failure before a detailed native failure', async () => {
        const { projection, history, send } = fixture();
        await projection.history(history('failed'));
        await projection.notification('turn/completed', { threadId: 'child', turn: {
            id: 'old-turn', status: 'failed', error: { message: 'Connection refused' }
        } });
        const errors = send.mock.calls.map(([body]) => body).filter(body =>
            body.type === 'agent-run-trace' && body.message?.message?.startsWith('Codex error:'));
        expect(errors).toHaveLength(1);
        expect(errors[0].message.message).toBe('Codex error: Connection refused');
    });
    it('keeps queued and replayed parent tool statuses distinct from the grandchild lifecycle', async () => {
        const persisted = new Map<string, Record<string, unknown>>();
        const session = { getMetadata: () => ({}), sendAgentMessage: (body: Record<string, unknown>, id: string) => {
            if (!persisted.has(id)) persisted.set(id, body);
        } } as unknown as ApiSessionClient;
        const spawn = { id: 'spawn', type: 'collabAgentToolCall', status: 'completed', tool: 'spawnAgent',
            agentsStates: { grandchild: { status: 'pendingInit', message: 'Original task' } } };
        for (let attachment = 0; attachment < 2; attachment++) {
            await new SharedCodexProjection(session, 'grandchild', async () => {}, 'parent').history({
                id: 'grandchild', turns: [{ id: 'child-turn', status: 'completed', items: [] }]
            });
            const parent = new SharedCodexProjection(session, 'parent', async () => {}, 'root');
            await parent.notification('item/completed', { threadId: 'parent', turnId: 'parent-turn', item: spawn });
            await parent.history({
                id: 'parent', turns: [{ id: 'parent-turn', status: 'completed', items: [spawn] }]
            });
        }
        const updates = [...persisted.values()].filter(row => row.type === 'agent-run-update' && row.agentId === 'grandchild');
        expect(updates[0]).toMatchObject({ status: 'completed', agentTurnId: 'child-turn' });
        expect(updates.slice(1)).toHaveLength(2);
        expect(updates.slice(1).every(row => row.status === 'running' && !row.agentTurnId)).toBe(true);
    });
    it('fills a recovered terminal start from a delayed native start without reopening the turn', async () => {
        const { projection, history, updates } = fixture();
        const snapshot = history('completed');
        Object.assign(snapshot.turns[0], { completedAt: 102 });
        await projection.history(snapshot);
        await projection.notification('turn/started', { threadId: 'child', turn: {
            id: 'old-turn', status: 'inProgress', startedAt: 100, completedAt: null
        } });
        expect(updates()).toHaveLength(2);
        expect(updates()[0]).toMatchObject({ status: 'completed', startedAt: null, completedAt: 102_000 });
        expect(updates()[1]).toMatchObject({ status: 'completed', startedAt: 100_000 });
        expect(updates()[1]).not.toHaveProperty('completedAt');
    });
    it('backfills newly available snapshot timing across attachments without duplicating unchanged rows', async () => {
        const persisted = new Map<string, Record<string, unknown>>();
        const session = { getMetadata: () => ({}), sendAgentMessage: (body: Record<string, unknown>, id: string) => {
            if (!persisted.has(id)) persisted.set(id, body);
        } } as unknown as ApiSessionClient;
        for (const timing of [{}, { startedAt: 100, completedAt: 102 }, { startedAt: 100, completedAt: 102 }]) {
            await new SharedCodexProjection(session, 'child', async () => {}, 'root').history({
                id: 'child', turns: [{ id: 'turn', status: 'completed', items: [], ...timing }]
            });
        }
        expect(persisted.size).toBe(2);
        expect([...persisted.values()].at(-1)).toMatchObject({ status: 'completed', startedAt: 100_000, completedAt: 102_000 });
    });
    it.each([['completed', 'completed'], ['failed', 'failed'], ['interrupted', 'failed']])(
        'restores %s children and deduplicates repeated history', async (status, expected) => {
            const { projection, history, updates } = fixture();
            await projection.history(history(status));
            await projection.history(history(status));
            expect(updates()).toMatchObject([{ agentId: 'child', agentTurnId: 'old-turn', status: expected, completedAt: null }]);
            expect(updates()).toHaveLength(1);
        }
    );
    it('restores Running when a previously completed child started another turn while detached', async () => {
        const { projection, history, updates } = fixture();
        const snapshot = history('completed');
        await projection.history(snapshot);
        projection.reset();
        snapshot.turns.push({ id: 'new-turn', status: 'inProgress',
            items: [{ id: 'partial', type: 'agentMessage', text: 'Still working.' }] });
        await projection.history(snapshot);
        expect(updates().at(-1)).toMatchObject({ status: 'running', agentTurnId: 'new-turn', startedAt: null, completedAt: null });
    });
    it('uses native turn timestamps instead of the time of history import', async () => {
        const { projection, history, updates } = fixture();
        const snapshot = history('completed');
        Object.assign(snapshot.turns[0], { startedAt: 1_700_000_000, completedAt: 1_700_000_003 });
        await projection.history(snapshot);
        expect(updates()).toMatchObject([{ startedAt: 1_700_000_000_000, completedAt: 1_700_000_003_000 }]);
    });
    it.each([null, -1, Infinity, '1700000000'])('leaves invalid native timing %s unknown', async timestamp => {
        const { projection, history, updates } = fixture();
        const snapshot = history('completed');
        Object.assign(snapshot.turns[0], { startedAt: timestamp, completedAt: timestamp });
        await projection.history(snapshot);
        expect(updates()).toMatchObject([{ startedAt: null, completedAt: null }]);
    });
    it('does not overwrite a newer live turn with an older completed snapshot', async () => {
        const { projection, history, updates } = fixture();
        await projection.notification('turn/started', { threadId: 'child', turn: { id: 'new-turn', status: 'inProgress' } });
        await projection.history(history('completed'));
        expect(updates()).toMatchObject([{ status: 'running' }]);
        expect(updates()).toHaveLength(1);
    });
    it.each(['before', 'during'])('recovers terminal history when a start arrives %s replay', async delivery => {
        for (const liveId of ['previous', 'latest']) {
            const { projection, send, updates } = fixture();
            const start = () => projection.notification('turn/started', { threadId: 'child', turn: { id: liveId, status: 'inProgress' } });
            if (delivery === 'before') await start();
            else send.mockImplementationOnce(() => { void start(); });
            await projection.history({ id: 'child', turns: [
                { id: 'previous', status: 'completed', items: [] },
                { id: 'latest', status: 'completed', items: [{ id: 'answer', type: 'agentMessage', text: 'Done' }] }
            ] });
            expect(updates().at(-1)).toMatchObject({ agentTurnId: 'latest', status: 'completed' });
        }
    });
    it('does not reopen a live completed turn with its older active snapshot', async () => {
        const { projection, history, updates } = fixture();
        await projection.notification('turn/completed', { threadId: 'child', turn: { id: 'old-turn', status: 'completed' } });
        await projection.history(history('inProgress'));
        expect(updates()).toHaveLength(2);
        expect(updates().at(-1)).toMatchObject({ status: 'completed', startedAt: null });
        expect(updates().at(-1)).not.toHaveProperty('completedAt');
    });
    it('keeps superseded failure details without replacing the latest child status', async () => {
        const { projection, send, updates } = fixture();
        await projection.history({ id: 'child', turns: [
            { id: 'old', status: 'failed', items: [] }, { id: 'new', status: 'inProgress', items: [] }
        ] });
        await projection.notification('turn/completed', { threadId: 'child', turn: {
            id: 'old', status: 'failed', error: { message: 'Earlier task could not connect' }
        } });
        expect(updates()).toHaveLength(1);
        expect(updates()[0]).toMatchObject({ agentTurnId: 'new', status: 'running' });
        expect(send.mock.calls.map(([body]) => body)).toContainEqual(expect.objectContaining({
            type: 'agent-run-trace', message: expect.objectContaining({ type: 'message', message: 'Codex error: Earlier task could not connect' })
        }));
    });
    it('preserves explicit unknown timing when completion arrives during active history replay', async () => {
        const { projection, history, updates, send } = fixture();
        const snapshot = history('inProgress');
        Object.assign(snapshot.turns[0].items[0], { status: 'completed' });
        await projection.notification('turn/started', { threadId: 'child', turn: { id: 'old-turn', status: 'inProgress' } });
        send.mockImplementationOnce(() => { void projection.notification('turn/completed', { threadId: 'child', turn: {
            id: 'old-turn', status: 'completed', completedAt: 102
        } }); });
        await projection.history(snapshot);
        expect(updates().at(-2)).toMatchObject({ status: 'completed', completedAt: 102_000 });
        expect(updates().at(-1)).toMatchObject({ status: 'completed', startedAt: null });
        expect(updates().at(-1)).not.toHaveProperty('completedAt');
    });
    it('does not replace a later recovered turn with an older snapshot', async () => {
        const { projection, history, updates } = fixture();
        const old = history('completed');
        await projection.history({ id: 'child', turns: [...old.turns, { id: 'later', status: 'inProgress', items: [] }] });
        await projection.history(old);
        expect(updates()).toHaveLength(1);
        expect(updates().at(-1)).toMatchObject({ agentTurnId: 'later', status: 'running' });
    });
    it('does not consume live completion IDs when initial history is ahead of queued turns', async () => {
        const { projection, updates } = fixture();
        const turns = [{ id: 'first', status: 'completed', items: [] }, { id: 'last', status: 'failed', items: [] }];
        await projection.history({ id: 'child', turns });
        for (const turn of turns) {
            await projection.notification('turn/started', { threadId: 'child', turn: { ...turn, status: 'inProgress' } });
            await projection.notification('turn/completed', { threadId: 'child', turn });
        }
        expect(updates().at(-1)).toMatchObject({ agentTurnId: 'last', status: 'failed' });
    });
    it.each(['completed', 'failed', 'inProgress'])('keeps recovered %s status if queued delivery stops before completion', async status => {
        const persisted = new Map<string, Record<string, unknown>>();
        const session = { getMetadata: () => ({}), sendAgentMessage: (body: Record<string, unknown>, id: string) => {
            // The hub deduplicates stable IDs without moving their original rows.
            if (!persisted.has(id)) persisted.set(id, body);
        } } as unknown as ApiSessionClient;
        const attach = () => new SharedCodexProjection(session, 'child', async () => {}, 'root');
        const snapshot = { id: 'child', turns: [
            { id: 'previous', status: 'completed', items: [] }, { id: 'latest', status, items: [] }
        ] };
        const queued = [
            ['turn/started', 'previous', 'inProgress'], ['turn/completed', 'previous', 'completed'],
            ['turn/started', 'latest', 'inProgress']
        ];
        let projection = attach();
        await projection.history(snapshot);
        for (const [method, id, queuedStatus] of queued) {
            await projection.notification(method, { threadId: 'child', turn: { id, status: queuedStatus } });
            // Stop before the latest completion and attach a fresh worker.
            projection = attach();
            await projection.history(snapshot);
            const updates = [...persisted.values()].filter(row => row.type === 'agent-run-update');
            expect(updates.at(-1)).toMatchObject({ agentTurnId: 'latest', status: status === 'inProgress' ? 'running' : status });
        }
        if (status !== 'inProgress') {
            await projection.notification('turn/completed', { threadId: 'child', turn: {
                id: 'latest', status, startedAt: 100, completedAt: 102
            } });
            expect([...persisted.values()].filter(row => row.type === 'agent-run-update').at(-1))
                .toMatchObject({ startedAt: 100_000, completedAt: 102_000 });
        }
    });
    it.each(['reset', 'resetAfterHubReconnect'] as const)('restores terminal status after %s', async reset => {
        const { projection, history, updates, send } = fixture();
        await projection.notification('turn/started', { threadId: 'child', turn: { id: 'old-turn', status: 'inProgress' } });
        projection[reset](); send.mockClear();
        await projection.history(history('completed'));
        expect(updates()).toMatchObject([{ status: 'completed' }]);
    });
});
