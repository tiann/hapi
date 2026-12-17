import { record } from './gateway';
import type { SharedCodexRoot } from './root';

// Leave room in the Hub RPC deadline after the 20s native archive timeout.
async function isArchived({ client, threadId }: SharedCodexRoot): Promise<boolean> {
    const page = record(await client.request('thread/list', {
        archived: true, includedThreadIds: [threadId], limit: 1, modelProviders: [],
        sourceKinds: ['appServer', 'cli', 'vscode', 'exec', 'unknown']
    }, 5_000));
    // Older servers may ignore includedThreadIds.
    return Array.isArray(page.data) && page.data.some(thread => record(thread).id === threadId);
}

export function createRootEnd(
    roots: Map<string, SharedCodexRoot>,
    archived: WeakSet<SharedCodexRoot>,
    finalize: (root: SharedCodexRoot) => Promise<void>
) {
    const pending = new Map<SharedCodexRoot, { done: Promise<void>; confirm: () => void }>();

    async function finish(root: SharedCodexRoot, confirmation: Promise<true>): Promise<void> {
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
                    const found = archived.has(root) || await Promise.race([isArchived(root).catch(() => false), confirmation]);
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

    return async (root: SharedCodexRoot, nativeArchive = true): Promise<void> => {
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
        const confirmation = new Promise<true>(resolve => { confirm = () => resolve(true); });
        const done = finish(root, confirmation);
        pending.set(root, { done, confirm });
        return done;
    };
}
