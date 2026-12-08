/**
 * Kill switch for the peer-session MCP tools (`list_peers` / `inspect_peer` /
 * `ping_peer` / `spawn_peer`).
 *
 * Wrapped agents with these tools can browse the session list and message
 * other sessions, polluting peer contexts on busy runners. Set
 * `HAPI_DISABLE_PEER_TOOLS=1` in the runner environment to stop that:
 * the tools are not registered on the session MCP server, not advertised
 * via `--allowedTools` / `--tools`, and the peer steer block is dropped from
 * flavor system prompts. The core module refuses as defense in depth, so
 * `hapi ping-peer` / `inspect-peer` / `spawn-peer` from inside a wrapped agent shell fails
 * loudly instead of silently bypassing the switch. Operators who keep the
 * switch off in their interactive terminal keep full CLI access.
 *
 * Resolution order (mirrors sessionSummaryContract):
 * 1. Explicit HAPI_DISABLE_PEER_TOOLS env (0|false|off|no → off; anything else → on)
 * 2. Hub preference applied via `applyHubPeerToolsDisabled` (from session bootstrap)
 * 3. Default: off (tools available)
 */

export const PEER_TOOL_NAMES = ['list_peers', 'ping_peer', 'inspect_peer', 'spawn_peer'] as const;

let hubPreference: boolean | undefined

/** Apply the hub-resolved toggle from session create/get bootstrap. */
export function applyHubPeerToolsDisabled(disabled: boolean): void {
    hubPreference = disabled
}

/** Test-only: clear hub preference between cases. */
export function resetPeerToolsForTests(): void {
    hubPreference = undefined
}

export function isPeerToolsDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
    const raw = env.HAPI_DISABLE_PEER_TOOLS
    if (raw !== undefined && raw !== '') {
        const normalized = raw.trim().toLowerCase()
        return !(normalized === '0' || normalized === 'false' || normalized === 'off' || normalized === 'no')
    }
    return hubPreference === true
}

/**
 * What a wrapped agent's process needs in its environment for the switch to
 * hold there. A `hapi` the agent runs from its shell is a fresh process with
 * no memory of the hub's answer, so it reads the switch from the environment
 * alone. With the tools on nothing is added: an unset or empty variable
 * already means "on" there, and the session keeps the environment it always
 * had. With them off, `1` is set, unless a non-empty machine-level
 * `HAPI_DISABLE_PEER_TOOLS` is there already (a deploy-time override
 * inherits on its own). The operator's terminal never passes through a
 * wrapped-agent spawn, so its access is untouched.
 */
export function peerToolsEnvOverlay(disabled: boolean, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
    if (!disabled) return {}
    const raw = env.HAPI_DISABLE_PEER_TOOLS
    if (raw !== undefined && raw !== '') return {}
    return { HAPI_DISABLE_PEER_TOOLS: '1' }
}

/** The environment a wrapped agent is started with, for a session whose switch is `disabled`. */
export function withPeerToolsChildEnv(disabled: boolean, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    return { ...env, ...peerToolsEnvOverlay(disabled, env) }
}

/**
 * The environment a prompt is resolved from, for a session whose switch is
 * `disabled`. One runner process hosts sessions with different answers, so
 * both branches pin an explicit value: the latest bootstrap must not rewrite
 * a running session's prompt. Not for a wrapped agent's process, which takes
 * `withPeerToolsChildEnv`. A non-empty machine-level `HAPI_DISABLE_PEER_TOOLS`
 * stays authoritative.
 */
export function withPeerToolsPreference(disabled: boolean, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const raw = env.HAPI_DISABLE_PEER_TOOLS
    if (raw !== undefined && raw !== '') return { ...env }
    return { ...env, HAPI_DISABLE_PEER_TOOLS: disabled ? '1' : '0' }
}

/**
 * Resolve a session's create-time hub preference into the effective state,
 * honoring the machine-level deploy override: a non-empty
 * `HAPI_DISABLE_PEER_TOOLS` beats the hub value in both directions, otherwise
 * the hub value stands. ApiSessionClient captures snapshots through this so
 * every consumer (`client.peerToolsDisabled ?? isPeerToolsDisabled()`) reads
 * an already-env-resolved truth instead of the raw hub boolean.
 */
export function resolveSessionPeerToolsDisabled(hubDisabled: boolean): boolean {
    return isPeerToolsDisabled(withPeerToolsPreference(hubDisabled))
}
