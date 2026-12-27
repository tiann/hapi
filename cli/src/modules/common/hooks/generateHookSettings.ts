import { basename, dirname, join } from 'node:path';
import { writeFileSync, mkdirSync, unlinkSync, existsSync, realpathSync } from 'node:fs';
import { configuration } from '@/configuration';
import { logger } from '@/ui/logger';
import { getHappyCliCommand } from '@/utils/spawnHappyCLI';
import { shellJoin } from '@/modules/common/shellQuote';
import { LOCAL_PERMISSION_TIMEOUT_SECONDS } from '@/claude/utils/localPermissionProtocol';

type HookCommandConfig = {
    matcher?: string;
    hooks: Array<{
        type: 'command';
        command: string;
        /** Per-command timeout in SECONDS (claude's hook schema). */
        timeout?: number;
    }>;
};

type HookSettings = {
    hooksConfig?: {
        enabled?: boolean;
    };
    permissions?: {
        allow: string[];
    };
    hooks: {
        SessionStart: HookCommandConfig[];
        PreCompact: HookCommandConfig[];
        UserPromptSubmit?: HookCommandConfig[];
        PreToolUse?: HookCommandConfig[];
        PermissionRequest?: HookCommandConfig[];
        PostModelSwitch?: HookCommandConfig[];
        PostToolUse?: HookCommandConfig[];
        PostToolUseFailure?: HookCommandConfig[];
        Stop?: HookCommandConfig[];
        StopFailure?: HookCommandConfig[];
        SessionEnd?: HookCommandConfig[];
    };
};

export type HookSettingsOptions = {
    filenamePrefix: string;
    logLabel: string;
    hooksEnabled?: boolean;
    /**
     * Also forward UserPromptSubmit and PreToolUse hooks. Unlike SessionStart,
     * their payloads carry `permission_mode`, letting HAPI track the mode the
     * user picks inside the interactive TUI (shift+tab). PostModelSwitch
     * tracks /model switches for the local context window. Keep this off for
     * the remote SDK process: these hooks block Claude while the forwarder runs,
     * and remote permission state is owned by the hub/RPC path anyway.
     */
    trackPermissionMode?: boolean;
    /** Mirror main-session permissions without suppressing the native dialog. Local only. */
    includeLocalPermissions?: boolean;
    /** Absolute directories Claude may read without asking. */
    readableDirectories?: string[];
};

/**
 * Claude's rule syntax anchors absolute paths with `//` and matches Windows
 * paths in POSIX form (`C:\Users` is `//c/Users`).
 */
export function buildReadRule(directory: string): string {
    const posixPath = directory
        .replace(/^([A-Za-z]):[\\/]/, (_, drive: string) => `/${drive.toLowerCase()}/`)
        .replace(/\\/g, '/')
        .replace(/\/+$/, '');
    return `Read(/${posixPath}/**)`;
}

/**
 * An allow rule must match both the requested path and the file it resolves to,
 * so a directory under a symlinked parent (a relocated tmpdir) needs its real
 * location too. Only the parent is resolved: the directory may not exist yet,
 * and following a link planted in its place would grant access to the target.
 */
export function buildReadRules(directory: string): string[] {
    const directories = new Set([directory]);
    try {
        directories.add(join(realpathSync(dirname(directory)), basename(directory)));
    } catch (error) {
        logger.debug(`[generateHookSettings] Could not resolve parent of ${directory}: ${error}`);
    }
    return [...new Set([...directories].map(buildReadRule))];
}

export function buildHookSettings(
    command: string,
    hooksEnabled?: boolean,
    trackPermissionMode?: boolean,
    includeLocalPermissions?: boolean,
    readableDirectories?: string[]
): HookSettings {
    const commandHook = {
        hooks: [
            {
                type: 'command' as const,
                command
            }
        ]
    };
    const hooks: HookSettings['hooks'] = {
        SessionStart: [{ matcher: '*', ...commandHook }],
        // One source for automatic starts in both SDK and interactive modes.
        // Manual /compact already announces its start in claudeRemote.
        PreCompact: [{ matcher: 'auto', ...commandHook }]
    };
    if (trackPermissionMode || includeLocalPermissions) {
        hooks.UserPromptSubmit = [commandHook];
        hooks.PreToolUse = [{ matcher: '*', ...commandHook }];
        hooks.PostModelSwitch = [commandHook];
    }

    if (includeLocalPermissions) {
        hooks.PermissionRequest = [{
            matcher: '*',
            hooks: [{ type: 'command', command, timeout: LOCAL_PERMISSION_TIMEOUT_SECONDS }]
        }];
        hooks.PostToolUse = [{ matcher: '*', ...commandHook }];
        hooks.PostToolUseFailure = [{ matcher: '*', ...commandHook }];
        hooks.Stop = [commandHook];
        hooks.StopFailure = [commandHook];
        hooks.SessionEnd = [{ matcher: '*', ...commandHook }];
    }

    const settings: HookSettings = { hooks };
    if (hooksEnabled !== undefined) {
        settings.hooksConfig = {
            enabled: hooksEnabled
        };
    }
    if (readableDirectories?.length) {
        settings.permissions = { allow: readableDirectories.flatMap(buildReadRules) };
    }

    return settings;
}

export function generateHookSettingsFile(
    port: number,
    token: string,
    options: HookSettingsOptions
): string {
    const hooksDir = join(configuration.happyHomeDir, 'tmp', 'hooks');
    mkdirSync(hooksDir, { recursive: true });

    const filename = `${options.filenamePrefix}-${process.pid}.json`;
    const filepath = join(hooksDir, filename);

    const { command, args } = getHappyCliCommand([
        'hook-forwarder',
        '--flavor', 'claude',
        '--port',
        String(port),
        '--token',
        token
    ]);
    const hookCommand = shellJoin([command, ...args]);

    const settings = buildHookSettings(
        hookCommand,
        options.hooksEnabled,
        options.trackPermissionMode,
        options.includeLocalPermissions,
        options.readableDirectories
    );

    writeFileSync(filepath, JSON.stringify(settings, null, 4));
    logger.debug(`[${options.logLabel}] Created hook settings file: ${filepath}`);

    return filepath;
}

export function cleanupHookSettingsFile(filepath: string, logLabel: string): void {
    try {
        if (existsSync(filepath)) {
            unlinkSync(filepath);
            logger.debug(`[${logLabel}] Cleaned up hook settings file: ${filepath}`);
        }
    } catch (error) {
        logger.debug(`[${logLabel}] Failed to cleanup hook settings file: ${error}`);
    }
}
