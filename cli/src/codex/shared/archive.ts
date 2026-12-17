import { record, string } from './gateway';
import type { SharedCodexRoot } from './root';

// Leave room in the Hub RPC deadline after the 20s native archive timeout.
async function isArchived({ client, threadId }: SharedCodexRoot, confirmation: Promise<void>): Promise<boolean> {
    // Older servers ignore includedThreadIds. Follow their cursors, sharing
    // one deadline across pages and stopping on a live confirmation.
    const deadline = performance.now() + 5_000;
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
        const remaining = Math.ceil(deadline - performance.now());
        if (remaining <= 0) break;
        const page = record(await Promise.race([
            client.request('thread/list', {
                archived: true, includedThreadIds: [threadId], limit: 100, cursor, modelProviders: [],
                sourceKinds: ['appServer', 'cli', 'vscode', 'exec', 'unknown']
            }, remaining),
            confirmation
        ]));
        if (!Array.isArray(page.data)) break;
        if (page.data.some(thread => record(thread).id === threadId)) return true;
        cursor = string(page.nextCursor);
        if (!cursor || seen.has(cursor)) break;
        seen.add(cursor);
    } while (true);
    return false;
}

export function createRootArchive(
    roots: Map<string, SharedCodexRoot>,
    archived: WeakSet<SharedCodexRoot>,
    finalize: (root: SharedCodexRoot) => Promise<void>
) {
    const pending = new Map<SharedCodexRoot, { done: Promise<void>; confirm: () => void }>();

    async function finish(root: SharedCodexRoot, confirmation: Promise<void>): Promise<void> {
        try {
            if (!archived.has(root)) {
                try {
                    await Promise.race([
                        root.client.request('thread/archive', { threadId: root.threadId }),
                        confirmation
                    ]);
                } catch (error) {
                    // A matching confirmation can arrive during either RPC.
                    // A missing rollout alone never proves archival.
                    const found = archived.has(root) || await isArchived(root, confirmation).catch(() => false);
                    if (!found && !archived.has(root)) throw error;
                }
                archived.add(root);
            }
            // If persistence fails, retry cleanup without archiving twice.
            await finalize(root);
            roots.delete(root.threadId);
        } finally {
            pending.delete(root);
        }
    }

    const end = async (root: SharedCodexRoot, nativeArchive = true): Promise<void> => {
        if (roots.get(root.threadId) !== root) return;
        if (!nativeArchive) archived.add(root);
        const current = pending.get(root);
        // Record native notifications immediately without blocking the event
        // queue. Concurrent stop requests must await the actual outcome.
        if (current) {
            if (nativeArchive) return current.done;
            current.confirm();
            return;
        }
        let confirm!: () => void;
        const confirmation = new Promise<void>(resolve => { confirm = resolve; });
        const done = finish(root, confirmation);
        pending.set(root, { done, confirm });
        return done;
    };
    function confirmPendingArchive(root: SharedCodexRoot): boolean {
        const current = pending.get(root);
        if (!current) return false;
        archived.add(root);
        current.confirm();
        return true;
    }
    return { end, confirmPendingArchive };
}
