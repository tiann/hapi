import type { SyncEvent } from '@hapi/protocol/types'
import type { DecryptedMessage } from '@/types/api'
import { isQueuedForInvocation } from './messages'

type Cursor = { stream: string; seq: number }
export type AgyQueueTransition = Extract<SyncEvent, { type:
    'messages-provisional' | 'messages-indeterminate' | 'messages-requeued' | 'messages-consumed' | 'message-cancelled'
}>
type Evidence = { cursor: Cursor; attempt?: string; event: AgyQueueTransition | null; baseId?: string }

export type AgyDeliveryProjection = {
    watermark: Cursor | null
    rows: ReadonlyMap<string, DecryptedMessage>
    changes: ReadonlyMap<string, Evidence>
    buffered: ReadonlyMap<string, Evidence>
}

export const emptyAgyDeliveryProjection: AgyDeliveryProjection = {
    watermark: null,
    rows: new Map(),
    changes: new Map(),
    buffered: new Map()
}

function parseCursor(value: string | undefined): Cursor | null {
    const [epoch, rawSeq, namespace, ...extra] = value?.split(':') ?? []
    const seq = Number(rawSeq)
    return epoch && namespace && rawSeq && extra.length === 0 && Number.isSafeInteger(seq) && seq >= 0
        ? { stream: `${epoch}:${namespace}`, seq }
        : null
}

function after(left: Cursor, right: Cursor | null): boolean {
    return !right || (left.stream === right.stream && left.seq > right.seq)
}

const REPLAY_EVENT_LIMIT = 256

function updateEvidence(
    current: ReadonlyMap<string, Evidence>, cursor: Cursor, ids: string[], event: AgyQueueTransition | null, baseId?: string
): ReadonlyMap<string, Evidence> {
    let updated: Map<string, Evidence> | undefined
    for (const id of ids) {
        const previous = current.get(id)
        if (previous && !after(cursor, previous.cursor)) continue
        if (previous?.event?.type === 'messages-consumed') continue
        // A late base row supplies content for existing evidence. It cannot
        // reopen a cancelled row or erase a transition that arrived first.
        if (!event && previous?.event && (previous.event.type !== 'message-cancelled' || previous.event.messageId === baseId)) continue
        updated ??= new Map(current)
        updated.set(id, { cursor, attempt: event?.deliveryAttempts?.[id], event, baseId })
    }
    return updated ?? current
}

function setEvidence(
    state: AgyDeliveryProjection, cursor: Cursor, ids: string[], event: AgyQueueTransition | null, baseId?: string
): AgyDeliveryProjection {
    if (!after(cursor, state.watermark)) return state
    const changes = updateEvidence(state.changes, cursor, ids, event, baseId)
    return changes === state.changes ? state : { ...state, changes }
}

function bufferEvidence(
    state: AgyDeliveryProjection, cursor: Cursor, ids: string[], event: AgyQueueTransition | null, baseId?: string
): AgyDeliveryProjection {
    const buffered = updateEvidence(state.buffered, cursor, ids, event, baseId)
    return buffered === state.buffered ? state : { ...state, buffered }
}

export function observeAgyDeliveryTransition(
    state: AgyDeliveryProjection, event: AgyQueueTransition, wireCursor: string | undefined
): AgyDeliveryProjection | null {
    const cursor = parseCursor(wireCursor)
    const ids = event.type === 'message-cancelled'
        ? [event.localId ?? event.messageId]
        : event.localIds
    const tracked = state.watermark || ids.some(id => event.deliveryAttempts?.[id] || state.changes.has(id))
    if (!cursor || !tracked) return null
    return state.watermark && cursor.stream !== state.watermark.stream
        ? bufferEvidence(state, cursor, ids, event)
        : setEvidence(state, cursor, ids, event)
}

export function observeAgyQueueRows(
    state: AgyDeliveryProjection, messages: DecryptedMessage[], wireCursor: string | undefined
): AgyDeliveryProjection {
    const cursor = parseCursor(wireCursor)
    if (!cursor) return state
    for (const row of messages) {
        if (!row.localId || !isQueuedForInvocation(row)) continue
        state = state.watermark && cursor.stream !== state.watermark.stream
            ? bufferEvidence(state, cursor, [row.localId], null, row.id)
            : setEvidence(state, cursor, [row.localId], null, row.id)
    }
    return state
}

export function loadAgyQueueSnapshot(
    state: AgyDeliveryProjection, current: DecryptedMessage[], snapshot: DecryptedMessage[], wireCursor: string | undefined
): AgyDeliveryProjection {
    const watermark = parseCursor(wireCursor)
    if (!watermark || (watermark.stream === state.watermark?.stream && watermark.seq < state.watermark.seq)) return state
    const observed = new Map(state.changes)
    for (const [id, evidence] of state.buffered) {
        if (evidence.cursor.stream !== watermark.stream) continue
        const current = observed.get(id)
        if (!current || current.cursor.stream !== evidence.cursor.stream || after(evidence.cursor, current.cursor)) {
            observed.set(id, evidence)
        }
    }
    const currentByLocalId = new Map(current.map(row => [row.localId, row]))
    const rows = new Map<string, DecryptedMessage>()
    for (const row of snapshot) {
        if (!row.localId || !isQueuedForInvocation(row)) continue
        const existing = currentByLocalId.get(row.localId)
        const live = observed.get(row.localId)
        const placement = row.deliveryPending && row.deliveryPlacementActive && row.deliveryAttempt
            ? live?.event?.type === 'messages-provisional' && live.attempt === row.deliveryAttempt && live.cursor.stream === watermark.stream
                ? live.event.placedAt
                : watermark.stream === state.watermark?.stream && row.deliveryAttempt === existing?.deliveryAttempt
                    ? existing?.placedAt : undefined
            : undefined
        rows.set(row.localId, placement === undefined ? row : { ...row, placedAt: placement })
    }
    const changes = new Map([...observed].filter(([id, value]) => value.cursor.stream === watermark.stream
        && (value.cursor.seq > watermark.seq
            || (value.event?.type === 'message-cancelled' && !rows.has(id)
                && value.cursor.seq > watermark.seq - REPLAY_EVENT_LIMIT))))
    return { watermark, rows, changes, buffered: new Map() }
}

function replaceDelivery(
    row: DecryptedMessage, authority: Partial<DecryptedMessage>
): DecryptedMessage {
    const { deliveryAttempt, deliveryState, deliveryPending, deliveryPlacementActive, placedAt } = authority
    const queueDismissed = deliveryState === 'indeterminate' && deliveryPending !== true ? row.queueDismissed : undefined
    const invokedAt = authority.invokedAt ?? row.invokedAt
    const steered = authority.steered ?? row.steered
    const status = authority.status ?? row.status
    if (row.deliveryAttempt === deliveryAttempt && row.deliveryState === deliveryState
        && row.deliveryPending === deliveryPending && row.deliveryPlacementActive === deliveryPlacementActive
        && row.placedAt === placedAt && row.invokedAt === invokedAt && row.steered === steered
        && row.queueDismissed === queueDismissed && row.status === status) return row
    return { ...row, deliveryAttempt, deliveryState, deliveryPending, deliveryPlacementActive, placedAt, queueDismissed, invokedAt, steered, status }
}

function projectRow(row: DecryptedMessage, state: AgyDeliveryProjection): DecryptedMessage | null {
    if (!row.localId) return row
    const byLocalId = state.changes.get(row.localId)
    const byId = state.changes.get(row.id)
    const evidence = byId && after(byId.cursor, byLocalId?.cursor ?? null) ? byId : byLocalId
    const buffered = state.buffered.get(row.localId) ?? state.buffered.get(row.id)
    const event = evidence?.event
    const attempt = evidence?.attempt ?? row.deliveryAttempt
    const snapshot = state.rows.get(row.localId)
    if (typeof row.invokedAt === 'number') {
        return replaceDelivery(row, {})
    }
    if (event?.type === 'message-cancelled') return null
    if (event?.type === 'messages-consumed') {
        return replaceDelivery(row, { invokedAt: event.invokedAt, steered: event.steered, status: 'sent' })
    }
    if (!isQueuedForInvocation(row)) return row
    if (event?.type === 'messages-provisional') {
        return replaceDelivery(row, {
            deliveryAttempt: attempt, deliveryState: 'indeterminate', deliveryPending: true,
            deliveryPlacementActive: true, placedAt: event.placedAt
        })
    }
    if (event?.type === 'messages-indeterminate') {
        return replaceDelivery(row, {
            deliveryAttempt: attempt, deliveryState: 'indeterminate',
            ...(event.dispatching ? { deliveryPending: true } : {})
        })
    }
    if (event?.type === 'messages-requeued') return replaceDelivery(row, { deliveryAttempt: attempt })
    if (evidence?.baseId && row.id !== row.localId && row.id !== evidence.baseId) return null
    if (snapshot && (!evidence?.baseId || evidence.baseId === snapshot.id)) {
        if (row.id !== row.localId && row.id !== snapshot.id) return null
        return replaceDelivery(row, snapshot)
    }
    if (state.watermark && !evidence && row.id !== row.localId && buffered?.baseId !== row.id) return null
    return row
}

export function projectAgyQueueRows(messages: DecryptedMessage[], state: AgyDeliveryProjection): DecryptedMessage[] {
    if (!state.watermark && state.changes.size === 0) return messages
    const projected: DecryptedMessage[] = []
    let changed = false
    for (const row of messages) {
        const next = projectRow(row, state)
        if (next !== row) changed = true
        if (next) projected.push(next)
    }
    return changed ? projected : messages
}
