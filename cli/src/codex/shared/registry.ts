import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID, createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { z } from 'zod';
import { configuration } from '@/configuration';
import { getProcessStartMarker, isProcessAlive } from '@/utils/process';
import { windowsGenerationMayBeAlive, type WindowsProcessTable } from '@/utils/windowsProcessStop';
import { withSettingsFileLock } from '@hapi/protocol/settingsFileLock';
import { delay } from '@/utils/time';

const CLOSING_WAIT_MS = 10_000;

const RuntimeSchema = z.object({
    id: z.string(), pid: z.number().int().positive(), marker: z.string(),
    kind: z.literal('attached').optional(), nativeEndpoint: z.string().optional(), attachedAt: z.number().optional(), supersedes: z.string().optional(),
    serverPid: z.number().int().positive().optional(), serverMarker: z.string().optional(),
    endpoint: z.string(), token: z.string().optional(),
    command: z.string(), args: z.array(z.string()), codexHome: z.string(), hub: z.string(), authHash: z.string(),
    pendingCreations: z.array(z.string()).optional(),
    sessions: z.record(z.string(), z.object({
        threadId: z.string(), namespace: z.string(), active: z.boolean(),
        // Released, but its last writes to the HAPI row and queue ledger are still pending.
        closing: z.boolean().optional()
    }))
}).refine(value => value.kind !== 'attached' || (!value.serverPid && !value.serverMarker && value.command === '' && value.args.length === 0),
    'An attached worker must not record an owned server or executable');
export type CodexRuntimeRecord = z.infer<typeof RuntimeSchema>;

export function runtimeDirectory(): string {
    return join(configuration.happyHomeDir, 'codex-runtimes');
}
export function runtimeAuthHash(): string { return createHash('sha256').update(configuration.cliApiToken).digest('hex'); }

export function codexHome(): string {
    const home = resolve(process.env.CODEX_HOME || join(homedir(), '.codex'));
    try { return realpathSync(home); } catch { return home; }
}

export function runtimeAlive(record: CodexRuntimeRecord): boolean {
    return isProcessAlive(record.pid) && getProcessStartMarker(record.pid) === record.marker;
}

function generationMayBeAlive(pid: number, marker?: string, snapshot?: ReadonlyMap<number, string | null> | WindowsProcessTable | null): boolean {
    if (snapshot !== undefined) {
        if (snapshot === null) return true;
        if (!snapshot.has(pid)) return false;
        const entry = snapshot.get(pid);
        const actual = typeof entry === 'object' && entry !== null ? entry.marker : entry;
        return !actual || !marker || actual === marker;
    }
    if (!isProcessAlive(pid)) return false;
    const actual = getProcessStartMarker(pid);
    // A failed OS probe is not evidence that the engine exited.
    return !actual || !marker || actual === marker;
}
export function runtimeMayBeAlive(owner: CodexRuntimeRecord, snapshot?: ReadonlyMap<number, string | null> | WindowsProcessTable | null): boolean {
    return generationMayBeAlive(owner.pid, owner.marker, snapshot)
        || Boolean(owner.kind !== 'attached' && owner.serverPid && generationMayBeAlive(owner.serverPid, owner.serverMarker, snapshot));
}

export async function readRuntimes(options?: { strict?: boolean }): Promise<CodexRuntimeRecord[]> {
    return readRecords(runtimeDirectory(), options?.strict === true);
}
async function readRecords(directory: string, strict = false): Promise<CodexRuntimeRecord[]> {
    const names = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
        if (strict && error.code !== 'ENOENT') throw error;
        return [] as string[];
    });
    const records = await Promise.all(names.filter(name => name.endsWith('.json')).map(async name => {
        try { return RuntimeSchema.parse(JSON.parse(await readFile(join(directory, name), 'utf8'))); }
        catch (error) {
            if (strict) throw new Error(`Cannot verify Codex ownership record ${join(directory, name)}. Inspect it and its processes before recovery.`, { cause: error });
            return null;
        }
    }));
    return records.filter((record): record is CodexRuntimeRecord => record !== null);
}

export async function saveRuntime(record: CodexRuntimeRecord): Promise<void> {
    // Ownership follows the native store, even when two launches use different
    // HAPI_HOME / hub namespaces. These are files, not a global agent daemon.
    for (const directory of [join(record.codexHome, 'hapi-runtime-owners'), runtimeDirectory()]) {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const target = join(directory, `${record.id}.json`);
        const temporary = `${target}.${randomUUID()}.tmp`;
        await writeFile(temporary, JSON.stringify(record), { mode: 0o600 });
        await rename(temporary, target);
    }
}

function isClosing(owner: CodexRuntimeRecord, session: CodexRuntimeRecord['sessions'][string]): boolean {
    return session.closing === true && generationMayBeAlive(owner.pid, owner.marker);
}

/** Closing takes a moment, so wait for it instead of failing the resume that follows an archive. */
async function waitUntilClosed(directory: string, home: string, threadId: string): Promise<void> {
    const deadline = Date.now() + CLOSING_WAIT_MS;
    while (Date.now() < deadline) {
        const closing = (await readRecords(directory)).some(owner => owner.codexHome === home
            && Object.values(owner.sessions).some(session => session.threadId === threadId && isClosing(owner, session)));
        if (!closing) return;
        await delay(50);
    }
}

/** The store-wide lock spans cold resume, not merely registry writes. */
export async function withThreadOwnership<T>(home: string, threadId: string, ownId: string, work: () => Promise<T>,
    onPreflightRejected?: (error: unknown) => Promise<T>, intent: 'owned' | 'attached' | 'fresh' = 'owned'): Promise<T> {
    const directory = join(home, 'hapi-runtime-owners');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    // Outside the lock: other launches must not queue behind this wait.
    await waitUntilClosed(directory, home, threadId);
    return withSettingsFileLock(join(directory, 'ownership'), async () => {
        try {
            for (const owner of await readRecords(directory, true)) {
                if (owner.id === ownId || owner.codexHome !== home) continue;
                // Only a successful native start/fork response proves a new ID.
                // Other pending creations cannot own that allocation, but still
                // fence cold resume/attach whose ID may be their unknown result.
                if (intent !== 'fresh' && owner.pendingCreations?.length && runtimeMayBeAlive(owner)) {
                    throw new Error(`Codex runtime ${owner.id} has an unconfirmed creation. Inspect/stop that runtime before cold resume; its thread ID may be unknown.`);
                }
                const match = Object.entries(owner.sessions).find(([, session]) => session.threadId === threadId
                    && (session.active || session.closing || owner.kind === 'attached' || intent === 'attached'));
                if (!match) continue;
                if (owner.kind === 'attached' && intent !== 'attached') {
                    throw new Error('Externally attached thread: use hapi attach, never cold-resume it into an owned runtime');
                }
                if (owner.kind !== 'attached' && intent === 'attached') {
                    throw new Error('Thread has an owned HAPI binding. Fork it in the external desktop before attaching; no automatic migration.');
                }
                if (isClosing(owner, match[1])) throw new Error('Thread is still closing in another Codex runtime. Retry in a moment.');
                if (!match[1].active) continue;
                const orphanAlive = owner.serverPid && generationMayBeAlive(owner.serverPid, owner.serverMarker);
                if (generationMayBeAlive(owner.pid, owner.marker) || orphanAlive) {
                    throw new Error(`Thread belongs to another Codex runtime. Use hapi resume ${match[0]}.${orphanAlive && !runtimeAlive(owner) ? ' Its wrapper exited; stop the orphaned runtime before recovery.' : ''}`);
                }
            }
        } catch (error) {
            // Still under the store lock, before work can mutate native state.
            // Recovery callers can inspect their journal without racing a writer.
            if (onPreflightRejected) return onPreflightRejected(error);
            throw error;
        }
        return work();
    });
}

export async function findRuntime(sessionId: string): Promise<CodexRuntimeRecord | undefined> {
    return (await readRuntimes()).find(record => record.hub === configuration.apiUrl && record.authHash === runtimeAuthHash()
        && record.sessions[sessionId]?.active && runtimeAlive(record));
}

export async function findColdBinding(home: string, threadId: string): Promise<string | undefined> {
    for (const owner of await readRuntimes()) {
        if (owner.kind === 'attached') continue;
        if (owner.codexHome !== home || owner.hub !== configuration.apiUrl || owner.authHash !== runtimeAuthHash()) continue;
        const match = Object.entries(owner.sessions).find(([, session]) => session.threadId === threadId);
        if (match) return match[0];
    }
    return undefined;
}

export async function findAttachedBinding(home: string, threadId: string): Promise<string | undefined> {
    const owners = (await readRuntimes({ strict: true })).filter(owner => owner.kind === 'attached' && owner.codexHome === home
        && owner.hub === configuration.apiUrl && owner.authHash === runtimeAuthHash());
    const retired = new Set(owners.map(owner => owner.supersedes).filter(id => id !== undefined));
    for (const owner of owners) {
        const match = Object.entries(owner.sessions).find(([id, binding]) => binding.threadId === threadId && !retired.has(id));
        if (match) return match[0];
    }
    return undefined;
}
