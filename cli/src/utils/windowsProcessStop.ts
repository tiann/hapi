import { execFile } from 'node:child_process'
import { monotonicTimeMs } from './time'
import { windowsSystemTool } from './windowsSystemTools'

export type WindowsProcessEntry = { parentPid: number; marker: string | null; name: string; commandLine: string }
export type WindowsProcessTable = Map<number, WindowsProcessEntry>

// One complete CIM snapshot supplies ancestry AND generation markers. Launching
// PowerShell/tasklist for each member made a small tree take over a minute.
export function windowsProcessTableCommand(pids?: number[], includeCommandLine = false): string {
    if (pids?.length && !includeCommandLine) {
        // Verification needs only PID + generation, not another WMI table.
        // CIM truncates Windows FILETIME to microseconds; keep its existing
        // marker format so both sources identify the same process generation.
        return [
            "$ErrorActionPreference='Stop'", 'trap { exit 1 }', '$rows=@(',
            `foreach($processId in @(${pids.join(',')})){`,
            '  $p=$null',
            '  try { $p=[System.Diagnostics.Process]::GetProcessById($processId) }',
            '  catch [System.ArgumentException] { continue }',
            '  try {',
            '    try { $marker=$p.StartTime.ToUniversalTime().ToString("yyyy-MM-dd\'T\'HH:mm:ss.ffffff\'0Z\'", [System.Globalization.CultureInfo]::InvariantCulture) }',
            '    catch { if($p.HasExited){continue}; throw }',
            '    [pscustomobject]@{ProcessId=$processId;ParentProcessId=0;CreationDate=$marker}',
            '  } finally { if($p){$p.Dispose()} }',
            '}', ')', '@{complete=$true;processes=$rows} | ConvertTo-Json -Depth 4 -Compress',
        ].join('\n')
    }
    const properties = `ProcessId,ParentProcessId,CreationDate${includeCommandLine ? ',Name,CommandLine' : ''}`
    const filter = pids?.length ? ` -Filter "${pids.map(pid => `ProcessId = ${pid}`).join(' OR ')}"` : ''
    return [
        "$ErrorActionPreference='Stop'",
        'trap { exit 1 }',
        `$rows=@(Get-CimInstance Win32_Process -Property ${properties}${filter} | Select-Object ProcessId,ParentProcessId,Name,CommandLine,`,
        "  @{N='CreationDate';E={if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { $null }}})",
        '@{complete=$true;processes=$rows} | ConvertTo-Json -Depth 4 -Compress',
    ].join('\n')
}
export const WINDOWS_PROCESS_TABLE_COMMAND = windowsProcessTableCommand()

function execute(file: string, args: string[], timeout: number): Promise<string | null> {
    if (timeout <= 0) return Promise.resolve(null)
    return new Promise(resolve => {
        execFile(file, args, {
            encoding: 'utf8', windowsHide: true, timeout: Math.ceil(timeout),
            killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024,
        }, (error, stdout) => resolve(error ? null : stdout))
    })
}

export async function readWindowsProcessTable(timeout = 15_000, pids?: number[], includeCommandLine = false): Promise<WindowsProcessTable | null> {
    if (pids?.some(pid => !Number.isInteger(pid) || pid < 0)) return null
    const output = await execute(windowsSystemTool('powershell'), ['-NoProfile', '-NonInteractive', '-Command', windowsProcessTableCommand(pids, includeCommandLine)], timeout)
    if (output === null) return null
    try {
        const parsed = JSON.parse(output)
        if (parsed?.complete !== true || !Array.isArray(parsed.processes) || (!pids?.length && !parsed.processes.length)) return null
        const table: WindowsProcessTable = new Map()
        for (const entry of parsed.processes) {
            if (!entry || !Number.isInteger(entry.ProcessId) || entry.ProcessId < 0
                || !Number.isInteger(entry.ParentProcessId) || entry.ParentProcessId < 0
                || (entry.CreationDate !== null && typeof entry.CreationDate !== 'string')
                || table.has(entry.ProcessId)) return null
            table.set(entry.ProcessId, { parentPid: entry.ParentProcessId, marker: entry.CreationDate || null,
                name: typeof entry.Name === 'string' ? entry.Name : '',
                commandLine: typeof entry.CommandLine === 'string' ? entry.CommandLine : '',
            })
        }
        return table
    } catch { return null }
}

/** A failed probe conservatively keeps ownership; it must never authorize a kill. */
export function windowsGenerationMayBeAlive(table: WindowsProcessTable | null, pid: number, marker?: string): boolean {
    if (table === null) return true
    const entry = table.get(pid)
    return Boolean(entry && (!entry.marker || !marker || entry.marker === marker))
}

/** CIM and the direct probe share this fixed-width UTC creation marker. */
const isProcessCreationMarker = (marker?: string | null): marker is string =>
    !!marker && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{7}Z$/.test(marker)

export type ProcessStopSignalPhase = 'root' | 'descendant' | 'verified-rebound-descendant'
export type WindowsStopReport = { confirmed: boolean; phase: string; elapsedMs: number; snapshots: number }
export async function stopWindowsProcessTree(rootPid: number, force: boolean, report?: (result: WindowsStopReport) => void,
    callerDeadlineMs?: number, canSignal?: (phase?: ProcessStopSignalPhase) => boolean): Promise<boolean> {
    // Includes command startup, queries, signalling and verification, independent
    // of tree size. Each async child is killed when its remaining budget expires.
    const started = performance.now()
    const deadline = started + 45_000
    let phase = 'initial-snapshot', snapshots = 1
    const finish = (confirmed: boolean) => {
        report?.({ confirmed, phase, elapsedMs: Math.round(performance.now() - started), snapshots })
        return confirmed
    }
    // The cross-process preparation lease uses the OS-wide clock, not this
    // process's performance origin. Cap budgets without comparing origins.
    const remaining = () => Math.max(0, Math.min(deadline - performance.now(),
        callerDeadlineMs === undefined ? Infinity : callerDeadlineMs - monotonicTimeMs()))
    const signal = async (pid: number, hard: boolean, tree: boolean,
        signalPhase: ProcessStopSignalPhase = pid === rootPid ? 'root' : 'descendant'): Promise<'vetoed' | 'sent' | 'failed'> => {
        if (canSignal && !canSignal(signalPhase)) {
            phase = 'binding-veto'
            return 'vetoed'
        }
        phase = 'signal'
        const output = await execute(windowsSystemTool('taskkill'), [
            ...(hard ? ['/F'] : []), ...(tree ? ['/T'] : []), '/PID', String(pid),
        ], Math.min(5_000, remaining()))
        return output === null ? 'failed' : 'sent'
    }
    if (!remaining()) return finish(false)
    const initial = await readWindowsProcessTable(Math.min(15_000, remaining()))
    if (!initial) {
        // A transient CIM failure must not leave the cancellation path with no
        // termination attempt. A direct process probe still supplies a
        // generation-safe witness for the known root; descendants remain
        // unverified, so the result stays unconfirmed.
        phase = 'root-fallback-probe'; snapshots++
        const rootProbe = await readWindowsProcessTable(Math.min(5_000, remaining()), [rootPid])
        if (rootProbe?.get(rootPid)) await signal(rootPid, force, true)
        return finish(false)
    }
    const members = new Map<number, string | null>()
    // Every generation captured for a PID. Adoption overwrites `members`, but a
    // late child can predate the replacement, so the earlier marker is kept.
    const capturedGenerations = new Map<number, Set<string>>()
    const captureGeneration = (pid: number, marker: string | null) => {
        members.set(pid, marker)
        if (!marker) return
        const generations = capturedGenerations.get(pid) ?? new Set<string>()
        generations.add(marker)
        capturedGenerations.set(pid, generations)
    }
    const queue = [rootPid]
    while (queue.length) {
        const pid = queue.shift()!
        if (members.has(pid)) continue
        captureGeneration(pid, initial.get(pid)?.marker ?? null)
        for (const [child, entry] of initial) if (child !== pid && entry.parentPid === pid) queue.push(child)
    }

    const unresolved = new Map(members)
    // Members whose own subtree came from a host-wide snapshot. Their children
    // are already captured, so signalling them needs no second full scan.
    const expandedMembers = new Set<number>()
    const snapshot = () => {
        phase = 'verification-snapshot'; snapshots++
        return readWindowsProcessTable(Math.min(10_000, remaining()), [...unresolved.keys()])
    }
    const refresh = (table: WindowsProcessTable) => {
        for (const [pid, marker] of unresolved) {
            const current = table.get(pid)
            // A different known generation proves the ORIGINAL process exited.
            // Once resolved, PID reuse cannot reintroduce it into this tree.
            if (!current || (marker && current.marker && marker !== current.marker)) unresolved.delete(pid)
        }
    }
    refresh(initial)
    // A member can exit between snapshots and leave a child it started after the
    // last full scan. Targeted verification cannot see that child, so confirming
    // also proves no live process was created by a captured generation.
    const settle = async (captured?: WindowsProcessTable): Promise<boolean> => {
        let provided = captured
        for (let round = 0; round < 3; round++) {
            phase = 'completion-snapshot'
            snapshots++
            const table = provided ?? await readWindowsProcessTable(Math.min(10_000, remaining()))
            provided = undefined
            if (!table) return false
            refresh(table)
            if (unresolved.size) return false
            const lateChildren: number[] = []
            for (const [child, entry] of table) {
                const childGenerations = capturedGenerations.get(child)
                // The wrapper's own PID holding a new generation is the
                // replacement this stop preserves.
                if (child === rootPid && entry.marker && childGenerations && !childGenerations.has(entry.marker)) continue
                const parentGenerations = capturedGenerations.get(entry.parentPid)
                if (!parentGenerations || ![...parentGenerations].some(isProcessCreationMarker)) continue
                // A live child of a captured parent whose creation time is
                // unavailable cannot be ruled out as a late descendant.
                if (!isProcessCreationMarker(entry.marker)) return false
                const parentNow = table.get(entry.parentPid)?.marker
                const replacement =
                    parentNow && !parentGenerations.has(parentNow) && isProcessCreationMarker(parentNow)
                        ? parentNow
                        : undefined
                let provable = false
                for (const generation of parentGenerations) {
                    if (!isProcessCreationMarker(generation) || entry.marker <= generation) continue
                    // A live replacement that created this child owns it.
                    if (replacement && entry.marker >= replacement) continue
                    // The parent generation is gone, so this tool is provably
                    // the captured session's; a live parent keeps it ambiguous.
                    if (parentNow) return false
                    provable = true
                }
                if (provable) lateChildren.push(child)
            }
            if (!lateChildren.length) return true
            // Reap provable late children like any other verified generation.
            for (const child of lateChildren) {
                const marker = table.get(child)?.marker ?? null
                if (members.get(child) === marker) continue
                captureGeneration(child, marker)
                unresolved.set(child, marker)
                const fresh = await readWindowsProcessTable(Math.min(5_000, remaining()), [child])
                if (!fresh) return false
                const now = fresh.get(child)
                if (!now || (now.marker && now.marker !== marker)) {
                    unresolved.delete(child)
                    continue
                }
                if (await signal(child, true, false, 'verified-rebound-descendant') === 'vetoed') return false
            }
        }
        return false
    }
    if (!unresolved.size) return finish(await settle(initial))

    const originalRootExitedAfterVeto = async () => {
        const table = await snapshot()
        if (table) refresh(table)
        phase = 'binding-veto'
        return table !== null && !unresolved.has(rootPid)
    }

    // Recheck the root's generation immediately before tree-wide signalling.
    let current = await snapshot()
    if (!current) return finish(false)
    refresh(current)
    const rootMarker = members.get(rootPid)
    if (unresolved.has(rootPid) && rootMarker && current.get(rootPid)?.marker === rootMarker) {
        const result = await signal(rootPid, force, true)
        // The binding can disappear after a snapshot when the wrapper exits.
        // Never proceed based on a veto alone: verify the original generation.
        if (result === 'vetoed' && !await originalRootExitedAfterVeto()) return finish(false)
        if (!force && result === 'sent') {
            const graceDeadline = performance.now() + Math.min(2_000, remaining())
            while (unresolved.size && performance.now() < graceDeadline) {
                current = await snapshot()
                if (!current) return finish(false)
                refresh(current)
                if (unresolved.size && performance.now() < graceDeadline) {
                    await new Promise(resolve => setTimeout(resolve, Math.min(100, graceDeadline - performance.now())))
                }
            }
        }
    }

    if (!force && remaining()) {
        // A console tree can grow while soft termination is refused or drains.
        // Capture those descendants before escalation, rather than killing only
        // the original PIDs and mistaking their exit for complete cleanup.
        phase = 'escalation-snapshot'; snapshots++
        const expanded = await readWindowsProcessTable(Math.min(15_000, remaining()))
        if (!expanded) return finish(false)
        refresh(expanded)
        const root = expanded.get(rootPid)
        if (!root || (rootMarker && root.marker === rootMarker)) {
            const pending = [rootPid], seen = new Set<number>()
            while (pending.length) {
                const pid = pending.shift()!
                if (seen.has(pid)) continue
                seen.add(pid)
                const entry = expanded.get(pid)
                if (entry && !members.has(pid)) {
                    captureGeneration(pid, entry.marker)
                    unresolved.set(pid, entry.marker)
                }
                for (const [child, candidate] of expanded) if (child !== pid && candidate.parentPid === pid) pending.push(child)
            }
        }
        // Never tree-kill a replacement root. Recheck once more after the full
        // snapshot so a slow CIM scan cannot authorize signalling a reused PID.
        if (unresolved.has(rootPid) && rootMarker && root?.marker === rootMarker) {
            current = await snapshot()
            if (!current) return finish(false)
            refresh(current)
            if (unresolved.has(rootPid) && current.get(rootPid)?.marker === rootMarker) {
                if (await signal(rootPid, true, true) === 'vetoed' && !await originalRootExitedAfterVeto()) return finish(false)
            }
        }
    }

    const stopReboundDescendant = async (pid: number, expected: string): Promise<boolean> => {
        // A numeric parent PID alone cannot prove ancestry through PID reuse, so
        // every step is checked against the captured generations.
        if (pid === rootPid || !isProcessCreationMarker(rootMarker) || !isProcessCreationMarker(expected)
            || initial.get(pid)?.marker !== expected || !canSignal?.('verified-rebound-descendant')) return false
        for (let child = pid; child !== rootPid;) {
            const entry = initial.get(child)
            const parent = entry && initial.get(entry.parentPid)
            if (!entry || !isProcessCreationMarker(entry.marker) || !isProcessCreationMarker(parent?.marker)
                || parent.marker >= entry.marker) return false
            child = entry.parentPid
        }
        if (expandedMembers.has(pid) && members.get(pid) === expected) {
            // This generation and its subtree already came from one rebound
            // scan; a targeted check is enough before its own signal.
            const fresh = await readWindowsProcessTable(Math.min(5_000, remaining()), [pid])
            if (!fresh) return false
            const now = fresh.get(pid)
            if (!now || (now.marker && now.marker !== expected)) {
                unresolved.delete(pid)
                return true
            }
            return await signal(pid, true, false, 'verified-rebound-descendant') !== 'vetoed'
        }
        phase = 'rebound-descendant-probe'; snapshots++
        // One host-wide snapshot supplies the survivor's own subtree as well as
        // both generations. A tool the survivor launched after the initial
        // snapshot must join the verification set, otherwise its parent's exit
        // would confirm a stop while that tool keeps running.
        const table = await readWindowsProcessTable(Math.min(15_000, remaining()))
        if (!table) return false
        const liveChildOf = (parent: number) => [...table].some(([child, entry]) => child !== parent && entry.parentPid === parent)
        const survivor = table.get(pid)
        if (!survivor || (survivor.marker && survivor.marker !== expected)) {
            // The survivor exited (or was reused) while its snapshot was in
            // flight. Its own children are still enumerated here: a tool it
            // started after the initial snapshot must never be confirmed away.
            // A live replacement owns whatever it started; an exited survivor's
            // child can no longer be attributed, so the stop stays unconfirmed.
            if (!survivor && liveChildOf(pid)) return false
            unresolved.delete(pid)
            return true
        }
        // A live row without a readable marker cannot prove either generation.
        if (!survivor.marker) return false
        const replacement = table.get(rootPid)?.marker
        // The original child predates this root generation and cannot belong to
        // it. Its own subtree is still the session's, so collect every verified
        // descendant and signal each PID on its own: a replacement wrapper can
        // sit BELOW the survivor (it reused the captured wrapper's PID), and a
        // tree kill would terminate it together with its sessions.
        if (!isProcessCreationMarker(replacement) || replacement <= expected) return false
        const targets: number[] = []
        const subtreeQueue = [pid], subtreeSeen = new Set<number>()
        while (subtreeQueue.length) {
            const child = subtreeQueue.shift()!
            if (subtreeSeen.has(child)) continue
            subtreeSeen.add(child)
            const entry = table.get(child)
            if (!entry) continue
            if (child !== pid) {
                const captured = members.get(child)
                const parentMarker = table.get(entry.parentPid)?.marker
                const ordered = isProcessCreationMarker(entry.marker) && isProcessCreationMarker(parentMarker)
                    && parentMarker < entry.marker
                if (captured && entry.marker && captured !== entry.marker) {
                    // The wrapper's own PID is the replacement to preserve. Any
                    // other reused PID that its parent provably created is a NEW
                    // child of this tree, so adopt its current generation.
                    if (child === rootPid || !ordered) continue
                    captureGeneration(child, entry.marker)
                    targets.push(child)
                } else if (!ordered) continue
                else if (!members.has(child)) {
                    captureGeneration(child, entry.marker)
                    targets.push(child)
                }
            }
            for (const [next, candidate] of table) if (next !== child && candidate.parentPid === child) subtreeQueue.push(next)
        }
        for (const target of targets) {
            unresolved.set(target, members.get(target) ?? null)
            expandedMembers.add(target)
        }
        for (const child of subtreeSeen) expandedMembers.add(child)
        // Deepest first: killing a parent first would orphan children that may
        // still spawn replacements before their own signal lands.
        for (const target of [...targets].reverse()) {
            const fresh = await readWindowsProcessTable(Math.min(10_000, remaining()), [target])
            if (!fresh) return false
            const current = fresh.get(target)
            if (!current || (current.marker && current.marker !== members.get(target))) {
                unresolved.delete(target)
                continue
            }
            if (await signal(target, true, false, 'verified-rebound-descendant') === 'vetoed') return false
        }
        // The survivor itself already passed its generation check above.
        const survivorProbe = await readWindowsProcessTable(Math.min(10_000, remaining()), [pid])
        if (!survivorProbe) return false
        const survivorAlive = survivorProbe.get(pid)
        if (!survivorAlive || (survivorAlive.marker && survivorAlive.marker !== expected)) {
            unresolved.delete(pid)
            return true
        }
        return await signal(pid, true, false, 'verified-rebound-descendant') !== 'vetoed'
    }

    // A missing intermediate process disconnects a survivor from the root's
    // taskkill /T traversal. Expand each surviving generation's OWN subtree,
    // including new children, before forcing that subtree and verifying it.
    // Outermost first: expanding a survivor captures its whole subtree, so the
    // later entries need no snapshot of their own. Newly spawned children are
    // caught by the completion snapshot instead of a per-member host-wide scan.
    const pendingSignals = [...unresolved.keys()]
    const scheduled = new Map(pendingSignals.map(pid => [pid, unresolved.get(pid) ?? null]))
    // Newly captured members must be queued before any early `continue`, or a
    // survivor discovered by the rebound branch would only be polled to the
    // deadline instead of reporting its unconfirmed outcome promptly.
    const schedulePending = () => {
        for (const child of unresolved.keys()) {
            const generation = unresolved.get(child) ?? null
            // A PID queued for another generation still needs its own entry: the
            // adopted process is a different process with its own signal.
            if (scheduled.get(child) === generation && scheduled.has(child)) continue
            scheduled.set(child, generation)
            pendingSignals.push(child)
        }
    }
    for (let index = 0; index < pendingSignals.length; index++) {
        const pid = pendingSignals[index]
        if (!unresolved.size) return finish(await settle())
        if (!remaining()) return finish(false)
        current = await snapshot()
        if (!current) return finish(false)
        refresh(current)
        if (!unresolved.size) return finish(await settle())
        const expected = unresolved.get(pid)
        if (!expected || current.get(pid)?.marker !== expected) continue
        if (pid !== rootPid && canSignal && !canSignal('descendant')) {
            if (!await stopReboundDescendant(pid, expected)) return finish(false)
            schedulePending()
            continue
        }
        if (expandedMembers.has(pid)) {
            // One host-wide scan already captured this member and its children;
            // a targeted generation check is enough before its own signal.
            if (unresolved.has(pid) && current.get(pid)?.marker === expected
                && await signal(pid, true, false) === 'vetoed'
                && !(pid === rootPid ? await originalRootExitedAfterVeto() : await stopReboundDescendant(pid, expected))) return finish(false)
            schedulePending()
            continue
        }
        phase = 'survivor-subtree-snapshot'; snapshots++
        const subtree = await readWindowsProcessTable(Math.min(15_000, remaining()))
        if (!subtree) return finish(false)
        refresh(subtree)
        if (!unresolved.has(pid) || subtree.get(pid)?.marker !== expected) continue
        const descendants = [pid], seen = new Set<number>()
        while (descendants.length) {
            const child = descendants.shift()!
            if (seen.has(child)) continue
            seen.add(child)
            const entry = subtree.get(child)
            if (!entry) continue
            const captured = members.get(child)
            const parentMarker = subtree.get(entry.parentPid)?.marker
            const ordered = child !== pid && members.has(entry.parentPid)
                && members.get(entry.parentPid) === parentMarker
                && isProcessCreationMarker(entry.marker) && isProcessCreationMarker(parentMarker)
                && parentMarker < entry.marker
            if (captured && entry.marker && captured !== entry.marker) {
                // The wrapper's own PID is the replacement to preserve. Any
                // other reused PID that a captured parent provably created is a
                // NEW child of this tree, so adopt its current generation.
                if (child === rootPid || !ordered) continue
                captureGeneration(child, entry.marker)
                unresolved.set(child, entry.marker)
            } else if (!members.has(child)) {
                captureGeneration(child, entry.marker)
                unresolved.set(child, entry.marker)
            }
            for (const [next, candidate] of subtree) if (next !== child && candidate.parentPid === child) descendants.push(next)
        }
        for (const child of seen) expandedMembers.add(child)
        current = await snapshot()
        if (!current) return finish(false)
        refresh(current)
        // Signal this generation alone. Its captured members are queued below
        // and stopped individually, so a tree kill cannot reach a replacement
        // wrapper that a survivor started under the reused root PID (it may not
        // have reported a binding yet, which leaves the guard open).
        if (unresolved.has(pid) && current.get(pid)?.marker === expected
            && await signal(pid, true, false) === 'vetoed'
            && !(pid === rootPid ? await originalRootExitedAfterVeto() : await stopReboundDescendant(pid, expected))) return finish(false)
        schedulePending()
    }
    while (remaining()) {
        current = await snapshot()
        if (!current) return finish(false)
        refresh(current)
        if (!unresolved.size) return finish(await settle())
        await new Promise(resolve => setTimeout(resolve, Math.min(100, remaining())))
    }
    return finish(false)
}
