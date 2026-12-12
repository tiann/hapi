import { setTimeout as delay } from 'node:timers/promises';

/**
 * Kill switch for the peer-session MCP tools (`list_peers` / `inspect_peer` /
 * `ping_peer` / `spawn_peer`).
 *
 * Set `HAPI_DISABLE_PEER_TOOLS=1` in the runner environment to stop wrapped
 * agents from browsing, messaging, or spawning other HAPI sessions:
 * the tools are not registered on the session MCP server, not advertised via
 * `--allowedTools` / `--tools`, and the peer steer block is dropped from
 * flavor system prompts. The core module refuses as defense in depth, so
 * `hapi ping-peer` / `inspect-peer` / `spawn-peer` from inside a wrapped agent shell fails
 * loudly instead of silently bypassing the switch. Operators who keep the
 * variable unset in their interactive shell keep full CLI access.
 */

export const PEER_TOOL_NAMES = ['list_peers', 'ping_peer', 'inspect_peer', 'spawn_peer'] as const;

export function isPeerToolsDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
    return ['true', '1', 'yes'].includes((env.HAPI_DISABLE_PEER_TOOLS ?? '').toLowerCase());
}

export function isPeerPostPreflightRejection(status: number): boolean {
    return [400, 401, 403, 404, 409].includes(status);
}

export async function waitForPeerPoll(
    ms: number,
    { signal, sleep }: { signal?: AbortSignal; sleep?: (ms: number) => Promise<void> }
): Promise<void> {
    if (signal?.aborted) return;
    if (sleep) return sleep(ms);
    try {
        await delay(ms, undefined, { signal });
    } catch (error) {
        if (!signal?.aborted) throw error;
    }
}
