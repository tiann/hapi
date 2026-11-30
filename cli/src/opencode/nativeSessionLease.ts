export const OPENCODE_RECOVERY_HANDOFF_REFUSAL =
    'OpenCode is recovering. If you pressed Stop, send a message to resume, then try again.';

export class OpenCodeHandoffRefusedError extends Error {}

/** One shared answer to "may another component take over this session?". */
export class NativeSessionLease {
    private _recoveryPending = false;

    get recoveryPending(): boolean { return this._recoveryPending; }

    setRecoveryPending(pending: boolean): boolean {
        const was = this._recoveryPending;
        this._recoveryPending = pending;
        return pending && !was;
    }

    assertSessionOpen(): void {
        if (this._recoveryPending) throw new OpenCodeHandoffRefusedError(OPENCODE_RECOVERY_HANDOFF_REFUSAL);
    }

    assertHandoffAllowed(): void {
        this.assertSessionOpen();
    }
}
