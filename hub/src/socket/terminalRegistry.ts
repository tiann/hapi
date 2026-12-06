export const DEFAULT_CLI_DISCONNECT_GRACE_MS = 180_000

export type TerminalRegistryEntry = {
    terminalId: string
    sessionId: string
    socketId: string
    cliSocketId: string
    idleTimer: ReturnType<typeof setTimeout> | null
    cliGraceTimer: ReturnType<typeof setTimeout> | null
    cliDetached: boolean
}

type TerminalRegistryOptions = {
    idleTimeoutMs: number
    cliGraceTimeoutMs?: number
    onIdle?: (entry: TerminalRegistryEntry) => void
    onCliGraceExpired?: (entry: TerminalRegistryEntry) => void
    // Fired whenever an entry is genuinely removed (close / idle / CLI gone), but NOT on a same-id reconnect re-register, so per-terminal
    // resources (e.g. the scrollback buffer) are released without wiping a
    // reconnecting client's state.
    onRemove?: (entry: TerminalRegistryEntry) => void
}

export class TerminalRegistry {
    private readonly terminals = new Map<string, TerminalRegistryEntry>()
    private readonly terminalsBySocket = new Map<string, Set<string>>()
    private readonly terminalsBySession = new Map<string, Set<string>>()
    private readonly terminalsByCliSocket = new Map<string, Set<string>>()
    private readonly idleTimeoutMs: number
    private readonly cliGraceTimeoutMs: number
    private readonly onIdle?: (entry: TerminalRegistryEntry) => void
    private readonly onCliGraceExpired?: (entry: TerminalRegistryEntry) => void
    private readonly onRemove?: (entry: TerminalRegistryEntry) => void

    constructor(options: TerminalRegistryOptions) {
        this.idleTimeoutMs = options.idleTimeoutMs
        this.cliGraceTimeoutMs = options.cliGraceTimeoutMs ?? DEFAULT_CLI_DISCONNECT_GRACE_MS
        this.onIdle = options.onIdle
        this.onCliGraceExpired = options.onCliGraceExpired
        this.onRemove = options.onRemove
    }

    register(terminalId: string, sessionId: string, socketId: string, cliSocketId: string): TerminalRegistryEntry | null {
        const existing = this.terminals.get(terminalId)
        if (existing) {
            if (existing.socketId === socketId) {
                if (existing.cliSocketId !== cliSocketId || existing.cliDetached) {
                    this.removeFromIndex(this.terminalsByCliSocket, existing.cliSocketId, terminalId)
                    existing.cliSocketId = cliSocketId
                    existing.cliDetached = false
                    if (existing.cliGraceTimer) {
                        clearTimeout(existing.cliGraceTimer)
                        existing.cliGraceTimer = null
                    }
                    this.addToIndex(this.terminalsByCliSocket, cliSocketId, terminalId)
                }
                return existing
            }
            if (existing.sessionId !== sessionId) {
                return null
            }
            // Same session, different socket — stale entry from a previous
            // connection (e.g. socket reconnect in a PWA). Terminal IDs are
            // client-generated UUIDs so cross-client collisions are not a
            // realistic concern; clean up and re-register. Skip onRemove so the
            // reconnecting client keeps its scrollback buffer.
            this.remove(terminalId, false)
        }

        const entry: TerminalRegistryEntry = {
            terminalId,
            sessionId,
            socketId,
            cliSocketId,
            idleTimer: null,
            cliGraceTimer: null,
            cliDetached: false
        }

        this.terminals.set(terminalId, entry)
        this.addToIndex(this.terminalsBySocket, socketId, terminalId)
        this.addToIndex(this.terminalsBySession, sessionId, terminalId)
        this.addToIndex(this.terminalsByCliSocket, cliSocketId, terminalId)
        this.scheduleIdle(entry)

        return entry
    }

    markActivity(terminalId: string): void {
        const entry = this.terminals.get(terminalId)
        if (!entry) {
            return
        }
        this.scheduleIdle(entry)
    }

    get(terminalId: string): TerminalRegistryEntry | null {
        return this.terminals.get(terminalId) ?? null
    }

    remove(terminalId: string, fireOnRemove = true): TerminalRegistryEntry | null {
        const entry = this.terminals.get(terminalId)
        if (!entry) {
            return null
        }

        this.terminals.delete(terminalId)
        this.removeFromIndex(this.terminalsBySocket, entry.socketId, terminalId)
        this.removeFromIndex(this.terminalsBySession, entry.sessionId, terminalId)
        this.removeFromIndex(this.terminalsByCliSocket, entry.cliSocketId, terminalId)
        if (entry.idleTimer) {
            clearTimeout(entry.idleTimer)
            entry.idleTimer = null
        }
        if (entry.cliGraceTimer) {
            clearTimeout(entry.cliGraceTimer)
            entry.cliGraceTimer = null
        }
        if (fireOnRemove) {
            this.onRemove?.(entry)
        }

        return entry
    }

    detachBySocket(socketId: string): TerminalRegistryEntry[] {
        const ids = this.terminalsBySocket.get(socketId)
        if (!ids || ids.size === 0) {
            return []
        }
        const entries = Array.from(ids)
            .map((terminalId) => this.terminals.get(terminalId))
            .filter(Boolean) as TerminalRegistryEntry[]
        this.terminalsBySocket.delete(socketId)
        return entries
    }

    /**
     * Detach terminals owned by a disconnected CLI socket without killing their
     * registry entries or scrollback buffers immediately. Each entry gets a
     * grace window (default 180s) for the CLI socket to reconnect and send
     * `terminal:reattach`; only after the grace window expires are they removed.
     */
    detachByCliSocket(cliSocketId: string): TerminalRegistryEntry[] {
        const ids = this.terminalsByCliSocket.get(cliSocketId)
        if (!ids || ids.size === 0) {
            return []
        }
        const entries = Array.from(ids)
            .map((terminalId) => this.terminals.get(terminalId))
            .filter(Boolean) as TerminalRegistryEntry[]
        this.terminalsByCliSocket.delete(cliSocketId)

        for (const entry of entries) {
            entry.cliDetached = true
            if (entry.cliGraceTimer) {
                clearTimeout(entry.cliGraceTimer)
                entry.cliGraceTimer = null
            }
            if (this.cliGraceTimeoutMs <= 0) {
                this.onCliGraceExpired?.(entry)
                this.remove(entry.terminalId)
                continue
            }
            entry.cliGraceTimer = setTimeout(() => {
                const current = this.terminals.get(entry.terminalId)
                if (!current || !current.cliDetached) {
                    return
                }
                this.onCliGraceExpired?.(current)
                this.remove(entry.terminalId)
            }, this.cliGraceTimeoutMs)
            entry.cliGraceTimer.unref?.()
        }

        return entries
    }

    /**
     * Rebind surviving terminals for `sessionId` to a reconnected CLI socket.
     * Detached entries missing from `aliveTerminalIds` are removed immediately.
     */
    reattachBySession(
        sessionId: string,
        newCliSocketId: string,
        aliveTerminalIds: ReadonlySet<string>
    ): { reattached: TerminalRegistryEntry[]; expired: TerminalRegistryEntry[] } {
        const ids = this.terminalsBySession.get(sessionId)
        if (!ids || ids.size === 0) {
            return { reattached: [], expired: [] }
        }
        const reattached: TerminalRegistryEntry[] = []
        const expired: TerminalRegistryEntry[] = []
        for (const terminalId of Array.from(ids)) {
            const entry = this.terminals.get(terminalId)
            if (!entry) continue
            if (aliveTerminalIds.has(terminalId)) {
                this.removeFromIndex(this.terminalsByCliSocket, entry.cliSocketId, terminalId)
                entry.cliSocketId = newCliSocketId
                entry.cliDetached = false
                if (entry.cliGraceTimer) {
                    clearTimeout(entry.cliGraceTimer)
                    entry.cliGraceTimer = null
                }
                this.addToIndex(this.terminalsByCliSocket, newCliSocketId, terminalId)
                this.scheduleIdle(entry)
                reattached.push(entry)
            } else if (entry.cliDetached) {
                const removed = this.remove(terminalId)
                if (removed) expired.push(removed)
            }
        }
        return { reattached, expired }
    }

    removeByCliSocket(socketId: string): TerminalRegistryEntry[] {
        const ids = this.terminalsByCliSocket.get(socketId)
        if (!ids || ids.size === 0) {
            return []
        }
        return Array.from(ids).map((terminalId) => this.remove(terminalId)).filter(Boolean) as TerminalRegistryEntry[]
    }

    countForSocket(socketId: string): number {
        return this.terminalsBySocket.get(socketId)?.size ?? 0
    }

    countForSession(sessionId: string): number {
        return this.terminalsBySession.get(sessionId)?.size ?? 0
    }

    private scheduleIdle(entry: TerminalRegistryEntry): void {
        if (this.idleTimeoutMs <= 0) {
            return
        }

        if (entry.idleTimer) {
            clearTimeout(entry.idleTimer)
        }

        entry.idleTimer = setTimeout(() => {
            const current = this.terminals.get(entry.terminalId)
            if (!current) {
                return
            }
            this.onIdle?.(current)
            this.remove(entry.terminalId)
        }, this.idleTimeoutMs)
    }

    private addToIndex(index: Map<string, Set<string>>, key: string, terminalId: string): void {
        const set = index.get(key)
        if (set) {
            set.add(terminalId)
        } else {
            index.set(key, new Set([terminalId]))
        }
    }

    private removeFromIndex(index: Map<string, Set<string>>, key: string, terminalId: string): void {
        const set = index.get(key)
        if (!set) {
            return
        }
        set.delete(terminalId)
        if (set.size === 0) {
            index.delete(key)
        }
    }
}
