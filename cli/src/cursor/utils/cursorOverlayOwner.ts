/**
 * Overlay owner identity for Cursor MCP display_links.
 *
 * Cursor starts MCP children from mcp.json and does not forward the agent
 * environment, so HAPI_CURSOR_ORIGIN_SESSION_ID never reaches the bridge.
 * Stamping that origin into mcp.json would let any loader present a matching
 * origin. Ownership is instead the live overlay owner process: the installing
 * CLI pid, pinned by start time, must be an ancestor of this bridge.
 *
 * Kill criterion: a supported Cursor launch that starts MCP children outside
 * the owning CLI tree breaks this. Do not drop the ancestry walk to "simplify"
 * registration.
 */

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export const HAPI_MCP_OVERLAY_PID_START_ENV = 'HAPI_MCP_OVERLAY_PID_START'

const MAX_ANCESTOR_WALK = 64

type ProcessIdentity = {
    ppid: number
    start: string
}

function readLinuxIdentity(pid: number): ProcessIdentity | null {
    try {
        const raw = readFileSync(`/proc/${pid}/stat`, 'utf8')
        const close = raw.lastIndexOf(')')
        if (close < 0) return null
        const rest = raw.slice(close + 2).trim().split(/\s+/)
        const ppid = Number(rest[1])
        const start = rest[19]
        if (!Number.isSafeInteger(ppid) || ppid < 0 || !start || !/^\d+$/.test(start)) {
            return null
        }
        return { ppid, start }
    } catch {
        return null
    }
}

function readPsIdentity(pid: number): ProcessIdentity | null {
    try {
        const out = execFileSync('ps', ['-o', 'ppid=', '-o', 'lstart=', '-p', String(pid)], {
            encoding: 'utf8',
            timeout: 2000,
        }).trim()
        const match = out.match(/^(\d+)\s+(.+)$/)
        if (!match) return null
        const ppid = Number(match[1])
        const start = match[2].trim().replace(/\s+/g, ' ')
        if (!Number.isSafeInteger(ppid) || ppid < 0 || !start) return null
        return { ppid, start }
    } catch {
        return null
    }
}

function readIdentity(pid: number): ProcessIdentity | null {
    if (!Number.isSafeInteger(pid) || pid <= 0) return null
    if (process.platform === 'linux') return readLinuxIdentity(pid)
    return readPsIdentity(pid)
}

export function readProcessStartTime(pid: number): string | null {
    return readIdentity(pid)?.start ?? null
}

function isProcessAlive(pid: number): boolean {
    try {
        process.kill(pid, 0)
        return true
    } catch (error) {
        const code = error && typeof error === 'object' && 'code' in error
            ? (error as { code?: string }).code
            : undefined
        return code !== 'ESRCH'
    }
}

/**
 * True only when overlayPid is alive, is this exact recorded process, and is
 * an ancestor of the current process. The current process itself does not count.
 */
export function isOverlayOwnerAncestor(options: {
    overlayPid: number
    recordedStart: string
    selfPid?: number
}): boolean {
    const overlayPid = options.overlayPid
    const recordedStart = options.recordedStart.trim()
    if (!Number.isSafeInteger(overlayPid) || overlayPid <= 0 || !recordedStart) {
        return false
    }
    if (!isProcessAlive(overlayPid)) return false
    const owner = readIdentity(overlayPid)
    if (!owner || owner.start !== recordedStart) return false

    let current = options.selfPid ?? process.pid
    for (let i = 0; i < MAX_ANCESTOR_WALK; i++) {
        const identity = readIdentity(current)
        if (!identity) return false
        if (identity.ppid === overlayPid) {
            const live = readIdentity(overlayPid)
            return live !== null && live.start === recordedStart && isProcessAlive(overlayPid)
        }
        if (identity.ppid <= 1 || identity.ppid === current) return false
        current = identity.ppid
    }
    return false
}

/**
 * HAPI_HOME of the overlay owner.
 *
 * MCP children lack HAPI_HOME because Cursor does not forward agent env. That
 * is the same root cause as the missing origin stamp. The token must come from
 * the overlay owner's home, not from this child's environment.
 *
 * Overlay owners are CLI processes whose environ is same-user readable. If
 * that read ever fails we withhold rather than guess. Do not fall back to
 * HAPI_SESSION_ID, $HOME, the child's HAPI_HOME, or the default home.
 *
 * A successful read with HAPI_HOME unset is not a failed read: that owner
 * really uses the default home, matching resolveHapiHomeDir.
 *
 * Returns null when the owner environment cannot be read.
 */
export function readOverlayOwnerHome(pid: number): string | null {
    if (!Number.isSafeInteger(pid) || pid <= 0) return null
    let environText: string | null = null
    if (process.platform === 'linux') {
        try {
            environText = readFileSync(`/proc/${pid}/environ`).toString('utf8')
        } catch {
            return null
        }
    } else {
        try {
            environText = execFileSync('ps', ['eww', '-p', String(pid), '-o', 'command='], {
                encoding: 'utf8',
                timeout: 2000,
            })
        } catch {
            return null
        }
    }
    if (!environText) return null
    let home: string | undefined
    const entries = environText.includes('\0') ? environText.split('\0') : environText.split(/\s+/)
    for (const entry of entries) {
        if (entry.startsWith('HAPI_HOME=')) {
            home = entry.slice('HAPI_HOME='.length)
            break
        }
    }
    if (home && home.length > 0) {
        return resolve(home.replace(/^~(?=[\\/]|$)/, homedir()))
    }
    return join(homedir(), '.hapi')
}

/**
 * When Cursor did not forward the origin stamp, accept the bound session only
 * if this bridge is inside the overlay owner's process tree and that owner's
 * home can be read. An unreadable owner environ withholds display_links.
 */
export function overlayOwnerAllowsDisplayLinks(bridgeSessionId: string | null): boolean {
    if (!bridgeSessionId) return false
    const pidRaw = process.env.HAPI_MCP_OVERLAY_PID?.trim() ?? ''
    const startRaw = process.env[HAPI_MCP_OVERLAY_PID_START_ENV]?.trim() ?? ''
    const overlayPid = Number(pidRaw)
    if (!pidRaw || !startRaw || !Number.isSafeInteger(overlayPid)) return false
    if (!isOverlayOwnerAncestor({ overlayPid, recordedStart: startRaw })) return false
    return readOverlayOwnerHome(overlayPid) !== null
}
