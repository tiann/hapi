import { describe, expect, it, vi } from 'vitest';
import {
    AcpDelivery,
    AcpRecoveryAttempt,
    runWithAcpChildRecovery,
    UnverifiedAcpWriter
} from './acpChildRecovery';

describe('AcpRecoveryAttempt', () => {
    it('keeps a transport loss distinct from a confirmed child exit', async () => {
        const attempt = new AcpRecoveryAttempt();
        expect(attempt.observeLoss(new Error('EPIPE'), false)).toBe(true);
        expect(attempt.observeLoss(new Error('exited'), true)).toBe(false);
        expect(attempt.childExited).toBe(true);
        await expect(attempt.startup(async () => 1)).resolves.toBe(1);
    });

    it('cancels startup work after a loss and disposes late resources', async () => {
        const attempt = new AcpRecoveryAttempt();
        attempt.markSessionLoaded();
        const disposeLate = vi.fn();
        let release!: (value: number) => void;
        const pending = new Promise<number>(resolve => { release = resolve; });
        const running = attempt.startup(() => pending, disposeLate);
        attempt.observeLoss(new Error('child exited'), true);
        await expect(running).rejects.toThrow('child exited');
        release(1);
        await Promise.resolve();
        await Promise.resolve();
        expect(disposeLate).toHaveBeenCalledOnce();
    });

    it('aborts startup work on terminal exit request', async () => {
        const attempt = new AcpRecoveryAttempt();
        attempt.markSessionLoaded();
        let release!: (value: number) => void;
        const pending = new Promise<number>(resolve => { release = resolve; });
        const running = attempt.startup(() => pending);
        attempt.abortStartup(new Error('exit requested'));
        await expect(running).rejects.toThrow('exit requested');
        release(1);
    });
});

describe('AcpDelivery', () => {
    it('requeues input that was never handed to the transport', () => {
        const requeue = vi.fn(() => true);
        const commit = vi.fn();
        const release = vi.fn();
        const delivery = new AcpDelivery({ commit, requeue, release });
        delivery.finish(true);
        expect(requeue).toHaveBeenCalledOnce();
        expect(commit).not.toHaveBeenCalled();
        expect(release).not.toHaveBeenCalled();
    });

    it('commits only once after dispatch and does not requeue afterwards', () => {
        const requeue = vi.fn(() => true);
        const commit = vi.fn();
        const release = vi.fn();
        const delivery = new AcpDelivery({ commit, requeue, release });
        delivery.commit();
        delivery.commit();
        delivery.finish(true);
        expect(commit).toHaveBeenCalledOnce();
        expect(requeue).not.toHaveBeenCalled();
        expect(release).not.toHaveBeenCalled();
    });
});

describe('runWithAcpChildRecovery', () => {
    function adapter(exitReasons: Array<{ reason: 'exit' | 'switch'; recover: boolean }>, restartAllowance = { value: true }) {
        const launched: Array<{ isRecoveryAttempt: boolean }> = [];
        let index = 0;
        const failures: string[] = [];
        const stops: Array<() => void> = [];
        return {
            launched,
            failures,
            stops,
            adapter: {
                create(hooks: { isRecoveryAttempt: boolean }) {
                    launched.push(hooks);
                    const entry = exitReasons[index++] ?? { reason: 'exit' as const, recover: false };
                    return { launch: async () => entry.reason, shouldRecoverUnexpectedChildExit: entry.recover };
                },
                installRecoveryHandlers(stop: () => void) { stops.push(stop); },
                onRecoveryReady() {},
                onFailure(message: string) { failures.push(message); },
                consumeRestartAllowance() {
                    if (!restartAllowance.value) return false;
                    restartAllowance.value = false;
                    return true;
                },
                hasExitIntent() { return false; }
            }
        };
    }

    it('restarts once after a confirmed child exit', async () => {
        const fixture = adapter([
            { reason: 'exit', recover: true },
            { reason: 'exit', recover: false }
        ]);
        await expect(runWithAcpChildRecovery(fixture.adapter)).resolves.toBe('exit');
        expect(fixture.launched.map(entry => entry.isRecoveryAttempt)).toEqual([false, true]);
        expect(fixture.stops.length).toBeGreaterThan(0);
    });

    it('does not restart when only the transport was lost', async () => {
        const fixture = adapter([{ reason: 'exit', recover: false }]);
        await runWithAcpChildRecovery(fixture.adapter);
        expect(fixture.launched).toHaveLength(1);
    });

    it('does not restart a replacement that also dies', async () => {
        const fixture = adapter([
            { reason: 'exit', recover: true },
            { reason: 'exit', recover: false }
        ]);
        fixture.adapter.create = hooks => {
            fixture.launched.push(hooks);
            return { launch: async () => 'exit', shouldRecoverUnexpectedChildExit: fixture.launched.length === 1 };
        };
        await runWithAcpChildRecovery(fixture.adapter);
        expect(fixture.launched).toHaveLength(2);
    });

    it('reports an unverified writer instead of starting a replacement', async () => {
        const fixture = adapter([]);
        fixture.adapter.create = hooks => {
            fixture.launched.push(hooks);
            return {
                launch: async () => {
                    if (hooks.isRecoveryAttempt) throw new UnverifiedAcpWriter();
                    return 'exit';
                },
                shouldRecoverUnexpectedChildExit: !hooks.isRecoveryAttempt
            };
        };
        await expect(runWithAcpChildRecovery(fixture.adapter)).resolves.toBe('exit');
        expect(fixture.launched).toHaveLength(2);
        expect(fixture.failures[0]).toContain('OpenCode recovery failed');
    });

    it('keeps Stop nonterminal by not restarting again', async () => {
        const fixture = adapter([{ reason: 'exit', recover: true }]);
        fixture.adapter.create = hooks => {
            fixture.launched.push(hooks);
            return {
                launch: async () => {
                    if (hooks.isRecoveryAttempt) fixture.stops[0]?.();
                    return 'exit';
                },
                shouldRecoverUnexpectedChildExit: true
            };
        };
        await expect(runWithAcpChildRecovery(fixture.adapter)).resolves.toBe('exit');
        expect(fixture.launched).toHaveLength(2);
    });
});
