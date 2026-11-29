import { DEFAULT_RPC_TIMEOUT_MS, type OpenCodeClearAdmission } from '@hapi/protocol/rpcMethods';
import { OpenCodeHandoffRefusedError } from '@/api/rpc/types';

export { OpenCodeHandoffRefusedError };

/** Lifecycle of the native writer that owns one native session id. */
export type NativeSessionPhase = 'idle' | 'starting' | 'loaded' | 'ready' | 'lost' | 'fenced' | 'unfenced';

/** Handoff (same native id to a new writer) state for the current generation. */
export type NativeHandoffState = 'none' | 'switch-requested' | 'verifying' | 'verified' | 'parked' | 'refused';

/** Clear admission phase for the current generation. */
export type NativeClearPhase = 'prepared' | 'committed' | 'settled' | 'revoked';

export interface NativeWriterIdentity {
    pid: number;
    startMarker: string;
}

export interface NativeClearRecord {
    id: string;
    phase: NativeClearPhase;
}

export const OPENCODE_RECOVERY_HANDOFF_REFUSAL = 'OpenCode is recovering. If you pressed Stop, send a message to resume, then try again.';

/**
 * The single writer-ownership record for one native session id. It owns the
 * generation, the writer phase, the captured writer identities, whether the
 * capture is complete, the handoff state and the Clear admission state. Every
 * "may another component take over this session" decision is derived from
 * this record, so no caller re-derives it from a local flag.
 */
export class NativeSessionLease {
    private _generation = 0;
    private _phase: NativeSessionPhase = 'idle';
    private _handoff: NativeHandoffState = 'none';
    private _clear: NativeClearRecord | null = null;
    private _writer: NativeWriterIdentity[] = [];
    private _captureComplete = false;
    private _nativeLoaded = false;
    private _loss: Error | null = null;
    private _recovery = false;
    private _clearAdmission: {
        id: string;
        phase: 'prepared' | 'committed';
        deadline: number;
        released: AbortController;
        timer: NodeJS.Timeout;
    } | null = null;

    get generation(): number { return this._generation; }
    get phase(): NativeSessionPhase { return this._phase; }
    get handoff(): NativeHandoffState { return this._handoff; }
    get clear(): NativeClearRecord | null { return this._clear; }
    get writer(): readonly NativeWriterIdentity[] { return this._writer; }
    get captureComplete(): boolean { return this._captureComplete; }
    get loss(): Error | null { return this._loss; }
    /** A native session id was loaded by this generation and may be resumed. */
    get canResume(): boolean { return this._nativeLoaded; }
    get ready(): boolean { return this._phase === 'ready'; }
    /** A Switch is in flight and the old writer's outcome is not yet decided. */
    get switchPending(): boolean { return this._handoff === 'switch-requested' || this._handoff === 'verifying'; }
    /** The old writer was proven stopped; a same-id reuse is allowed. */
    get writerStopped(): boolean { return this._handoff === 'verified'; }
    /** Recovery (child lost or parked): Clear and handoff are refused. */
    get recoveryPending(): boolean {
        return this._recovery;
    }

    /** Start a new launcher generation; all per-generation evidence is reset. */
    beginGeneration(): void {
        this._generation += 1;
        this._phase = 'starting';
        this._handoff = 'none';
        this._clear = null;
        this._writer = [];
        this._captureComplete = false;
        this._nativeLoaded = false;
        this._loss = null;
        this.releaseClearAdmission();
    }

    markLoaded(): void {
        this._nativeLoaded = true;
        if (this._phase === 'starting' || this._phase === 'idle') this._phase = 'loaded';
    }

    markReady(): void {
        this._nativeLoaded = true;
        this._phase = 'ready';
        this._recovery = false;
    }

    markLost(error: Error): void {
        this._loss = error;
        this._phase = 'lost';
        this._recovery = true;
    }

    markFenced(): void { this._phase = 'fenced'; }
    markUnfenced(): void { this._phase = 'unfenced'; this._recovery = false; }

    setWriter(writer: readonly NativeWriterIdentity[], captureComplete: boolean): void {
        this._writer = [...writer];
        this._captureComplete = captureComplete;
    }

    setRecoveryPending(pending: boolean): boolean {
        const was = this._recovery;
        this._recovery = pending;
        return pending && !was;
    }

    /** Invalidate a queued Clear bound to the previous generation. */
    bumpGeneration(): void { this._generation += 1; }

    requestSwitch(): void { if (this._handoff === 'none') this._handoff = 'switch-requested'; }
    beginVerification(): void { if (this._handoff === 'switch-requested') this._handoff = 'verifying'; }
    onSwitchSettled(ok: boolean): void {
        if (this._handoff === 'switch-requested' || this._handoff === 'verifying') {
            this._handoff = ok ? 'verified' : 'parked';
        }
    }
    refuseHandoff(): void { this._handoff = 'refused'; this._recovery = false; }
    /** The launcher generation is ending; a Switch handoff no longer blocks. */
    endSwitch(): void { if (this._handoff !== 'refused') this._handoff = 'none'; }

    /** The one decision "may this native id be reused by a new writer?". */
    canReuseNativeSession(): boolean {
        if (this._phase === 'unfenced' || this._handoff === 'refused') return false;
        if (!this._captureComplete) return false;
        return this._handoff === 'verified' || this._handoff === 'none' || this._handoff === 'parked';
    }

    admitClear(id: string): void {
        this._clear = { id, phase: 'prepared' };
        this._clearAdmission = {
            id,
            phase: 'prepared',
            deadline: performance.now() + DEFAULT_RPC_TIMEOUT_MS,
            released: new AbortController(),
            timer: setTimeout(() => this.expireClearAdmission(), DEFAULT_RPC_TIMEOUT_MS)
        };
        this._clearAdmission.timer.unref();
    }

    commitClear(id: string): void {
        if (this._clear?.id === id && this._clear.phase === 'prepared') this._clear.phase = 'committed';
        if (this._clearAdmission?.id === id && this._clearAdmission.phase === 'prepared') this._clearAdmission.phase = 'committed';
    }

    settleClear(id: string): void {
        if (this._clear?.id === id && (this._clear.phase === 'prepared' || this._clear.phase === 'committed')) {
            this._clear.phase = 'settled';
        }
        this.releaseClearAdmission();
    }

    revokeClear(id: string): void {
        if (this._clear?.id === id) this._clear = null;
        this.releaseClearAdmission();
    }

    liveClearAdmission(): { id: string; phase: 'prepared' | 'committed'; released: AbortController } | null {
        const current = this._clearAdmission;
        if (!current) return null;
        if (performance.now() >= current.deadline) {
            this.releaseClearAdmission();
            return null;
        }
        return current;
    }

    private releaseClearAdmission(): void {
        const admission = this._clearAdmission;
        if (!admission) return;
        this._clearAdmission = null;
        clearTimeout(admission.timer);
        admission.released.abort();
    }

    /** A settlement that never arrived expires the lease and unfences the source. */
    private expireClearAdmission(): void {
        if (this._clear && this._clear.phase !== 'settled') this._clear = null;
        this.releaseClearAdmission();
    }

    handleClearAdmission({ action, reservationId }: OpenCodeClearAdmission): void {
        if (typeof reservationId !== 'string' || !reservationId) throw new Error('Missing OpenCode Clear reservation ID');
        const current = this.liveClearAdmission();
        const matches = current?.id === reservationId;
        if (action === 'cancel-clear' || action === 'finish-clear') {
            // finish-clear precedes the reserve response and source cleanup. Keep
            // handoffs fenced after releasing the lease's recovery hold.
            if (matches && action === 'finish-clear' && current.phase === 'committed') {
                this.settleClear(reservationId);
            } else if (matches) {
                this.revokeClear(reservationId);
            }
            return;
        }
        this.assertSessionOpen();
        if (action === 'prepare-clear') {
            if (matches) return;
            if (current) throw new Error('Another OpenCode Clear reservation is pending.');
            this.admitClear(reservationId);
            return;
        }
        if (action !== 'commit-clear' || !matches) {
            throw new OpenCodeHandoffRefusedError('OpenCode Clear reservation is no longer valid.');
        }
        current.phase = 'committed';
        this.commitClear(reservationId);
    }

    async waitForHandoff(signal: AbortSignal): Promise<void> {
        const current = this.liveClearAdmission();
        if (!current || signal.aborted) return;
        const end = AbortSignal.any([current.released.signal, signal]);
        await new Promise<void>(resolve => end.addEventListener('abort', () => resolve(), { once: true }));
    }

    assertSessionOpen(): void {
        if (this.recoveryPending) throw new OpenCodeHandoffRefusedError(OPENCODE_RECOVERY_HANDOFF_REFUSAL);
    }

    /** The only handoff decision: recovery, an undecided Switch, or a live Clear refuse. */
    assertHandoffAllowed(): void {
        this.assertSessionOpen();
        if (this._handoff === 'switch-requested' || this._handoff === 'verifying') {
            throw new OpenCodeHandoffRefusedError(OPENCODE_RECOVERY_HANDOFF_REFUSAL);
        }
        if (this._clear && this._clear.phase !== 'revoked') {
            throw new OpenCodeHandoffRefusedError('OpenCode Clear is in progress.');
        }
        if (this.liveClearAdmission()) {
            throw new OpenCodeHandoffRefusedError('OpenCode Clear is in progress.');
        }
    }
}