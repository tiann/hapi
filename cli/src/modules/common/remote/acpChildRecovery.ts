import { logger } from '@/ui/logger';
import type { RemoteLauncherExitReason } from './RemoteLauncherBase';

export const OPENCODE_RECOVERY_FAILED_MESSAGE = 'OpenCode recovery failed. The session is fenced.';

/** A failed recovery leaves the session open but fenced against another writer. */
export class AcpRecoveryFencedError extends Error {}

/** The old writer is still able to write, so loading the same native id is unsafe. */
export class UnverifiedAcpWriter extends AcpRecoveryFencedError {
    constructor(message = 'The previous OpenCode writer could not be confirmed stopped') {
        super(message);
    }
}

/** A replacement loaded a different native conversation. */
export class NativeIdMismatch extends AcpRecoveryFencedError {}

export interface AcpRecoveryHooks {
    isRecoveryAttempt: boolean;
    recoverySignal: AbortSignal;
    onRecoveryStart: () => void;
    /** Called once the replacement finished its native entry and can answer prompts. */
    onRecoveryReady: () => void;
}

export interface AcpRecoveryAdapter {
    create(hooks: AcpRecoveryHooks): {
        launch(): Promise<RemoteLauncherExitReason>;
        readonly shouldRecoverUnexpectedChildExit: boolean;
    };
    installRecoveryHandlers(onStop: () => void): void;
    onRecoveryReady(): void;
    onFailure(message: string, error?: Error): void | Promise<void>;
    consumeRestartAllowance(): boolean;
    hasExitIntent(): boolean;
    /** Aborts while a replacement is starting so the existing recovery signal cancels startup. */
    exitIntentSignal?: AbortSignal;
}

/** One launcher generation's evidence about its own ACP child. */
export class AcpRecoveryAttempt {
    private readonly lost = new AbortController();
    private readonly exit = new AbortController();
    private readonly startupSignal: AbortSignal;
    loss: Error | null = null;
    childExited = false;
    canResume = false;

    constructor(private readonly recoverySignal?: AbortSignal) {
        const signals = [this.lost.signal, this.exit.signal];
        if (recoverySignal) signals.unshift(recoverySignal);
        this.startupSignal = AbortSignal.any(signals);
    }

    abortStartup(error: Error = new Error('OpenCode startup aborted')): void {
        if (!this.exit.signal.aborted) this.exit.abort(error);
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
 * Replace a dead ACP child at most once. A failed verification or identity
 * check fences the session instead of ending it. Stop during recovery is
 * nonterminal: the replacement keeps starting and answers the next message.
 */
export async function runWithAcpChildRecovery(adapter: AcpRecoveryAdapter): Promise<RemoteLauncherExitReason> {
    let restarted = false;
    let controller = new AbortController();
    const keepRecovering = () => {};

    for (;;) {
        const launcher = adapter.create({
            isRecoveryAttempt: restarted,
            recoverySignal: controller.signal,
            onRecoveryStart: () => adapter.installRecoveryHandlers(keepRecovering),
            onRecoveryReady: () => adapter.onRecoveryReady()
        });
        let result: RemoteLauncherExitReason;
        try {
            result = await launcher.launch();
        } catch (error) {
            if (error instanceof AcpRecoveryFencedError) {
                await adapter.onFailure(`${OPENCODE_RECOVERY_FAILED_MESSAGE} ${error.message}`, error);
                return 'exit';
            }
            const exitAbort = adapter.hasExitIntent() && adapter.exitIntentSignal?.aborted
                && (error === adapter.exitIntentSignal.reason
                    || (error instanceof DOMException && error.name === 'AbortError')
                    || (error instanceof Error && error.name === 'AbortError'));
            if (exitAbort) return 'exit';
            throw error;
        }
        if (!restarted && launcher.shouldRecoverUnexpectedChildExit && adapter.consumeRestartAllowance()) {
            if (adapter.hasExitIntent()) return result;
            restarted = true;
            // A Stop during recovery must not cancel the replacement startup.
            controller = new AbortController();
            const abortRecovery = () => { if (!controller.signal.aborted) controller.abort(adapter.exitIntentSignal?.reason); };
            if (adapter.exitIntentSignal?.aborted) abortRecovery();
            else adapter.exitIntentSignal?.addEventListener('abort', abortRecovery, { once: true });
            // The old launcher's teardown replaces the RPC handlers with no-ops.
            adapter.installRecoveryHandlers(keepRecovering);
            continue;
        }
        return result;
    }
}
