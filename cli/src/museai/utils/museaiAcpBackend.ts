import { AcpSdkBackend } from '@/agent/backends/acp'
import { ACP_SESSION_UPDATE_TYPES } from '@/agent/backends/acp/constants'
import { getAgentLaunchCommand } from '@/agent/agentLaunchCommand'

type MuseaiAcpEnvironment = Record<string, string | undefined>

function filterEnv(env: NodeJS.ProcessEnv): Record<string, string> {
    return Object.fromEntries(
        Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)
    )
}

function parseArgsJson(raw: string): string[] {
    let value: unknown
    try {
        value = JSON.parse(raw)
    } catch {
        throw new Error('HAPI_MUSEAI_ACP_ARGS_JSON must be a JSON array of strings')
    }
    if (!Array.isArray(value) || value.some((arg) => typeof arg !== 'string')) {
        throw new Error('HAPI_MUSEAI_ACP_ARGS_JSON must be a JSON array of strings')
    }
    return value
}

/** Default ACP entrypoint: community `museai-acp` (pin a version when installing). */
export const MUSEAI_DEFAULT_ACP_COMMAND = 'museai-acp'
export const MUSEAI_DEFAULT_ACP_ARGS: string[] = []

export function resolveMuseaiAcpCommand(env: MuseaiAcpEnvironment = process.env): {
    command: string
    args: string[]
} {
    const command = getAgentLaunchCommand('museai', env)
    if (env.HAPI_MUSEAI_ACP_ARGS_JSON?.trim()) {
        return { command, args: parseArgsJson(env.HAPI_MUSEAI_ACP_ARGS_JSON.trim()) }
    }
    return { command, args: MUSEAI_DEFAULT_ACP_ARGS }
}

/**
 * Spawn-time museai-acp sandbox preset. Mid-session HAPI permission mode
 * switches remain HAPI-side auto-approval decisions over request_permission
 * and never reach this overlay — same model as dsh's DSH_PERMISSION_MODE.
 *
 * Always pin `ask` + path sandbox closed unless the operator already set the
 * vars in the environment (machine-level override stays authoritative).
 */
export function museaiApprovalModeEnvOverlay(
    _permissionMode: string | undefined,
    env: MuseaiAcpEnvironment = process.env
): Record<string, string> {
    const overlay: Record<string, string> = {}
    if (!env.MUSEAI_APPROVAL_MODE?.trim()) {
        overlay.MUSEAI_APPROVAL_MODE = 'ask'
    }
    if (env.MUSEAI_ALLOW_OUTSIDE_CWD === undefined || env.MUSEAI_ALLOW_OUTSIDE_CWD === '') {
        overlay.MUSEAI_ALLOW_OUTSIDE_CWD = 'false'
    }
    if (!env.MUSEAI_MODE?.trim()) {
        overlay.MUSEAI_MODE = 'cloud_muse'
    }
    if (!env.MUSEAI_WARM_POOL_SIZE?.trim()) {
        overlay.MUSEAI_WARM_POOL_SIZE = '0'
    }
    return overlay
}

export function createMuseaiBackend(
    env: NodeJS.ProcessEnv = process.env,
    opts: {
        permissionMode?: string
        operatingMode?: string
        /** museai-acp v0.2.1 pushes CurrentModeUpdate after a successful
         * in-conversation `/mode` command — the only signal the adapter's
         * actual mode changed outside an HAPI-initiated RPC. */
        onModeUpdate?: (sessionId: string, modeId: string) => void
    } = {}
): AcpSdkBackend {
    const { command, args } = resolveMuseaiAcpCommand(env)
    const launchEnv = { ...env }
    // An explicit operating-mode choice always wins. env.MUSEAI_MODE is a
    // default for when nothing else specifies a mode, not an override of the
    // session's actual current choice — a stale or operator-pinned ambient
    // value must not silently out-rank an explicit cloud_muse/local_coding
    // request (the gap that let an explicit cloud_muse launch run local_coding).
    const requestedMode = opts.operatingMode?.trim()
    if (requestedMode) {
        launchEnv.MUSEAI_MODE = requestedMode
    }
    return new AcpSdkBackend({
        command,
        args,
        env: filterEnv({ ...launchEnv, ...museaiApprovalModeEnvOverlay(opts.permissionMode, launchEnv) }),
        flavor: 'museai',
        onSessionUpdate: opts.onModeUpdate
            ? (sessionId, update) => {
                if (
                    typeof update !== 'object' || update === null
                    || (update as Record<string, unknown>).sessionUpdate !== ACP_SESSION_UPDATE_TYPES.currentModeUpdate
                ) return
                const modeId = (update as Record<string, unknown>).currentModeId
                if (typeof modeId === 'string') opts.onModeUpdate!(sessionId, modeId)
            }
            : undefined
    })
}
