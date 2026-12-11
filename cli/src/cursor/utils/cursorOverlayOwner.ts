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
import { isAbsolute } from 'node:path'
import { windowsSystemTool } from '@/utils/windowsSystemTools'

export const HAPI_MCP_OVERLAY_PID_START_ENV = 'HAPI_MCP_OVERLAY_PID_START'

/** Absolute credential directory resolved by the owning CLI. Not an origin stamp. */
export const HAPI_MCP_OVERLAY_HOME_ENV = 'HAPI_MCP_OVERLAY_HOME'

const MAX_ANCESTOR_WALK = 64

export type ProcessIdentity = {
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

/**
 * macOS `ps -o lstart=` prints local time and locale-dependent month names.
 * The installer and the MCP child can inherit different TZ or locale values,
 * so both probes pin the same zone and locale before comparing start strings.
 */
export const PS_IDENTITY_PROBE_ENV = {
    TZ: 'UTC',
    LC_ALL: 'C',
    LANG: 'C',
    LC_TIME: 'C',
} as const

function readPsIdentity(pid: number): ProcessIdentity | null {
    try {
        const out = execFileSync('ps', ['-o', 'ppid=', '-o', 'lstart=', '-p', String(pid)], {
            encoding: 'utf8',
            timeout: 2000,
            env: { ...process.env, ...PS_IDENTITY_PROBE_ENV },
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

/**
 * Parse CIM identity text: ParentProcessId, tab, CreationDate.
 * CreationDate is the Windows analogue of the Linux start-time pin, so a
 * reused pid cannot impersonate the overlay owner.
 */
export function parseWindowsProcessIdentity(out: string): ProcessIdentity | null {
    const tab = out.indexOf('\t')
    if (tab < 0) return null
    const ppid = Number(out.slice(0, tab))
    const start = out.slice(tab + 1).trim()
    if (!Number.isSafeInteger(ppid) || ppid < 0 || !start) return null
    return { ppid, start }
}

/**
 * True when the candidate parent started at or before the child.
 * Windows can reuse a dead parent's pid; a later CreationDate is not the
 * real parent. Linux start ticks use the same ordering.
 */
export function parentPredatesOrEqualsChild(parentStart: string, childStart: string): boolean {
    if (/^\d+$/.test(parentStart) && /^\d+$/.test(childStart)) {
        return Number(parentStart) <= Number(childStart)
    }
    const parentMs = Date.parse(parentStart)
    const childMs = Date.parse(childStart)
    if (Number.isFinite(parentMs) && Number.isFinite(childMs)) {
        return parentMs <= childMs
    }
    return true
}

/**
 * Native Windows has no POSIX ps. ParentProcessId and CreationDate come from
 * CIM Win32_Process, the same identity source as windowsProcessStop.ts.
 * CreationDate pins the process generation the way Linux start time does.
 * A failed CIM read withholds display_links. There is no ps fallback on win32.
 */
function readWindowsIdentity(pid: number): ProcessIdentity | null {
    try {
        const script = [
            "$ErrorActionPreference='Stop'",
            `$p=Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}"`,
            'if (-not $p) { exit 1 }',
            '$created = if ($p.CreationDate) { $p.CreationDate.ToUniversalTime().ToString("o") } else { "" }',
            'Write-Output ("{0}`t{1}" -f $p.ParentProcessId, $created)',
        ].join('; ')
        const out = execFileSync(windowsSystemTool('powershell'), [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            script,
        ], {
            encoding: 'utf8',
            timeout: 8000,
            windowsHide: true,
        }).trim()
        return parseWindowsProcessIdentity(out)
    } catch {
        return null
    }
}

function readIdentity(pid: number): ProcessIdentity | null {
    if (!Number.isSafeInteger(pid) || pid <= 0) return null
    if (process.platform === 'linux') return readLinuxIdentity(pid)
    if (process.platform === 'win32') return readWindowsIdentity(pid)
    return readPsIdentity(pid)
}

function readIdentityCached(
    pid: number,
    cache: Map<number, ProcessIdentity | null>,
): ProcessIdentity | null {
    if (cache.has(pid)) return cache.get(pid) ?? null
    const value = readIdentity(pid)
    cache.set(pid, value)
    return value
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

function isZombieProcess(pid: number): boolean {
    if (process.platform !== 'linux') return false
    try {
        const raw = readFileSync(`/proc/${pid}/stat`, 'utf8')
        const close = raw.lastIndexOf(')')
        if (close < 0) return false
        const state = raw.slice(close + 2).trim().split(/\s+/)[0]
        return state === 'Z'
    } catch {
        return false
    }
}

/**
 * True when the recorded overlay owner generation is still the live process.
 * Used at call time after the startup ancestry decision. This re-reads only
 * the owner identity, not the ancestor walk, so an orphaned bridge cannot
 * read the credential after that owner exits or the pid is reused.
 */
export function overlayOwnerGenerationStillLive(options: {
    overlayPid: number
    recordedStart: string
}): boolean {
    const overlayPid = options.overlayPid
    const recordedStart = options.recordedStart.trim()
    if (!Number.isSafeInteger(overlayPid) || overlayPid <= 0 || !recordedStart) {
        return false
    }
    if (!isProcessAlive(overlayPid) || isZombieProcess(overlayPid)) return false
    const live = readIdentity(overlayPid)
    return Boolean(live && live.start === recordedStart && isProcessAlive(overlayPid))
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
    const cache = new Map<number, ProcessIdentity | null>()
    const owner = readIdentityCached(overlayPid, cache)
    if (!owner || owner.start !== recordedStart) return false

    let current = options.selfPid ?? process.pid
    for (let i = 0; i < MAX_ANCESTOR_WALK; i++) {
        const identity = readIdentityCached(current, cache)
        if (!identity) return false
        if (identity.ppid === overlayPid) {
            const live = readIdentityCached(overlayPid, cache)
            if (!live || live.start !== recordedStart || !isProcessAlive(overlayPid)) {
                return false
            }
            return parentPredatesOrEqualsChild(live.start, identity.start)
        }
        if (identity.ppid <= 1 || identity.ppid === current) return false
        const parent = readIdentityCached(identity.ppid, cache)
        if (parent && !parentPredatesOrEqualsChild(parent.start, identity.start)) {
            return false
        }
        current = identity.ppid
    }
    return false
}

/**
 * Absolute HAPI home recorded by the owning CLI.
 *
 * MCP children lack HAPI_HOME because Cursor does not forward agent env. That
 * is the same root cause as the missing origin stamp. The owning CLI resolves
 * the absolute directory once and passes it as overlay configuration. The
 * bridge uses that path only after ancestry succeeds.
 *
 * A home path is not an entitlement claim. Knowing where the credential
 * directory is grants nothing; ownership is still proven separately by
 * live-owner ancestry. Config tells you where, ancestry decides whether.
 *
 * A missing or non-absolute value withholds display_links. Do not fall back to
 * HAPI_SESSION_ID, $HOME, the child's HAPI_HOME, the default home, or a
 * reconstructed process environment. Paths that contain spaces stay intact
 * because the value is not parsed out of ps output.
 */
export function readConfiguredOverlayHome(): string | null {
    const raw = process.env[HAPI_MCP_OVERLAY_HOME_ENV]
    if (typeof raw !== 'string' || raw.length === 0 || !isAbsolute(raw)) return null
    return raw
}

/**
 * When Cursor did not forward the origin stamp, accept the bound session only
 * if this bridge is inside the overlay owner's process tree and the owning CLI
 * recorded an absolute home. A missing home withholds display_links.
 *
 * Callers that advertise and later handle display_links should resolve this
 * once at bridge startup and reuse that decision. A CIM identity query starts
 * PowerShell, so the ancestor walk is not repeated on every call. Call time
 * still rechecks that the recorded owner generation is live, because an MCP
 * helper can survive the owning process.
 */
export function overlayOwnerAllowsDisplayLinks(bridgeSessionId: string | null): boolean {
    if (!bridgeSessionId) return false
    const pidRaw = process.env.HAPI_MCP_OVERLAY_PID?.trim() ?? ''
    const startRaw = process.env[HAPI_MCP_OVERLAY_PID_START_ENV]?.trim() ?? ''
    const overlayPid = Number(pidRaw)
    if (!pidRaw || !startRaw || !Number.isSafeInteger(overlayPid)) return false
    if (!isOverlayOwnerAncestor({ overlayPid, recordedStart: startRaw })) return false
    return readConfiguredOverlayHome() !== null
}
