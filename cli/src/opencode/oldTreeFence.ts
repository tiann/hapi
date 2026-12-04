import { readdirSync, readFileSync } from 'node:fs';

type Identity = { pid: number; startMarker: string };
type State = { parent: number; startMarker: string; zombie: boolean };
type Ancestor = { pid: number; parent: number; startMarker: string };

function read(path: string): string {
    return readFileSync(path, 'utf8');
}

/** Linux exposes per-thread child lists only with CONFIG_PROC_CHILDREN. */
export function canEnumerateProcChildren(): boolean {
    if (process.platform !== 'linux') return false;
    try {
        read(`/proc/self/task/${process.pid}/children`);
        return true;
    } catch {
        return false;
    }
}

function linuxState(pid: number): State | null {
    try {
        const stat = read(`/proc/${pid}/stat`);
        // comm is parenthesized and can itself contain spaces or parentheses.
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        if (!/^\d+$/.test(fields[19] ?? '')) throw new Error('Unreadable process start time');
        return { parent: Number(fields[1]), startMarker: fields[19]!, zombie: fields[0] === 'Z' };
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
    }
}

/** Direct children of a process, across all of its threads. */
function childPids(pid: number): number[] {
    const pids = new Set<number>();
    for (const tid of readdirSync(`/proc/${pid}/task`)) {
        for (const id of read(`/proc/${pid}/task/${tid}/children`).trim().split(/\s+/)) {
            if (id) pids.add(Number(id));
        }
    }
    return [...pids];
}

function isServeWriter(argv: string[]): boolean {
    return argv.includes('serve') && argv.includes('--stdio');
}

/**
 * Finds the `serve --stdio` writer in the whole descendant tree of `root`.
 * The npm launcher puts a wrapper and the native binary between the spawned
 * command and the writer, so a direct-child scan never sees it. Every
 * candidate keeps the ancestry it was found under, and both the ancestry and
 * the start markers are re-read afterwards so a reused pid cannot pass as the
 * captured writer.
 */
function scanServeTree(root: number): Identity[] | null {
    const owner = linuxState(root);
    if (!owner || owner.zombie) return null;
    const servers: Identity[] = [];
    const chains: Ancestor[][] = [];
    const visited = new Set<number>([root]);
    const queue: Array<{ pid: number; parent: number; chain: Ancestor[] }> = childPids(root)
        .map(pid => ({ pid, parent: root, chain: [] }));
    while (queue.length > 0) {
        const node = queue.shift()!;
        if (visited.has(node.pid)) continue;
        visited.add(node.pid);
        const state = linuxState(node.pid);
        if (!state) throw Object.assign(new Error('Child disappeared during capture'), { code: 'ENOENT' });
        // Ancestry: the process must still be the child of the node it was
        // discovered under.
        if (state.parent !== node.parent) return null;
        if (state.zombie) continue;
        const argv = read(`/proc/${node.pid}/cmdline`).split('\0');
        // A process without an executable cannot be the writer.
        if (!argv[0]) continue;
        const chain = [...node.chain, { pid: node.pid, parent: node.parent, startMarker: state.startMarker }];
        if (isServeWriter(argv)) {
            servers.push({ pid: node.pid, startMarker: state.startMarker });
            chains.push(chain);
            continue;
        }
        for (const pid of childPids(node.pid)) {
            queue.push({ pid, parent: node.pid, chain });
        }
    }
    const finalOwner = linuxState(root);
    if (!finalOwner || finalOwner.zombie || finalOwner.startMarker !== owner.startMarker) return null;
    for (const chain of chains) {
        for (const link of chain) {
            const current = linuxState(link.pid);
            if (!current) throw Object.assign(new Error('Server disappeared during capture'), { code: 'ENOENT' });
            if (current.parent !== link.parent || current.startMarker !== link.startMarker) return null;
        }
    }
    return servers;
}

export function captureServeProcesses(parent: number, platform = process.platform): Identity[] | null {
    if (platform !== 'linux') return null;
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            return scanServeTree(parent);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null;
        }
    }
    return null;
}

// OpenCode starts one standalone serve process before accepting ACP requests.
// Keep identities across observations so a later snapshot cannot erase an owner.
export function createServeFence(
    observe: () => Identity[] | null,
    verifyExit: (servers: readonly Identity[]) => Promise<boolean> = waitForServeExit
) {
    const recorded: Identity[] = [];
    let complete = true;
    const refresh = () => {
        const servers = observe();
        if (servers?.length !== 1) complete = false;
        for (const server of servers ?? []) {
            if (!recorded.some(previous => previous.pid === server.pid && previous.startMarker === server.startMarker)) {
                recorded.push(server);
            }
        }
    };
    refresh();
    return {
        get complete() { return complete; },
        refresh,
        verify: () => complete ? verifyExit(recorded) : Promise.resolve(false)
    };
}

// OpenCode 2.3.0 and 2.3.2 wait 2s for MCP helpers before exiting. Allow 3s
// for helper and store cleanup; an unreadable identity cannot prove termination.
export async function waitForServeExit(servers: readonly Identity[] | null, budgetMs = 3_000): Promise<boolean> {
    if (!servers?.length || process.platform !== 'linux') return false;
    const deadline = performance.now() + budgetMs;
    try {
        while (performance.now() < deadline) {
            if (servers.every(({ pid, startMarker }) => {
                const state = linuxState(pid);
                return !state || state.startMarker !== startMarker || state.zombie;
            })) return performance.now() < deadline;
            await new Promise(resolve => setTimeout(resolve, Math.min(20, Math.max(0, deadline - performance.now()))));
        }
    } catch { /* An unreadable process identity cannot prove termination. */ }
    return false;
}
