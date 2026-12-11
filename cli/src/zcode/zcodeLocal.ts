import { logger } from '@/ui/logger';
import { spawnWithTerminalGuard } from '@/utils/spawnWithTerminalGuard';
import { assertSafeWindowsShellArg } from '@/grok/utils/windowsShellArgs';
import { resolveZcodeLaunch } from './utils/config';
import type { PermissionMode } from './types';

/**
 * Maps a hapi ZCode permission mode to the ZCode TUI's native `--mode` flag.
 * Mirrors MODE_MAP in `utils/zcodeBackend.ts` (the remote `session/setMode`
 * path) so local handoff and remote control agree on the same mode names.
 */
const ZCODE_MODE_MAP: Record<PermissionMode, string> = {
    default: 'build',
    acceptEdits: 'edit',
    plan: 'plan',
    yolo: 'yolo',
    autoReview: 'guarded',
};

export type ZcodeLocalOptions = {
    path: string;
    /** Persisted ZCode session id (`sess_...`), or null when none is known yet. */
    sessionId: string | null;
    abort: AbortSignal;
    /** True when a persisted session exists and should be resumed by id. */
    resume: boolean;
    permissionMode?: PermissionMode;
};

/**
 * Build the `zcode tui` argv for a local handoff launch.
 *
 * ZCode's TUI resumes a specific persisted session with `--resume <id>`; when
 * no session id is known yet (e.g. a terminal-launched session that has never
 * run remotely) it falls back to `--continue`, which resumes the latest session
 * for the cwd. The permission mode is forwarded as `--mode` unless it is the
 * default, matching the remote launcher's setMode mapping.
 *
 * Note: `zcode tui` has no `--model` flag — a resumed session carries its own
 * model, so model is intentionally not forwarded here.
 */
export function buildZcodeLocalArgs(opts: ZcodeLocalOptions): string[] {
    if (opts.resume && opts.sessionId) {
        assertSafeWindowsShellArg(opts.sessionId, 'sessionId');
    }

    const args: string[] = ['tui'];
    if (opts.resume && opts.sessionId) {
        args.push('--resume', opts.sessionId);
    } else {
        args.push('--continue');
    }

    if (opts.permissionMode && opts.permissionMode !== 'default') {
        args.push('--mode', ZCODE_MODE_MAP[opts.permissionMode] ?? opts.permissionMode);
    }
    return args;
}

/**
 * Spawn the ZCode TUI in the current terminal for a local handoff.
 *
 * Resolution goes through `resolveZcodeLaunch()` (HAPI_ZCODE_PATH → `zcode` on
 * PATH → the Electron-bundled `zcode.cjs` run via node), so the TUI argv is the
 * launch prefix followed by the `tui` args. The child takes the terminal over
 * via stdio inherit; `spawnWithTerminalGuard` releases stdin first and restores
 * terminal escape state when the TUI exits.
 */
export async function zcodeLocal(opts: ZcodeLocalOptions): Promise<void> {
    const launch = resolveZcodeLaunch();
    const args = [...launch.args, ...buildZcodeLocalArgs(opts)];

    logger.debug(`[ZcodeLocal] Spawning zcode with args: ${JSON.stringify(args)}`);

    await spawnWithTerminalGuard({
        command: launch.command,
        args,
        cwd: opts.path,
        env: process.env,
        signal: opts.abort,
        shell: process.platform === 'win32',
        logLabel: 'ZcodeLocal',
        spawnName: 'zcode',
        installHint: 'ZCode CLI (set HAPI_ZCODE_PATH, put `zcode` on PATH, or install the bundled zcode.cjs)',
        includeCause: true,
        logExit: true,
    });
}