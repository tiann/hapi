import type { ChildProcess } from 'node:child_process';
import spawn from 'cross-spawn';
import { readdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import { HAPI_SESSION_ID_ENV } from '@/agent/cursorOriginEnv';
import { monotonicTimeMs } from '@/utils/time';
import { stopWindowsProcessTree, type WindowsStopReport } from './windowsProcessStop';
import { windowsSystemTool } from './windowsSystemTools';

export const isWindows = (): boolean => process.platform === 'win32';

/** Bound hung WMI/tasklist/ps so a wedged spawn cannot darken the runner (#1911 Overseer B3). */
const SPAWN_SYNC_TIMEOUT_MS = 10_000;

export type ProcessLiveness = 'alive' | 'exited' | 'unknown';

/**
 * 'unknown' only on Windows, when tasklist failed (e.g. timed out) and the
 * signal-0 fallback threw: that fallback is unreliable on win32, so its
 * failure is not proof that the process exited.
 */
export function probeProcessLiveness(pid: number): ProcessLiveness {
  if (!Number.isFinite(pid) || pid <= 0) {
    return 'exited';
  }

  // Windows: prefer tasklist. Bun/Node `process.kill(pid, 0)` is unreliable as a
  // liveness probe on win32 and can disagree with the console tree taskkill sees.
  if (isWindows()) {
    try {
      const result = spawn.sync(
        windowsSystemTool('tasklist'),
        ['/FI', `PID eq ${pid}`, '/NH'],
        { stdio: 'pipe', windowsHide: true, encoding: 'utf8', timeout: SPAWN_SYNC_TIMEOUT_MS }
      );
      if (!result.error && result.status === 0) {
        const out = (result.stdout?.toString() ?? '').trim();
        if (!out || /no tasks/i.test(out)) return 'exited';
        return new RegExp(`(^|\\D)${pid}(\\D|$)`).test(out) ? 'alive' : 'exited';
      }
    } catch {
      // fall through to signal-0 probe
    }
  }

  try {
    process.kill(pid, 0);
    return 'alive';
  } catch {
    return isWindows() ? 'unknown' : 'exited';
  }
}

export function isProcessAlive(pid: number): boolean {
  return probeProcessLiveness(pid) === 'alive';
}

/**
 * Shared Win32 generation marker: CIM CreationDate as UTC round-trip ISO.
 * Must match orphan list + recheck — ConvertTo-Json of a raw DateTime emits
 * `/Date(...)/` on Windows PowerShell 5.1 (#1911 bot Major).
 */
export const WINDOWS_CIM_CREATION_DATE_MARKER_EXPR =
  "$_.CreationDate.ToUniversalTime().ToString('o')";

/** PowerShell -Command body for the argv orphan process list (CIM + JSON). */
export function windowsProcessListCimCommand(): string {
  // Fail closed: non-terminating CIM errors must not yield empty stdout with
  // exit 0 (that was misread as "no orphans" → false archive-ok). #1911 B2.
  // Note: Stop on the whole enumeration means one transient per-instance WMI
  // error aborts the scan → still_alive until it clears (availability trap,
  // fail-closed; #1911 Overseer non-blocker).
  return [
    "$ErrorActionPreference='Stop'",
    'trap { exit 1 }',
    'Get-CimInstance Win32_Process | Select-Object ProcessId,Name,CommandLine,'
      + `@{N='CreationDate';E={if ($_.CreationDate) { ${WINDOWS_CIM_CREATION_DATE_MARKER_EXPR} } else { $null }}}`
      + ' | ConvertTo-Json -Compress',
  ].join('\n')
}

/** PowerShell -Command body for a single-PID start-marker probe. */
export function windowsProcessMarkerCimCommand(pid: number): string {
  const expr = WINDOWS_CIM_CREATION_DATE_MARKER_EXPR.replace(/\$_/g, '$p');
  return (
    `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}"; `
    + `if ($p -and $p.CreationDate) { ${expr} }`
  );
}

/** Linux boot and thread identity are independent of a potentially reused PID. */
export function normalizeBootId(value: unknown): string | null {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value.trim())
    ? value.trim().toLowerCase()
    : null;
}

export function getSystemBootId(): string | null {
  if (process.platform !== 'linux') return null;
  try {
    return normalizeBootId(readFileSync('/proc/sys/kernel/random/boot_id', 'utf8'));
  } catch {
    return null;
  }
}

export function getProcessThreadGroupId(pid: number): number | null {
  if (process.platform !== 'linux' || !Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    const status = readFileSync(`/proc/${pid}/status`, 'utf8');
    const match = /^Tgid:[ \t]+([0-9]+)[ \t]*$/m.exec(status);
    const tgid = match ? Number(match[1]) : 0;
    return Number.isSafeInteger(tgid) && tgid > 0 ? tgid : null;
  } catch {
    return null;
  }
}

/** Stable marker for one OS PID generation; null means the platform probe failed. */
export function getProcessStartMarker(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (isWindows()) {
    // CIM already answers whether this PID has a readable generation. A
    // preceding tasklist adds a process launch without strengthening identity.
    // Same UTC ISO 'o' string as orphanReap listWindowsProcessesWithCommandLine.
    // Do not print raw DateTime or use WMIC DMTF (format mismatch skips reap).
    const powershell = spawn.sync(windowsSystemTool('powershell'), [
      '-NoProfile', '-NonInteractive', '-Command',
      windowsProcessMarkerCimCommand(pid),
    ], { stdio: 'pipe', windowsHide: true, timeout: SPAWN_SYNC_TIMEOUT_MS });
    if (!powershell.error && powershell.status === 0) {
      const marker = powershell.stdout?.toString().trim();
      if (marker) return marker;
    }
    return null;
  }
  if (!isProcessAlive(pid)) return null;
  const result = spawn.sync('ps', ['-p', String(pid), '-o', 'lstart='], {
    stdio: 'pipe',
    env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    timeout: SPAWN_SYNC_TIMEOUT_MS,
  });
  if (result.error || result.status !== 0) return null;
  return result.stdout?.toString().trim() || null;
}

type WindowsProcess = { pid: number; parentPid: unknown; startMarker: string | null };

/** A fresh complete listing. Null means unavailable, never proof of absence. */
function listWindowsProcesses(): WindowsProcess[] | null {
  try {
    const command = [
      "$ErrorActionPreference='Stop'",
      'trap { exit 1 }',
      'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,'
        + `@{N='CreationDate';E={if ($_.CreationDate) { ${WINDOWS_CIM_CREATION_DATE_MARKER_EXPR} } else { $null }}}`
        + ' | ConvertTo-Json -Compress',
    ].join('\n');
    const result = spawn.sync(windowsSystemTool('powershell'), ['-NoProfile', '-NonInteractive', '-Command', command], {
      encoding: 'utf8', windowsHide: true, timeout: SPAWN_SYNC_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024
    });
    if (result.error || result.status !== 0) return null;
    const parsed: unknown = JSON.parse(result.stdout?.toString() ?? '');
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    const processes = new Map<number, WindowsProcess>();
    for (const value of rows) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
      const row = value as Record<string, unknown>;
      if (typeof row.ProcessId !== 'number' || !Number.isInteger(row.ProcessId)
        || row.ProcessId < 0 || processes.has(row.ProcessId)) return null;
      processes.set(row.ProcessId, {
        pid: row.ProcessId,
        parentPid: row.ParentProcessId,
        startMarker: typeof row.CreationDate === 'string' && row.CreationDate.length > 0 ? row.CreationDate : null,
      });
    }
    // This caller remains alive for the whole query. Missing it makes the
    // listing unverifiable; do not infer that any other PID has exited.
    return processes.has(process.pid) ? [...processes.values()] : null;
  } catch { return null; }
}

export function readWindowsProcessStartMarkers(): ReadonlyMap<number, string | null> | null {
  if (!isWindows()) return null;
  const processes = listWindowsProcesses();
  return processes && new Map(processes.map(({ pid, startMarker }) => [pid, startMarker]));
}

// ponytail: ps -p is cheap and avoids PID-reuse false positives after OS upgrades/reboots
function isRunnerCommand(commandLine: string): boolean {
  return /(?:^|\s)runner(?:\s|$)/.test(commandLine) && /(?:^|\s)start-sync(?:\s|$)/.test(commandLine);
}

function getWindowsProcessCommandLine(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;

  const powershell = spawn.sync(windowsSystemTool('powershell'), [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `(Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}").CommandLine`
  ], { stdio: 'pipe', windowsHide: true, timeout: SPAWN_SYNC_TIMEOUT_MS });
  if (!powershell.error && powershell.status === 0) {
    const commandLine = powershell.stdout?.toString() ?? '';
    if (commandLine.trim()) return commandLine;
  }

  const wmic = spawn.sync(windowsSystemTool('wmic'), [
    'process', 'where', `ProcessId=${pid}`, 'get', 'CommandLine'
  ], { stdio: 'pipe', windowsHide: true, timeout: SPAWN_SYNC_TIMEOUT_MS });
  if (!wmic.error && wmic.status === 0) {
    const commandLine = readWmicCommandLine(wmic.stdout?.toString() ?? '');
    if (commandLine) return commandLine;
  }

  return null;
}

/**
 * `wmic ... get CommandLine` prints the `CommandLine` column header even when
 * the property itself is empty or unreadable, so the raw stdout is never empty
 * on success. Drop the header before deciding whether a command line was read.
 */
function readWmicCommandLine(stdout: string): string | null {
  const lines = stdout.split(/\r?\n/);
  const headerIndex = lines.findIndex(line => line.trim() === 'CommandLine');
  const value = (headerIndex === -1 ? lines : lines.slice(headerIndex + 1)).join('\n');
  return value.trim() ? value : null;
}

/**
 * `unknown` means the process is alive but its command line could not be read.
 * Callers must not signal or clean up on that answer: the pid may belong to an
 * unrelated process that reused it, and it may equally be a healthy runner.
 */
export type RunnerProcessIdentity = 'runner' | 'foreign' | 'unknown' | 'dead';

export function getHapiRunnerProcessIdentity(pid: number): RunnerProcessIdentity {
  if (!isProcessAlive(pid)) {
    return 'dead';
  }
  const commandLine = isWindows()
    ? getWindowsProcessCommandLine(pid)
    : getPosixProcessCommandLine(pid);
  if (commandLine === null) {
    return isProcessAlive(pid) ? 'unknown' : 'dead';
  }
  return isRunnerCommand(commandLine) ? 'runner' : 'foreign';
}

function getPosixProcessCommandLine(pid: number): string | null {
  const result = spawn.sync('ps', ['-p', String(pid), '-o', 'command='], {
    stdio: 'pipe',
    timeout: SPAWN_SYNC_TIMEOUT_MS,
  });
  if (result.error || result.status !== 0) return null;
  const commandLine = result.stdout?.toString() ?? '';
  return commandLine.trim() ? commandLine : null;
}

function killProcessWindows(pid: number, force: boolean, deadlineMs?: number): boolean {
  if (!isProcessAlive(pid)) {
    return true;
  }
  if (!signalAllowed(deadlineMs)) return false;

  const args = ['/T', '/PID', pid.toString()];
  if (force) {
    args.unshift('/F');
  }
  try {
    const result = spawn.sync(windowsSystemTool('taskkill'), args, {
      stdio: 'pipe',
      windowsHide: true,
      timeout: SPAWN_SYNC_TIMEOUT_MS,
    });
    if (result.error) {
      return false;
    }

    if (result.status === 0) {
      return true;
    }

    // Process teardown on Windows is racy: by the time taskkill runs, the target
    // may already be gone, which commonly surfaces as non-zero exit codes
    // (including 128 in some shells). Treat this as success if PID is no longer alive.
    return !isProcessAlive(pid);
  } catch {
    return false;
  }
}

/**
 * Collect a win32 process tree (children first, root last) via CIM ParentProcessId.
 * Used to verify taskkill /T actually cleared descendants — exit 0 is "signalled",
 * not "gone" (#1911 B2).
 *
 * Returns `'scan_failed'` when PowerShell errors or returns nothing usable —
 * callers must fail closed (never fall back to root-only verify).
 *
 * Success is a positive sentinel (`OK:<pids>`), not "exit 0 + somehow looks like
 * PIDs". With `-ErrorAction SilentlyContinue`, a CIM failure exited 0 printing
 * only the root — byte-identical to a healthy childless tree (#1911 B1).
 */
export function windowsProcessTreeCimCommand(pid: number): string {
  // Newlines between statements — `.join(' ')` is a parse error on WinPS
  // (`$seen=@{} $bfs=@()`). Do not join with `;` either: `while(...){;` is invalid.
  return [
    "$ErrorActionPreference='Stop'",
    'trap { exit 1 }',
    `$root=[long]${pid}`,
    // One complete enumeration keeps cost independent of tree depth. Build
    // parent links from the same observation, rather than querying each parent.
    '$processes=@(Get-CimInstance Win32_Process)',
    'if($processes.Count -eq 0 -or -not ($processes | Where-Object ProcessId -eq $PID)){ throw "Incomplete process snapshot" }',
    '$created=@{}',
    'foreach($process in $processes){ if($null -ne $process.CreationDate){ $created[[long]$process.ProcessId]=$process.CreationDate } }',
    '$children=@{}',
    'foreach($process in $processes){',
    '  $parent=[long]$process.ParentProcessId',
    '  if($null -ne $created[$parent] -and $null -ne $process.CreationDate -and $created[$parent] -gt $process.CreationDate){ continue }',
    '  if(-not $children.ContainsKey($parent)){ $children[$parent]=[System.Collections.Generic.List[long]]::new() }',
    '  $children[$parent].Add([long]$process.ProcessId)',
    '}',
    '$seen=@{}',
    '$bfs=@()',
    '$queue=@($root)',
    'while($queue.Count -gt 0){',
    '  $p=$queue[0]; if($queue.Count -eq 1){$queue=@()}else{$queue=$queue[1..($queue.Count-1)]}',
    '  if($seen.ContainsKey($p)){continue}',
    '  $seen[$p]=$true',
    '  $bfs+=$p',
    '  if($children.ContainsKey($p)){ foreach($child in $children[$p]){ $queue+=,$child } }',
    '}',
    // children-first: reverse BFS so root is last; OK: marks clean completion
    'if($bfs.Count -gt 0){ [array]::Reverse($bfs); Write-Output ("OK:" + ($bfs -join ",")) }',
  ].join('\n')
}

/** Parse tree-scan stdout. Requires the `OK:` success sentinel (#1911 B1). */
export function parseWindowsProcessTreeStdout(
  raw: string,
  rootPid: number
): number[] | 'scan_failed' {
  const text = raw.trim()
  if (!text.startsWith('OK:')) return 'scan_failed'
  const body = text.slice('OK:'.length).trim()
  if (!body) return 'scan_failed'
  const pids = body.split(',').map((s) => Number(s.trim())).filter((p) => Number.isFinite(p) && p > 0)
  if (pids.length === 0 || !pids.includes(rootPid)) return 'scan_failed'
  return pids
}

export function collectWindowsProcessTree(pid: number): number[] | 'scan_failed' {
  const n = typeof pid === 'number' ? pid : Number(pid)
  if (!Number.isFinite(n) || n <= 0) return 'scan_failed'

  const result = spawn.sync(
    windowsSystemTool('powershell'),
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      windowsProcessTreeCimCommand(n),
    ],
    { encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024, timeout: SPAWN_SYNC_TIMEOUT_MS }
  )
  if (result.error || result.status !== 0) {
    return 'scan_failed'
  }
  return parseWindowsProcessTreeStdout((result.stdout ?? '').toString(), n)
}

function signalAllowed(deadlineMs?: number): boolean {
  return deadlineMs === undefined || monotonicTimeMs() < deadlineMs;
}

async function signalAndWaitWindowsRoot(pid: number, force: boolean, deadlineMs?: number): Promise<void> {
  if (!signalAllowed(deadlineMs)) return;
  if (force) {
    killProcessWindows(pid, true, deadlineMs);
    await waitForProcessToDie(pid, true, deadlineMs);
    return;
  }
  const softOk = killProcessWindows(pid, false, deadlineMs);
  if (!softOk && isProcessAlive(pid) && signalAllowed(deadlineMs)) {
    killProcessWindows(pid, true, deadlineMs);
    await waitForProcessToDie(pid, true, deadlineMs);
    return;
  }
  await waitForProcessToDie(pid, false, deadlineMs);
}

export async function killProcess(pid: number, force: boolean = false, deadlineMs?: number): Promise<boolean> {
  const n = typeof pid === 'number' ? pid : Number(pid)
  if (!Number.isFinite(n) || n <= 0) {
    return false;
  }

  if (isWindows()) {
    // Soft taskkill (/T without /F) is routinely refused on win32 console trees
    // ("can only be terminated forcefully"). Mirror POSIX SIGTERM→SIGKILL:
    // escalate immediately only when soft kill is *refused*; when soft succeeds
    // but the PID is still draining, honor the grace wait before /F so archive
    // flush can finish.
    // Root-only verify — callers that need full-tree proof use killProcessTreeByPid.
    await signalAndWaitWindowsRoot(n, force, deadlineMs);
    return !isProcessAlive(n);
  }

  try {
    if (!signalAllowed(deadlineMs)) return !isProcessAlive(n);
    process.kill(n, force ? 'SIGKILL' : 'SIGTERM');
    await waitForProcessToDie(n, force, deadlineMs);
    return deadlineMs === undefined || !isProcessAlive(n);
  } catch {
    return false;
  }
}

/**
 * Recursively collects all descendant PIDs of a process (depth-first).
 * Returns PIDs in child-first order (leaves first, root last), or
 * `'scan_failed'` when pgrep could not be run (so callers fail closed
 * instead of verifying root-only — #1911 Opus / Overseer).
 */
function collectProcessTree(pid: number): number[] | 'scan_failed' {
  const pids: number[] = [];

  const result = spawn.sync('pgrep', ['-P', pid.toString()], {
    encoding: 'utf8',
    timeout: SPAWN_SYNC_TIMEOUT_MS,
  });
  // spawn.sync returns {error} rather than throwing when the binary is missing.
  if (result.error) {
    return 'scan_failed';
  }
  // pgrep: 0 = matches, 1 = no children. null = signalled / aborted → partial
  // stdout is not a trustworthy tree (#1911 Overseer POSIX B1 twin).
  if (result.status !== 0 && result.status !== 1) {
    return 'scan_failed';
  }
  if (result.stdout) {
    const childPids = result.stdout.trim().split('\n').filter(Boolean).map(Number);
    for (const childPid of childPids) {
      if (!Number.isFinite(childPid) || childPid <= 0) continue;
      const nested = collectProcessTree(childPid);
      if (nested === 'scan_failed') return 'scan_failed';
      pids.push(...nested);
    }
  }

  pids.push(pid);
  return pids;
}

export function collectProcessTreePids(pid: number): number[] | 'scan_failed' {
  const n = typeof pid === 'number' ? pid : Number(pid);
  if (!Number.isFinite(n) || n <= 0) return 'scan_failed';
  return isWindows() ? collectWindowsProcessTree(n) : collectProcessTree(n);
}

/** Whether a detached child that has exited left processes running, such as its agent. */
export function probeLeftoverProcesses(pid: number, runnerPid = process.pid): 'none' | 'left' | 'unknown' {
  if (!Number.isInteger(pid) || pid <= 1) return 'none';
  if (isWindows()) {
    const processes = listWindowsProcesses();
    if (!processes) return 'unknown';
    // Windows reuses a PID even if children of its last owner are still running.
    const ownerSince = processes.find((running) => running.pid === pid)?.startMarker;
    return processes.some((running) => running.parentPid === pid
      // The first session after an upgrade starts the new runner.
      && running.pid !== runnerPid
      && !(ownerSince && running.startMarker && running.startMarker >= ownerSince)) ? 'left' : 'none';
  }
  // A detached child leads its own process group.
  return exists(-pid) ? 'left' : 'none';
}

/** For a process or, if negative, a process group. Also true if it is another user's. */
function exists(target: number): boolean {
  try {
    process.kill(target, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Kills a process and all its descendants.
 * Signals are sent synchronously (children first) to work in exit handlers,
 * then waits asynchronously for processes to die.
 */
async function killProcessTree(pid: number, force: boolean, deadlineMs?: number,
  signal: NodeJS.Signals = 'SIGTERM'): Promise<boolean> {
  // Collect all PIDs first (sync) - returns in child-first order
  const pids = collectProcessTree(pid);
  if (pids === 'scan_failed') {
    // Signal the known root anyway (partial kill > zero kill), but never claim
    // stopped without a full-tree verify (#1911 Opus Major / debian-slim no pgrep).
    const killSignal = force ? 'SIGKILL' : signal;
    try {
      if (!signalAllowed(deadlineMs)) return false;
      process.kill(pid, killSignal);
    } catch {
      // already gone
    }
    await waitForProcessToDie(pid, force, deadlineMs);
    return false;
  }

  // Signal all processes synchronously (children first, then root).
  // Preserve the caller's signal when soft-killing so Ctrl-C stays SIGINT
  // (exit 130) instead of always remapping to SIGTERM (exit 143).
  const killSignal = force ? 'SIGKILL' : signal;
  for (const p of pids) {
    try {
      if (!signalAllowed(deadlineMs)) return false;
      process.kill(p, killSignal);
    } catch {
      // Process may have already exited
    }
  }

  // Wait for processes to die (async) - wait for root last
  for (const p of pids) {
    await waitForProcessToDie(p, force, deadlineMs);
  }

  return pids.every((candidate) => !isProcessAlive(candidate));
}

/** Unlike the time, nobody can set the uptime. It is in seconds, sometimes rounded up to whole ones. */
export type Moment = { time: number; uptime: number };

export const currentMoment = (): Moment => ({ time: Date.now(), uptime: os.uptime() });

type RunningProcess = {
  pid: number;
  parentPid: number;
  groupId: number;
  isZombie: boolean;
  /** In seconds: on Linux since the boot, elsewhere since 1970. */
  startedAt: number;
};

/** On Linux, the start times that `ps` shows change whenever the clock is set. */
function readLinuxProcess(pid: number): RunningProcess | undefined {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch {
    // It has ended or is hidden.
    return undefined;
  }
  // The name of the command, in parentheses, can contain anything.
  const [state, parentPid, groupId, ...fields] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return {
    pid,
    parentPid: Number(parentPid),
    groupId: Number(groupId),
    isZombie: state === 'Z',
    startedAt: Number(fields[16]) / 100,
  };
}

function readProcessesWithPs(selection: string[]): RunningProcess[] {
  const result = spawn.sync('ps', [...selection, 'pid=,ppid=,pgid=,stat=,lstart='], {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    maxBuffer: 64 * 1024 * 1024,
    timeout: SPAWN_SYNC_TIMEOUT_MS,
  });
  if (result.error || result.status !== 0) return [];
  return result.stdout.split('\n').filter(Boolean).map((line) => {
    const [pid, parentPid, groupId, state, ...startedAt] = line.trim().split(/\s+/);
    return {
      pid: Number(pid),
      parentPid: Number(parentPid),
      groupId: Number(groupId),
      isZombie: state.startsWith('Z'),
      startedAt: Date.parse(`${startedAt.join(' ')} UTC`) / 1000,
    };
  });
}

/** Null if they cannot be listed. */
function listProcesses(): RunningProcess[] | null {
  const processes = process.platform === 'linux'
    ? readdirSync('/proc').flatMap((name) => /^\d+$/.test(name) ? readLinuxProcess(Number(name)) ?? [] : [])
    : readProcessesWithPs(['axo']);
  // Without this process, the listing is not complete.
  return processes.some(({ pid }) => pid === process.pid) ? processes : null;
}

/** Whether its PID still belongs to it and not to a later process. */
function isStillThere({ pid, startedAt }: RunningProcess): boolean {
  const current = process.platform === 'linux'
    ? readLinuxProcess(pid)
    : readProcessesWithPs(['-p', String(pid), '-o']).find((running) => running.pid === pid);
  return current?.startedAt === startedAt;
}

/** Whether a process has ended, but its parent has not collected it. In a Linux container, that may never happen. */
export function isZombie(pid: number): boolean {
  return readLinuxProcess(pid)?.isZombie === true;
}

/** Whether a process is certainly gone. If not, a later one may also have its PID. */
export function isGone(pid: number): boolean {
  return isWindows() ? probeProcessLiveness(pid) === 'exited' : !exists(pid) || isZombie(pid);
}

/** Whether /proc leaves out processes of other users. */
function hidesProcesses(): boolean {
  if (process.platform !== 'linux') return false;
  try {
    return /^\S+ \/proc proc \S*\bhidepid=/m.test(readFileSync('/proc/self/mounts', 'utf8'));
  } catch {
    return true;
  }
}

/** Whether a group without a running process in the listing may have one that is hidden. */
function mayHaveHiddenMembers(groupId: number, listed: RunningProcess[]): boolean {
  const leader = listed.find(({ pid }) => pid === groupId);
  // Nobody gets this PID while the group has members.
  if (leader ? !leader.isZombie : exists(groupId)) return false;
  // Zombies are members, too.
  const hasOnlyZombies = listed.some((member) => member.groupId === groupId) && !hidesProcesses();
  return !hasOnlyZombies && exists(-groupId);
}

/** Whether it is certain, although start times are cut off: on Linux to hundredths of a second, by `ps` to seconds. */
function startedBefore({ startedAt }: RunningProcess, moment: Moment): boolean {
  if (process.platform === 'linux') return startedAt < moment.uptime - 1;
  const secondsSince = os.uptime() + 1 - moment.uptime;
  // By today's clock, too: if it was set back since, later processes have earlier start times.
  return startedAt + 1 <= Math.min(moment.time, Date.now() - secondsSince * 1000) / 1000;
}

function canSignal(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The HAPI session that a process was started in. Only Linux tells. */
function readSessionId(pid: number): string | undefined {
  const name = `${HAPI_SESSION_ID_ENV}=`;
  try {
    return readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').find((entry) => entry.startsWith(name))?.slice(name.length);
  } catch {
    return undefined;
  }
}

export type LeftoverProcess = [pid: number, startedAt: number];

/**
 * Stops what a detached child left running when it was killed. Resolves to
 * false if something of it is, or may be, still running.
 *
 * A PID is not reused while its process group has members. So the group is the
 * child's if one of them started before the child was last seen alive, or in its
 * session, or is its server, and it has ended if there is a new leader. Any other
 * group is left alone, and so is everything on Windows.
 *
 * Commands run in groups of their own. Once their parent is gone, only the
 * `leftovers` that an earlier attempt noted down lead to them.
 *
 * An agent can have started the runner, and that has started all the other
 * sessions. So it is left alone, but not everything below it: in a container
 * where it is the first process, what a killed child left moves there.
 */
export async function stopLeftoverProcesses(
  pid: number,
  child: { lastSeen?: Moment; sessionIds: string[]; serverPid?: number; runnerPid?: number },
  leftovers: { read: () => LeftoverProcess[]; write: (found: LeftoverProcess[]) => void }
): Promise<boolean> {
  if (probeLeftoverProcesses(pid, child.runnerPid) === 'none' && leftovers.read().length === 0) return true;
  if (isWindows()) return false;

  const isRunner = (running: RunningProcess) => running.pid === process.pid || running.pid === child.runnerPid;
  let known = new Map<number, number>();
  const isKnown = (running: RunningProcess) => known.get(running.pid) === running.startedAt;
  const isOurs = (running: RunningProcess) => isKnown(running)
    || running.pid === child.serverPid
    || (child.lastSeen !== undefined && startedBefore(running, child.lastSeen))
    || child.sessionIds.includes(readSessionId(running.pid) ?? '');

  for (const signal of ['SIGTERM', 'SIGKILL', 'SIGKILL', null] as const) {
    // Listed anew before every signal: by now, a PID may be somebody else's.
    const listed = listProcesses();
    if (!listed) return false;
    const processes = listed.filter(({ isZombie }) => !isZombie);
    // Only read now: whoever else stops them notes them down before it signals.
    known = new Map([...known, ...leftovers.read()]);
    const group = processes.filter(({ groupId }) => groupId === pid);
    const hasNewLeader = group.some((running) => running.pid === pid);
    const isGroupOurs = !hasNewLeader && group.some(isOurs);
    if (group.length > 0 && !hasNewLeader && !isGroupOurs) return false;

    const left = new Set(processes.filter((running) => !isRunner(running)
      && (isKnown(running) || (isGroupOurs && running.groupId === pid))));
    for (const { pid: parent } of left) {
      for (const running of processes) {
        if (running.parentPid === parent && !isRunner(running)) left.add(running);
      }
    }
    for (const running of left) {
      // With sudo, a command runs as another user and can't be stopped from
      // here. In the child's own group, such a process may be the agent.
      if (running.groupId !== pid && !canSignal(running.pid)) left.delete(running);
    }
    known = new Map([...left].map((running) => [running.pid, running.startedAt]));
    leftovers.write([...known]);
    if (left.size === 0) return !mayHaveHiddenMembers(pid, listed);
    if (!signal) break;
    for (const running of left) {
      if (!isStillThere(running)) continue;
      try {
        process.kill(running.pid, signal);
      } catch {
        // Gone, or another user's.
      }
    }
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && [...left].some((running) => isProcessAlive(running.pid))) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  return false;
}

/** Kill a PID and all descendants, verifying the complete tree is gone. */
export async function killProcessTreeByPid(
  pid: number,
  force: boolean = false,
  // 3rd arg: soft POSIX signal (#1424 job Ctrl-C → exit 130) OR Windows stop report (#1911).
  signalOrReport: NodeJS.Signals | ((report: WindowsStopReport) => void) = 'SIGTERM',
  // 4th arg: stop deadline (signal-lease budget) when numeric, else the Windows
  // report fallback used when the 3rd arg is a signal (#1911).
  deadlineOrFallbackReport?: number | ((report: WindowsStopReport) => void),
  fallbackReport?: (report: WindowsStopReport) => void
): Promise<boolean> {
  const deadlineMs = typeof deadlineOrFallbackReport === 'number' ? deadlineOrFallbackReport : undefined;
  const onReport = typeof signalOrReport === 'function' ? signalOrReport
    : typeof deadlineOrFallbackReport === 'function' ? deadlineOrFallbackReport
    : fallbackReport;
  const signal: NodeJS.Signals = typeof signalOrReport === 'function' ? 'SIGTERM' : signalOrReport;
  const n = typeof pid === 'number' ? pid : Number(pid)
  if (!Number.isFinite(n) || n <= 0) return false;
  if (isWindows()) {
    return stopWindowsProcessTree(n, force, onReport, deadlineMs);
  }
  return killProcessTree(n, force, deadlineMs, signal);
}

/**
 * Waits for a process to die, escalating if the graceful signal didn't work.
 * POSIX: SIGTERM → SIGKILL. Windows: taskkill /T → taskkill /F /T.
 */
async function waitForProcessToDie(pid: number, force: boolean, deadlineMs?: number): Promise<void> {
  const maxWait = 2000;
  // Windows isProcessAlive shells out to tasklist; keep the poll coarse so a
  // stop cannot burn the runner event loop for seconds (#1911 Overseer).
  const pollInterval = isWindows() ? 100 : 20;
  let deadline = Date.now() + maxWait;

  // OS probes are synchronous on Windows. Count their time against the
  // grace period too, otherwise twenty slow tasklist calls can turn two
  // seconds of graceful shutdown into a much longer archive request.
  while (Date.now() < deadline && isProcessAlive(pid)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise(r => setTimeout(r, Math.min(pollInterval, remaining)));
  }

  // Graceful kill didn't finish — escalate (same structure on both platforms).
  if (!force && isProcessAlive(pid) && signalAllowed(deadlineMs)) {
    try {
      if (isWindows()) {
        killProcessWindows(pid, true, deadlineMs);
      } else {
        process.kill(pid, 'SIGKILL');
      }
    } catch {
      return;
    }
    deadline = Date.now() + 1000;
    while (Date.now() < deadline && isProcessAlive(pid)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await new Promise(r => setTimeout(r, Math.min(pollInterval, remaining)));
    }
  }
}

export async function killProcessByChildProcess(
  child: ChildProcess,
  force: boolean = false,
  signalOrReport: NodeJS.Signals | ((report: WindowsStopReport) => void) = 'SIGTERM',
  deadlineOrFallbackReport?: number | ((report: WindowsStopReport) => void),
  fallbackReport?: (report: WindowsStopReport) => void
): Promise<boolean> {
  const pid = child.pid;
  if (!pid) {
    return false;
  }

  // Both platforms: tree-kill + full-tree verify (win32 must not trust
  // root-only). The soft signal rides along on POSIX so job Ctrl-C stays
  // exit 130 (#1424).
  return killProcessTreeByPid(pid, force, signalOrReport, deadlineOrFallbackReport, fallbackReport);
}
