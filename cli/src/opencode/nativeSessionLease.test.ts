import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_RPC_TIMEOUT_MS } from '@hapi/protocol/rpcMethods';
import { NativeSessionLease, OPENCODE_RECOVERY_HANDOFF_REFUSAL } from './nativeSessionLease';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('NativeSessionLease', () => {
    it('refuses a handoff for the whole Switch writer-verification window and allows it once verified', () => {
        const lease = new NativeSessionLease();
        lease.beginGeneration();
        expect(() => lease.assertHandoffAllowed()).not.toThrow();

        // The Switch is recorded synchronously, before any writer proof.
        lease.requestSwitch();
        expect(() => lease.assertHandoffAllowed()).toThrow(OPENCODE_RECOVERY_HANDOFF_REFUSAL);
        lease.beginVerification();
        expect(() => lease.assertHandoffAllowed()).toThrow(OPENCODE_RECOVERY_HANDOFF_REFUSAL);

        lease.onSwitchSettled(true);
        expect(() => lease.assertHandoffAllowed()).not.toThrow();
    });

    it('refuses reuse of the native id until the writer capture is complete and proven gone', () => {
        const lease = new NativeSessionLease();
        lease.beginGeneration();
        lease.setWriter([{ pid: 10, startMarker: 'a' }], false);
        expect(lease.canReuseNativeSession()).toBe(false);

        lease.setWriter([{ pid: 10, startMarker: 'a' }], true);
        expect(lease.canReuseNativeSession()).toBe(true);

        // An incomplete capture that cannot be proven takes the terminal path.
        lease.markUnfenced();
        expect(lease.canReuseNativeSession()).toBe(false);
    });

    it('scopes every piece of evidence to one generation', () => {
        const lease = new NativeSessionLease();
        lease.beginGeneration();
        lease.markLoaded();
        lease.markReady();
        lease.markLost(new Error('child exited'));
        lease.requestSwitch();
        lease.beginVerification();

        lease.beginGeneration();
        expect(lease.generation).toBe(2);
        expect(lease.phase).toBe('starting');
        expect(lease.handoff).toBe('none');
        expect(lease.canResume).toBe(false);
        expect(lease.loss).toBeNull();
        expect(lease.writer).toEqual([]);
        expect(lease.captureComplete).toBe(false);
    });

    it('fences handoff for a live or settled Clear and unfences an expired unsettled lease', () => {
        const lease = new NativeSessionLease();
        lease.beginGeneration();

        lease.admitClear('c1');
        expect(() => lease.assertHandoffAllowed()).toThrow('OpenCode Clear is in progress.');
        lease.commitClear('c1');
        expect(() => lease.assertHandoffAllowed()).toThrow('OpenCode Clear is in progress.');

        // A settlement that never arrives expires the lease and unfences.
        vi.advanceTimersByTime(DEFAULT_RPC_TIMEOUT_MS + 1);
        expect(() => lease.assertHandoffAllowed()).not.toThrow();

        // A settled Clear keeps the source fenced until it exits.
        lease.admitClear('c2');
        lease.commitClear('c2');
        lease.settleClear('c2');
        expect(() => lease.assertHandoffAllowed()).toThrow('OpenCode Clear is in progress.');
        vi.advanceTimersByTime(DEFAULT_RPC_TIMEOUT_MS + 1);
        expect(() => lease.assertHandoffAllowed()).toThrow('OpenCode Clear is in progress.');
    });
});