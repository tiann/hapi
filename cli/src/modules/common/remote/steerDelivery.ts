import type { MessageQueue2, QueueItem, QueueReservation } from '@/utils/MessageQueue2'
import { reserveQueuedSteer } from './reserveQueuedSteer'

/**
 * Hub-side slice a steer needs. Declared structurally so this owner stays
 * independent of any particular session client implementation.
 */
export type SteerDeliveryClient = {
    setSteerDeliveryState(localIds: string[], state: 'queued' | 'dispatching'): Promise<boolean>
    emitSteerIndeterminate(localIds: string[]): void
    emitMessagesConsumed(localIds: string[], options?: { steered?: boolean }): void
}

type DispatchOutcome = 'dispatching' | 'dropped' | 'indeterminate'

/**
 * One queued row carried by a steer, from reservation to exactly one outcome:
 * back in the queue, held as indeterminate, or consumed. If a local reset has
 * emptied the queue, "back in the queue" means only the hub's copy, which the
 * next worker sends again. The launcher decides when its agent has proven delivery.
 */
export class QueuedSteer<T> {
    private settled = false

    constructor(
        private readonly queue: MessageQueue2<T>,
        readonly reservation: QueueReservation<T>,
        private readonly client: SteerDeliveryClient,
        private readonly localId: string
    ) {}

    /**
     * Mark the row in flight on the hub before anything reaches the agent.
     * Anything but `dispatching` means: do not send.
     */
    async beginDispatch(): Promise<DispatchOutcome> {
        const stamped = await this.client.setSteerDeliveryState([this.localId], 'dispatching')
        // A local reset can cancel the reservation while the hub answers.
        if (stamped && this.reservation.state === 'dispatching') return 'dispatching'
        if (await this.returnResetRow()) return 'dropped'
        this.holdIndeterminate()
        return 'indeterminate'
    }

    /** The row was never sent, or was definitely rejected: put it back where it was. */
    async restoreToQueue(): Promise<void> {
        if (this.settled) return
        if (await this.returnResetRow()) return
        const { reservation } = this
        if (!reservation.originIndeterminate
            && !await this.client.setSteerDeliveryState([this.localId], 'queued')) {
            this.holdIndeterminate()
            return
        }
        // A handoff can drop the row while the hub answers. The hub already has
        // it as queued, which must not be overwritten. A row that was already
        // held before this steer skipped that step, so the hub is told to hold it.
        const resetAfterQueued = reservation.cancelReason === 'queue-reset' && !reservation.originIndeterminate
        if (resetAfterQueued || this.queue.restoreReservation(reservation)) {
            this.settled = true
            return
        }
        this.holdIndeterminate()
    }

    /** The agent took the row. `beforeCommit` is for output that must reach the hub first. */
    async commitDelivered(
        beforeCommit?: () => void | Promise<void>,
        afterCommit?: () => void | Promise<void>
    ): Promise<boolean> {
        if (this.settled) return false
        await beforeCommit?.()
        this.queue.commitReservation(this.reservation)
        this.settled = true
        await afterCommit?.()
        this.client.emitMessagesConsumed([this.localId], { steered: true })
        return true
    }

    /** Hold an ambiguous outcome for explicit Retry/Cancel instead of replaying it. */
    holdIndeterminate(): void {
        if (this.settled) return
        this.settled = true
        this.queue.markReservationIndeterminate(this.reservation)
        this.client.emitSteerIndeterminate([this.localId])
    }

    /** A local reset dropped a row the agent did not take: only the hub copy goes back to queued. */
    private async returnResetRow(): Promise<boolean> {
        const { reservation } = this
        if (reservation.cancelReason !== 'queue-reset' || reservation.originIndeterminate) return false
        if (!await this.client.setSteerDeliveryState([this.localId], 'queued')) return false
        this.settled = true
        return true
    }
}

/**
 * Reserve one queue row for a steer. Control commands and mode-mismatched rows
 * are put straight back; a reservation a local reset already cancelled cannot
 * be reopened, so nothing is reserved for it.
 */
export function openQueuedSteer<T>(
    queue: MessageQueue2<T>,
    client: SteerDeliveryClient,
    localId: string,
    matchesActiveMode: (item: QueueItem<T>) => boolean,
    isControlCommand?: (message: string) => boolean
): { steer: QueuedSteer<T> } | { error: string } {
    const reserved = reserveQueuedSteer(queue, localId, matchesActiveMode, isControlCommand)
    if ('error' in reserved) return reserved
    return { steer: new QueuedSteer(queue, reserved.reservation, client, localId) }
}
