import { Hono } from 'hono'
import { RegisterSessionReceiptRequestSchema } from '@hapi/protocol'
import { SessionReceiptLimitError } from '../../sync/sessionReceiptService'
import type { SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { requireSessionFromParam, requireSyncEngine } from './guards'

/**
 * Session receipts: what `ping_peer` and `spawn_peer` ask for when the reply
 * is to be awaited on the hub. The caller names the session it messaged, the
 * session the reply goes to, and the message it answers; each is checked
 * against the caller's namespace before a row is made of them.
 */
export function createSessionReceiptRoutes(getSyncEngine: () => SyncEngine | null): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()

    app.post('/sessions/:id/receipts', async (c) => {
        const ready = requireSyncEngine(c, getSyncEngine)
        if (ready instanceof Response) return ready
        const child = requireSessionFromParam(c, ready)
        if (child instanceof Response) return child

        const json = await c.req.json().catch(() => null)
        const parsed = RegisterSessionReceiptRequestSchema.safeParse(json)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body' }, 400)
        }
        // The reply is posted into the parent, which wakes it: it has to be
        // a session of this namespace, not merely one that exists.
        const parent = ready.resolveSessionAccess(parsed.data.parentSessionId, c.get('namespace'))
        if (!parent.ok) {
            return c.json({ error: 'Session not found', code: 'parent_not_found' }, 404)
        }
        // A registration follows the message it answers, so that message is
        // already in the child's transcript. One that is not names a message
        // that was never sent (or is long gone).
        if (!ready.sessionHasMessage(child.sessionId, parsed.data.taskLocalId)) {
            return c.json({ error: 'No such message in that session', code: 'task_not_found' }, 404)
        }
        try {
            const receipt = ready.sessionReceipts.register(child.sessionId, { ...parsed.data, parentSessionId: parent.sessionId })
            c.status(201)
            return c.json({ receipt })
        } catch (error) {
            if (error instanceof SessionReceiptLimitError) {
                return c.json({ error: error.message, code: error.code }, 429)
            }
            throw error
        }
    })

    return app
}
