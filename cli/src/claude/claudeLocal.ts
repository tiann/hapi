import { mkdirSync } from "node:fs";
import { logger } from "@/ui/logger";
import { claudeCheckSession } from "./utils/claudeCheckSession";
import { getProjectPath } from "./utils/path";
import { appendMcpConfigArg } from "./utils/mcpConfig";
import { getSystemPrompt } from "./utils/systemPrompt";
import { withBunRuntimeEnv } from "@/utils/bunRuntime";
import { spawnWithTerminalGuard } from "@/utils/spawnWithTerminalGuard";
import { getHapiBlobsDir } from "@/constants/uploadPaths";
import { stripNewlinesForWindowsShellArg } from "@/utils/shellEscape";
import { getDefaultClaudeCodePath } from "./sdk/utils";
import type { SessionModel } from "@/api/types";
import { ClaudeResumeUnavailableError } from "./utils/claudeResumeUnavailableError";
import { claudeArgsHaveResumeFlag, extractResumeIdFromClaudeArgs } from "./utils/claudeResumeGuard";
import type { PermissionMode } from "./loop";

function withoutTrackedModelArgs(args: string[]): string[] {
    const filtered: string[] = [];

    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === '--model') {
            if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
                i++;
            }
            continue;
        }
        if (arg.startsWith('--model=')) {
            continue;
        }
        filtered.push(arg);
    }

    return filtered;
}

export async function claudeLocal(opts: {
    abort: AbortSignal,
    sessionId: string | null,
    allowUnmaterializedFresh?: boolean,
    /** Receives the verified id (source or child) so the caller can tell which one. */
    onResumeTranscriptFound?: (verifiedId: string) => void,
    onUnmaterializedFreshStart?: () => void,
    mcpServers?: Record<string, any>,
    path: string,
    claudeEnvVars?: Record<string, string>,
    claudeArgs?: string[]
    model?: SessionModel
    permissionMode?: PermissionMode
    allowedTools?: string[]
    hookSettingsPath: string
}) {

    // Ensure project directory exists
    const projectDir = getProjectPath(opts.path);
    mkdirSync(projectDir, { recursive: true });

    // Check if user passed explicit session control flags.
    const hasContinueFlag = opts.claudeArgs?.includes('--continue');
    const hasResumeFlag = claudeArgsHaveResumeFlag(opts.claudeArgs);
    const hasUserSessionControl = Boolean(hasContinueFlag || hasResumeFlag);

    // Probe under the child's config root so a custom CLAUDE_CONFIG_DIR is not
    // reported missing against ~/.claude (same ordering as claudeRemote).
    if (opts.claudeEnvVars?.CLAUDE_CONFIG_DIR) {
        process.env.CLAUDE_CONFIG_DIR = opts.claudeEnvVars.CLAUDE_CONFIG_DIR;
    }

    // Determine session strategy:
    // - If resuming an existing session: use --resume (unless user already supplied session control)
    // - If starting fresh: let Claude create a new session ID (reported via SessionStart hook)
    // - If we would pass --resume A but the transcript is gone: fail closed (do not mint B).
    // - Explicit `claude --resume A` in claudeArgs still fails closed even when we
    //   skip injecting our stored id (hasUserSessionControl).
    let startFrom = opts.sessionId;
    const explicitResumeId = extractResumeIdFromClaudeArgs(opts.claudeArgs);
    if (startFrom && !hasUserSessionControl) {
        if (!claudeCheckSession(startFrom, opts.path)) {
            if (opts.allowUnmaterializedFresh) {
                opts.onUnmaterializedFreshStart?.();
                startFrom = null;
            } else {
                throw new ClaudeResumeUnavailableError(startFrom);
            }
        } else {
            opts.onResumeTranscriptFound?.(startFrom);
        }
    }
    if (
        explicitResumeId
        && hasResumeFlag
        && !hasContinueFlag
        && !claudeCheckSession(explicitResumeId, opts.path)
    ) {
        throw new ClaudeResumeUnavailableError(explicitResumeId);
    }
    if (startFrom && hasUserSessionControl) {
        // User supplied --continue/--resume; do not probe or inject our id.
        startFrom = null;
    }

    if (opts.abort.aborted) {
        logger.debug('[ClaudeLocal] Abort already signaled before spawn; skipping launch');
        return startFrom ?? null;
    }

    // Build args for Claude CLI
    const args: string[] = [];

    if (startFrom && !hasUserSessionControl) {
        // Resume existing session
        args.push('--resume', startFrom);
    }

    args.push('--append-system-prompt', stripNewlinesForWindowsShellArg(getSystemPrompt()));

    const cleanupMcpConfig = appendMcpConfigArg(args, opts.mcpServers, {
        baseDir: projectDir
    });

    if (opts.allowedTools && opts.allowedTools.length > 0) {
        args.push('--allowedTools', opts.allowedTools.join(','));
    }

    // Once model state is available, it is authoritative over startup args.
    const claudeArgs = opts.model === undefined || !opts.claudeArgs
        ? opts.claudeArgs
        : withoutTrackedModelArgs(opts.claudeArgs);
    if (claudeArgs) {
        args.push(...claudeArgs);
    }
    if (opts.model) {
        args.push('--model', opts.model);
    }
    // Omit default so Claude's own settings.json defaultMode still applies.
    if (opts.permissionMode && opts.permissionMode !== 'default') {
        args.push('--permission-mode', opts.permissionMode);
    }

    // Add hook settings for session tracking
    args.push('--settings', opts.hookSettingsPath);
    logger.debug(`[ClaudeLocal] Using hook settings: ${opts.hookSettingsPath}`);

    // Add blobs directory for file upload access
    args.push('--add-dir', getHapiBlobsDir());
    logger.debug(`[ClaudeLocal] Adding blobs directory: ${getHapiBlobsDir()}`);

    // Prepare environment variables
    // Note: Local mode uses global Claude installation
    //
    // SDK metadata extraction (extractSDKMetadata → query()) sets
    // CLAUDE_CODE_ENTRYPOINT='sdk-ts' on the current process. If leaked
    // into the local spawn, Claude Code thinks it was SDK-launched and
    // excludes the session from `claude --resume`. Destructure it out
    // so the child uses its own default entrypoint.
    const { CLAUDE_CODE_ENTRYPOINT: _, ...cleanEnv } = process.env
    const env = {
        ...cleanEnv,
        DISABLE_AUTOUPDATER: '1',
        ...opts.claudeEnvVars
    }

    logger.debug(`[ClaudeLocal] Spawning claude with args: ${JSON.stringify(args)}`);

    // Get Claude executable path (absolute path on Windows for shell: false)
    const claudeCommand = getDefaultClaudeCodePath();
    logger.debug(`[ClaudeLocal] Using claude executable: ${claudeCommand}`);

    // Spawn the process
    try {
        await spawnWithTerminalGuard({
            command: claudeCommand,
            args,
            cwd: opts.path,
            env: withBunRuntimeEnv(env, { allowBunBeBun: false }),
            signal: opts.abort,
            logLabel: 'ClaudeLocal',
            spawnName: 'claude',
            installHint: 'Claude CLI',
            includeCause: true,
            logExit: true,
            shell: false  // Use absolute path, no shell needed
        });
    } finally {
        cleanupMcpConfig?.();
    }

    return startFrom ?? null;
}
