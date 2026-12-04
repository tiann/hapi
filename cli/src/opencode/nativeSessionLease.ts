export const OPENCODE_RECOVERY_HANDOFF_REFUSAL =
    'OpenCode is recovering. If you pressed Stop, send a message to resume, then try again.';

export const OPENCODE_RECOVERY_INPUT_REFUSAL =
    'OpenCode is recovering; send it again in a moment.';

export class OpenCodeHandoffRefusedError extends Error {}

/** One shared answer to "may another component take over this session?". */
export class NativeSessionLease {
    private _recoveryPending = false;
    private _recoveryGeneration = 0;
    private _fenceReason: string | null = null;
    private _hasRestarted = false;
    private _exitIntent = false;
    private _terminalExitArchiveReason: string | null = null;
    private readonly exitRequest = new AbortController();

    get recoveryPending(): boolean { return this._recoveryPending; }
    get recoveryGeneration(): number { return this._recoveryGeneration; }
    get fenced(): boolean { return this._fenceReason !== null; }
    get fenceReason(): string | null { return this._fenceReason; }
    get sessionExit(): AbortSignal { return this.exitRequest.signal; }
    get hasRestartAllowance(): boolean { return !this._hasRestarted; }
    get exitIntent(): boolean { return this._exitIntent; }
    get terminalExitArchiveReason(): string | null { return this._terminalExitArchiveReason; }

    consumeRestartAllowance(): boolean {
        if (this._hasRestarted) return false;
        this._hasRestarted = true;
        return true;
    }

    recordExitIntent(): void {
        this._exitIntent = true;
        this.requestSessionExit();
    }

    setRecoveryPending(pending: boolean): void {
        if (pending && !this._recoveryPending) {
            this._recoveryGeneration += 1;
        }
        this._recoveryPending = pending;
    }

    /** A failed recovery leaves the session open but refuses writers until an explicit stop. */
    markFenced(reason: string): void {
        this._fenceReason = reason;
        this._recoveryPending = false;
    }

    markTerminalExitArchiveReason(reason: string): void {
        this._terminalExitArchiveReason = reason;
    }

    requestSessionExit(): void { this.exitRequest.abort(); }

    waitForSessionExit(): Promise<void> {
        if (this.exitRequest.signal.aborted) return Promise.resolve();
        return new Promise(resolve => {
            this.exitRequest.signal.addEventListener('abort', () => resolve(), { once: true });
        });
    }

    assertSessionOpen(): void {
        if (this._fenceReason) throw new OpenCodeHandoffRefusedError(this._fenceReason);
        // Handoff must wait until recovery has established the replacement writer.
        if (this._recoveryPending) throw new OpenCodeHandoffRefusedError(OPENCODE_RECOVERY_HANDOFF_REFUSAL);
    }

    assertHandoffAllowed(): void {
        this.assertSessionOpen();
    }
}
