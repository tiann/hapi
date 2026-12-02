import type { SyncEvent } from '@hapi/protocol/types'
import type { SSEManager } from '../sse/sseManager'

export type SyncEventListener = (event: SyncEvent) => void

export class EventPublisher {
    private readonly listeners: Set<SyncEventListener> = new Set()

    constructor(
        private readonly sseManager: SSEManager,
        private readonly resolveNamespace: (event: SyncEvent) => string | undefined,
        private readonly resolveDeliveryAttempts?: (event: SyncEvent) => Record<string, string> | undefined
    ) {
    }

    subscribe(listener: SyncEventListener): () => void {
        this.listeners.add(listener)
        return () => this.listeners.delete(listener)
    }

    emit(event: SyncEvent): void {
        const namespace = this.resolveNamespace(event)
        const deliveryAttempts = this.resolveDeliveryAttempts?.(event)
        const enrichedEvent = { ...event, ...(namespace && { namespace }), ...(deliveryAttempts && { deliveryAttempts }) }

        for (const listener of this.listeners) {
            try {
                listener(enrichedEvent)
            } catch (error) {
                console.error('[SyncEngine] Listener error:', error)
            }
        }

        this.sseManager.broadcast(enrichedEvent)
    }

    currentCursor(namespace: string): string | undefined {
        return this.sseManager.currentCursor?.(namespace)
    }
}
