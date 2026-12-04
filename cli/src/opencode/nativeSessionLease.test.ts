import { describe, expect, it } from 'vitest';
import { NativeSessionLease, OPENCODE_RECOVERY_HANDOFF_REFUSAL } from './nativeSessionLease';
import { OpenCodeRuntimeGate } from './rewind';

describe('NativeSessionLease', () => {
    it('refuses every handoff while recovery is pending', () => {
        const lease = new NativeSessionLease();
        expect(() => lease.assertHandoffAllowed()).not.toThrow();
        expect(lease.recoveryGeneration).toBe(0);
        lease.setRecoveryPending(true);
        expect(lease.recoveryGeneration).toBe(1);
        lease.setRecoveryPending(true);
        expect(lease.recoveryGeneration).toBe(1);
        expect(() => lease.assertHandoffAllowed()).toThrow(OPENCODE_RECOVERY_HANDOFF_REFUSAL);
        lease.setRecoveryPending(false);
        expect(lease.recoveryGeneration).toBe(1);
        expect(() => lease.assertHandoffAllowed()).not.toThrow();
    });
});

describe('OpenCodeRuntimeGate recovery fence', () => {
    it('shares one refusal with local entry and handoff', () => {
        const gate = new OpenCodeRuntimeGate();
        gate.setRecoveryPending(true);
        expect(gate.recoveryPending).toBe(true);
        expect(() => gate.assertHandoffAllowed()).toThrow(OPENCODE_RECOVERY_HANDOFF_REFUSAL);
        expect(() => gate.enterLocalRuntime(undefined)).toThrow(OPENCODE_RECOVERY_HANDOFF_REFUSAL);
        gate.setRecoveryPending(false);
        expect(() => gate.enterLocalRuntime(undefined)).not.toThrow();
    });
});
