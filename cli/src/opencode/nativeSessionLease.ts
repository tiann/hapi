export const OPENCODE_RECOVERY_HANDOFF_REFUSAL =
    'OpenCode is recovering. If you pressed Stop, send a message to resume, then try again.';

export class OpenCodeHandoffRefusedError extends Error {}

/** One shared answer to "may another component take over this session?". */
export class NativeSessionLease {
    private _recoveryPending = false;
    // The recovery is over, but a refusal report that started during it still
    // owes the hub a confirmation. Admission reopens only after the last such
    // report settled.
    private _recoveryAdmissionReady = false;
    private _outstandingRefusalReports = 0;
    private _fenceReason: string | null = null;
    private _hasRestarted = false;
    private _exitIntent = false;
    private _terminalExitArchiveReason: string | null = null;
    private readonly exitRequest = new AbortController();

    get recoveryPending(): boolean { return this._recoveryPending; }
    get outstandingRefusalReports(): number { return this._outstandingRefusalReports; }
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

    setRecoveryPending(pending: boolean): boolean {
        const was = this._recoveryPending;
        if (pending) {
            this._recoveryAdmissionReady = false;
            this._recoveryPending = true;
            return !was;
        }
        // The recovery finished, but a refusal report started during it may
        // still be in flight. Admission reopens once the last report settled.
        this._recoveryAdmissionReady = true;
        if (this._outstandingRefusalReports === 0) this._recoveryPending = false;
        return false;
    }

    /** A refused rewind is withdrawn at the hub by its rejection report only. */
    beginRefusalReport(): void { this._outstandingRefusalReports++; }

    endRefusalReport(): void {
        if (this._outstandingRefusalReports === 0) return;
        this._outstandingRefusalReports--;
        if (this._outstandingRefusalReports === 0 && this._recoveryAdmissionReady) this._recoveryPending = false;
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
        if (this._recoveryPending) throw new OpenCodeHandoffRefusedError(OPENCODE_RECOVERY_HANDOFF_REFUSAL);
    }

    assertHandoffAllowed(): void {
        this.assertSessionOpen();
    }
}
