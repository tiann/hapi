/**
 * Loopback proxy bypass.
 *
 * The CLI talks to itself and to local agents over loopback HTTP (hook
 * forwarder -> hook server, control client -> runner, claude -> local MCP
 * server). Bun's fetch AND its node:http implementation honor the
 * HTTP_PROXY/HTTPS_PROXY env vars, so when the user's shell exports a proxy
 * (e.g. Surge/Clash with `HTTP_PROXY=http://127.0.0.1:1080`) without
 * excluding localhost in NO_PROXY, every loopback request is routed through
 * the proxy — which may forward "127.0.0.1" to a remote node where nothing
 * is listening. Symptom: SessionStart hooks never arrive, transcripts never
 * sync, web UI stays empty.
 *
 * Fix: make sure NO_PROXY always covers loopback. Children (claude, runner,
 * hook-forwarder) inherit the patched env, so their loopback traffic is
 * covered too. Non-loopback traffic keeps using the configured proxy.
 */

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '::1'];

export function ensureLoopbackProxyBypass(env: NodeJS.ProcessEnv = process.env): void {
    const upper = env.NO_PROXY ?? '';
    const lower = env.no_proxy ?? '';
    const hasWildcard = (value: string): boolean =>
        value.split(',').some((entry) => entry.trim() === '*');

    // The transport prefers the lowercase value when both are set.
    if (hasWildcard(lower)) {
        return;
    }
    if (hasWildcard(upper)) {
        // Keep the uppercase wildcard, and give the value the transport
        // actually reads the loopback entries: that keeps loopback off the
        // proxy without widening the bypass to every remote host.
        if (!lower.trim()) {
            return;
        }
        const entries = lower
            .split(',')
            .map((entry) => entry.trim())
            .filter((entry) => entry.length > 0);
        const present = new Set(entries.map((entry) => entry.toLowerCase()));
        for (const host of LOOPBACK_HOSTS) {
            if (!present.has(host)) {
                entries.push(host);
            }
        }
        env.no_proxy = entries.join(',');
        return;
    }

    // Read both spellings: the transport prefers the lowercase one when both
    // are set, so merging them keeps a bypass entry from the other spelling.
    const entries: string[] = [];
    for (const raw of [upper, lower]) {
        if (!raw) continue;
        for (const entry of raw.split(',')) {
            const trimmed = entry.trim();
            if (trimmed.length > 0) entries.push(trimmed);
        }
    }

    const present = new Set(entries.map((entry) => entry.toLowerCase()));
    for (const host of LOOPBACK_HOSTS) {
        if (!present.has(host)) {
            entries.push(host);
        }
    }

    const merged = entries.join(',');
    env.NO_PROXY = merged;
    env.no_proxy = merged;
}
