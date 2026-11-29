import { Hono } from 'hono'
import { SessionFoldersSchema, type SessionFolders } from '@hapi/protocol/apiTypes'
import type { Store } from '../../store'
import type { WebAppEnv } from '../middleware/auth'

export function createSessionFoldersRoutes(store: Store): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()

    app.get('/session-folders', (c) => {
        const data = store.getSessionFolders(c.get('namespace'))
        const empty: SessionFolders = { folders: [], assignments: {} }
        return c.json(data ? JSON.parse(data) as SessionFolders : empty)
    })

    // ponytail: whole-document last write wins; per-folder rows if concurrent edits become common.
    app.put('/session-folders', async (c) => {
        const parsed = SessionFoldersSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) {
            return c.json({ error: 'Invalid body' }, 400)
        }
        store.setSessionFolders(c.get('namespace'), JSON.stringify(parsed.data))
        return c.json(parsed.data)
    })

    return app
}
