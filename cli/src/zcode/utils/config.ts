import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { resolveExecutable } from '@/agent/agentLaunchCommand'

export interface ZCodeLaunch {
    /** Executable to spawn: node/bun (for a .cjs entry) or a `zcode` wrapper. */
    command: string
    /** Argument prefix inserted before `app-server` (e.g. the zcode.cjs path). */
    args: string[]
}

/**
 * ZCode ships as an Electron app; its CLI is a bundled `zcode.cjs` run through
 * node, not a standalone binary on PATH. Probe the common install locations.
 */
function findBundledZcodeCjs(): string | null {
    const home = homedir()
    const candidates = [
        join(home, '.local/opt/zcode-extract/opt/ZCode/resources/glm/zcode.cjs'),
        join(home, '.local/opt/ZCode/resources/glm/zcode.cjs'),
        join(home, '.zcode/cli/zcode.cjs'),
        '/opt/ZCode/resources/glm/zcode.cjs',
        '/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs',
    ]
    return candidates.find((candidate) => existsSync(candidate)) ?? null
}

function resolveNodeCommand(): string {
    return resolveExecutable('node') ?? resolveExecutable('bun') ?? process.execPath
}

/**
 * Resolves how to spawn `zcode app-server`.
 *
 * Priority:
 *  1. `HAPI_ZCODE_PATH` — a path to zcode.cjs (run via node) or a wrapper exe
 *  2. `zcode` on PATH
 *  3. the Electron-bundled zcode.cjs (run via node)
 */
export function resolveZcodeLaunch(): ZCodeLaunch {
    const envPath = process.env.HAPI_ZCODE_PATH?.trim()
    if (envPath) {
        if (/\.(cjs|js|mjs)$/.test(envPath)) {
            return { command: resolveNodeCommand(), args: [envPath] }
        }
        return { command: envPath, args: [] }
    }

    if (resolveExecutable('zcode')) {
        return { command: 'zcode', args: [] }
    }

    const bundled = findBundledZcodeCjs()
    if (bundled) {
        return { command: resolveNodeCommand(), args: [bundled] }
    }

    throw new Error(
        'ZCode CLI not found. Install ZCode, put `zcode` on PATH, '
        + 'or set HAPI_ZCODE_PATH to the zcode.cjs entry point.'
    )
}