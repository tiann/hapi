import { logger } from '@/ui/logger';
import type { RemoteLauncherExitReason } from './RemoteLauncherBase';

export const OPENCODE_RECOVERY_FAILED_MESSAGE = 'OpenCode recovery failed. The session is fenced and can be resumed manually.';

/** The old writer is still able to write, so loading the same native id is unsafe. */
export class UnverifiedAcpWriter extends Error {
    constructor(message = 'The previous OpenCode writer could not be confirmed stopped') {
        super(message);
    }
}

export interface AcpRecoveryHooks {
    isRecoveryAttempt: boolean;
    recoverySignal: AbortSignal;
    onRecoveryStart: () => void;
}

export interface AcpRecoveryAdapter {
    create(hooks: AcpRecoveryHooks): {
        launch(): Promise<RemoteLauncherExitReason>;
        readonly shouldRecoverUnexpectedChildExit: boolean;
    };
    installRecoveryHandlers(stop: () => void): void;
    onFailure(message: string): void;
}

/** One launcher generation's evidence about its own ACP child. */
export class AcpRecoveryAttempt {
    private readonly lost = new AbortController();
    private readonly startupSignal: AbortSignal;
    loss: Error | null = null;
    childExited = false;
    canResume = false;

    constructor(private readonly recoverySignal?: AbortSignal) {
        this.startupSignal = recoverySignal ? AbortSignal.any([recoverySignal, this.lost.signal]) : this.lost.signal;
    }

    /** The first loss closes admission; a later confirmed exit still upgrades the evidence. */
    observeLoss(error: Error, childExited: boolean): boolean {
        const first = this.loss === null;
        if (first) this.loss = error;
        this.childExited ||= childExited;
        if (first) this.lost.abort(error);
        return first;
    }

    markSessionLoaded(): void { this.canResume = true; }

    /** Cancels startup work that outlives a dead child so teardown can verify the writer. */
    async startup<T>(operation: () => Promise<T>, disposeLate?: (value?: T) => void): Promise<T> {
        if (!this.recoverySignal && !this.canResume) return operation();
        const signal = this.startupSignal;
        signal.throwIfAborted();
        return new Promise<T>((resolve, reject) => {
            const abort = () => reject(signal.reason);
            signal.addEventListener('abort', abort, { once: true });
            Promise.resolve().then(() => {
                signal.throwIfAborted();
                return operation();
            }).then(
                value => {
                    if (signal.aborted) disposeLate?.(value);
                    else resolve(value);
                },
                error => {
                    if (signal.aborted) disposeLate?.();
                    else reject(error);
                }
            ).catch(error => logger.warn('[ACP] Late recovery resource cleanup failed', error))
                .finally(() => signal.removeEventListener('abort', abort));
        });
    }
}

/** Keeps a dequeued row unacknowledged until the transport accepts its prompt. */
export class AcpDelivery {
    settled = false;

    constructor(private readonly callbacks: { commit(): void; requeue(): boolean; release(): void }) {}

    commit(): void {
        if (this.settled) return;
        this.settled = true;
        this.callbacks.commit();
    }

    requeue(): void {
        if (!this.settled) this.settled = this.callbacks.requeue();
    }

    finish(recovering: boolean): void {
        if (recovering) this.requeue();
        if (!this.settled) {
            this.settled = true;
            this.callbacks.release();
        }
    }
}

/**
 * Replace a dead ACP child at most once. A replacement that also dies ends the
 * session instead of retrying, and an unverified writer leaves it fenced.
 */
export async function runWithAcpChildRecovery(adapter: AcpRecoveryAdapter): Promise<RemoteLauncherExitReason> {
    let restarted = false;
    let stopped = false;
    const controller = new AbortController();
    const stop = () => {
        stopped = true;
        controller.abort();
    };

    for (;;) {
        const launcher = adapter.create({
            isRecoveryAttempt: restarted,
            recoverySignal: controller.signal,
            onRecoveryStart: () => adapter.installRecoveryHandlers(stop)
        });
        let result: RemoteLauncherExitReason;
        try {
            result = await launcher.launch();
        } catch (error) {
            if (error instanceof UnverifiedAcpWriter) {
                adapter.onFailure(`${OPENCODE_RECOVERY_FAILED_MESSAGE} ${error.message}`);
                return 'exit';
            }
            throw error;
        }
        if (!restarted && !stopped && launcher.shouldRecoverUnexpectedChildExit) {
            restarted = true;
            adapter.installRecoveryHandlers(stop);
            continue;
        }
        return result;
    }
}
