import type { Database } from 'bun:sqlite'
import type {
    WorkGraphEvent,
    WorkGraphEventCreate,
    WorkGraphEventLink,
    WorkGraphEventLinkCreate
} from '@hapi/protocol'
import {
    getWorkGraphEventByNamespace,
    insertWorkGraphEvent,
    insertWorkGraphEventLink,
    listWorkGraphEventLinksForEvent,
    listWorkGraphEventsByRelatedSession,
    listWorkGraphWorkAdsByRelatedSession,
    reassignWorkGraphNotifySession,
    type InsertWorkGraphEventResult
} from './workGraph'
import {
    queryWorkGraphOpenLoops,
    type QueryWorkGraphOpenLoopsArgs,
    type WorkGraphOpenLoopsResult
} from './workGraphOpenLoops'

export class WorkGraphStore {
    private readonly db: Database

    constructor(db: Database) {
        this.db = db
    }

    insertEvent(
        namespace: string,
        input: WorkGraphEventCreate,
        options?: { id?: string; ts?: number }
    ): InsertWorkGraphEventResult {
        return insertWorkGraphEvent(this.db, namespace, input, options)
    }

    getEvent(eventId: string, namespace: string): WorkGraphEvent | null {
        return getWorkGraphEventByNamespace(this.db, eventId, namespace)
    }

    listByRelatedSession(
        namespace: string,
        relatedSessionId: string,
        options?: { limit?: number }
    ): WorkGraphEvent[] {
        return listWorkGraphEventsByRelatedSession(this.db, namespace, relatedSessionId, options)
    }

    listWorkAdsByRelatedSession(namespace: string, relatedSessionId: string): WorkGraphEvent[] {
        return listWorkGraphWorkAdsByRelatedSession(this.db, namespace, relatedSessionId)
    }

    reassignNotifySession(namespace: string, oldSessionId: string, newSessionId: string): number {
        return reassignWorkGraphNotifySession(this.db, namespace, oldSessionId, newSessionId)
    }

    insertLink(namespace: string, input: WorkGraphEventLinkCreate): WorkGraphEventLink {
        return insertWorkGraphEventLink(this.db, namespace, input)
    }

    listLinksForEvent(namespace: string, eventId: string): WorkGraphEventLink[] {
        return listWorkGraphEventLinksForEvent(this.db, namespace, eventId)
    }

    /** Neglect-axis open loops over latest work_ad per session (#2733). */
    queryOpenLoops(
        namespace: string,
        args: QueryWorkGraphOpenLoopsArgs = {}
    ): WorkGraphOpenLoopsResult {
        return queryWorkGraphOpenLoops(this.db, namespace, args)
    }
}
