import { MACHINE_CAPABILITIES, cliBinaryUpdatedOnDisk } from '@hapi/protocol'
import type { Session } from '@hapi/protocol/types'
import type { Machine } from './machineCache'

/** A session has to stay outdated and idle this long. Also covers a hub or runner that has just started. */
const QUIET_MS = 60_000

/**
 * Moves idle sessions onto their runner's build after an upgrade (tiann/hapi#2057),
 * by suspending and reopening them, one at a time per machine. A session that
 * fails to come back remains unarchived and available for a later retry.
 */
export class SessionBuildRestarter {
    /** Session id → since when it could have been restarted on this runner build. */
    private readonly quiet = new Map<string, { build: string; since: number }>()
    /** Machines with a restart under way. */
    private readonly running = new Set<string>()
    /** Each session gets one restart per runner build, so that nothing can loop. */
    private readonly tried = new Set<string>()
    /** Builds on which a restart failed: the machine's other sessions stay as they are. */
    private readonly failed = new Set<string>()

    constructor(private readonly deps: {
        getSessions: () => Session[]
        getMachine: (machineId: string) => Machine | undefined
        /** Nothing is running in the session, and it can be resumed. */
        canRestart: (session: Session) => boolean
        /** Throws when the session did not come back. */
        restart: (session: Session) => Promise<void>
    }) {}

    tick(): void {
        const now = Date.now()
        for (const session of this.deps.getSessions()) {
            const machine = this.outdatedOn(session)
            if (!machine || !this.deps.canRestart(session)) {
                this.quiet.delete(session.id)
                continue
            }
            const build = `${machine.id}:${machine.metadata?.startedCliMtimeMs}`
            const known = this.quiet.get(session.id)
            const since = known?.build === build ? known.since : now
            this.quiet.set(session.id, { build, since })
            const attempt = `${session.id}:${build}`
            if (now - since < QUIET_MS || this.running.has(machine.id) || this.failed.has(build) || this.tried.has(attempt)) continue
            this.tried.add(attempt)
            this.running.add(machine.id)
            void this.deps.restart(session).then(
                () => console.log(`[build-restart] ${session.id} moved to its runner's build`),
                (error) => {
                    this.failed.add(build)
                    console.error(`[build-restart] ${session.id} failed; no more restarts on this machine until its next upgrade:`, error)
                }
            ).finally(() => this.running.delete(machine.id))
        }
    }

    /**
     * The machine whose runner started this session and now runs another build.
     * Mtimes rather than versions, because a rebuild can keep the version. A
     * session without one is too old to report what a restart would lose.
     */
    private outdatedOn(session: Session): Machine | null {
        const { machineId, startedCliMtimeMs, startedBy, startedFromRunner } = session.metadata ?? {}
        if (!session.active || !machineId || startedCliMtimeMs === undefined) return null
        if (startedBy !== 'runner' && startedFromRunner !== true) return null
        const machine = this.deps.getMachine(machineId)
        const runner = machine?.metadata
        if (!machine?.active || machine.namespace !== session.namespace) return null
        if (!runner?.capabilities?.includes(MACHINE_CAPABILITIES.SessionBuildReport)) return null
        // A runner that is about to be replaced itself already starts the newer binary.
        if (typeof runner.startedCliMtimeMs !== 'number' || cliBinaryUpdatedOnDisk(runner)) return null
        return startedCliMtimeMs === runner.startedCliMtimeMs ? null : machine
    }
}
