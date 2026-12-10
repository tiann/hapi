import type { MessageQueue2, QueueItem, QueueReservation } from '@/utils/MessageQueue2'

export function reserveQueuedSteer<T>(
    queue: MessageQueue2<T>,
    localId: string,
    matchesActiveMode: (item: QueueItem<T>) => boolean,
    isControlCommand?: (message: string) => boolean
): { reservation: QueueReservation<T> } | { steered: false; error: string } {
    const reservation = queue.takeByLocalId(localId)
    if (!reservation) return { steered: false, error: 'Message not in queue' }

    if (reservation.item.isolate || isControlCommand?.(reservation.item.message)) {
        queue.restoreReservation(reservation)
        return { steered: false, error: 'Control commands cannot be steered' }
    }
    if (!matchesActiveMode(reservation.item)) {
        queue.restoreReservation(reservation)
        return { steered: false, error: 'Queued message mode differs from the active turn' }
    }
    if (!queue.beginReservationDispatch(reservation)) {
        return { steered: false, error: 'Steer cancelled' }
    }
    return { reservation }
}
