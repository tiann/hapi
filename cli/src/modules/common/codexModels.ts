import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { CodexModelsResponse, CodexModelSummary } from '@hapi/protocol/apiTypes';
import { CodexAppServerClient } from '@/codex/codexAppServerClient';
import { resolveModelCatalogArgs } from '@/codex/utils/modelCatalog';
import { resolveCodexCommand, type CodexCommand } from '@/codex/utils/codexExecutable';
import { resolveCodexHome } from '@/codex/utils/codexHome';
import { getErrorMessage } from './rpcResponses';

export interface ListCodexModelsRequest {
    includeHidden?: boolean;
}

export type ListCodexModelsResponse = CodexModelsResponse;

function asNonEmptyString(value: unknown): string | null {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function normalizeSupportedReasoningEfforts(value: unknown): string[] | undefined {
    if (!Array.isArray(value)) {
        return undefined;
    }

    const efforts = value
        .map((entry) => {
            if (!entry || typeof entry !== 'object') {
                return null;
            }
            const reasoningEffort = asNonEmptyString((entry as { reasoningEffort?: unknown }).reasoningEffort);
            return reasoningEffort;
        })
        .filter((entry): entry is string => entry !== null);

    return efforts.length > 0 ? efforts : undefined;
}

// The Codex model catalog advertises which service tiers are available for a
// model in the *current* account/auth context — e.g. an API-key session or a
// plan without Fast credits simply won't list a Fast tier. We surface the tier
// id AND display name as lowercased search tokens so the web can gate the
// Fast-mode toggle on real availability. The Fast tier's catalog id is
// `'priority'` but its name is `'Fast'`, so capturing the name is what lets a
// `/fast/i` match recognise it. (See OpenAI Codex speed docs: Fast maps to the
// request value `priority`.)
function normalizeServiceTiers(value: unknown): string[] | undefined {
    if (!Array.isArray(value)) {
        return undefined;
    }

    const tokens = new Set<string>();
    for (const entry of value) {
        if (!entry || typeof entry !== 'object') {
            continue;
        }
        const record = entry as { id?: unknown; name?: unknown };
        const id = asNonEmptyString(record.id);
        const name = asNonEmptyString(record.name);
        if (id) tokens.add(id.toLowerCase());
        if (name) tokens.add(name.toLowerCase());
    }

    return tokens.size > 0 ? [...tokens] : undefined;
}

export function normalizeCodexModel(entry: unknown): CodexModelSummary | null {
    if (!entry || typeof entry !== 'object') {
        return null;
    }

    const record = entry as Record<string, unknown>;
    const id = asNonEmptyString(record.id) ?? asNonEmptyString(record.model);
    if (!id) {
        return null;
    }

    return {
        id,
        displayName: asNonEmptyString(record.displayName) ?? id,
        isDefault: record.isDefault === true,
        defaultReasoningEffort: asNonEmptyString(record.defaultReasoningEffort),
        defaultServiceTier: asNonEmptyString(record.defaultServiceTier),
        supportedReasoningEfforts: normalizeSupportedReasoningEfforts(record.supportedReasoningEfforts),
        serviceTiers: normalizeServiceTiers(record.serviceTiers)
    };
}

interface CacheEntry {
    expiresAt: number;
    fingerprint: string;
    models: CodexModelSummary[];
}

// A model lookup starts a fresh app-server. Keep successful discovery for a
// day, but discard it as soon as the Codex version, local auth, config, the
// configured model catalog, or the set of models Codex itself has cached
// changes. These checks happen only when discovery is requested.
const CACHE_TTL_MS = 24 * 60 * 60_000;
const cache = new Map<boolean, CacheEntry>();
const inflight = new Map<boolean, { fingerprint: string; promise: Promise<CodexModelSummary[]> }>();

async function readOptionalFile(path: string): Promise<Buffer | null> {
    try {
        return await readFile(path);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
    }
}

/**
 * Which models Codex last cached for itself. Only what identifies a model
 * counts: Codex rewrites the file every few minutes without changing that.
 */
async function readCodexCachedModels(home: string): Promise<string | null> {
    try {
        const raw = await readFile(join(home, 'models_cache.json'), 'utf8');
        const { models } = JSON.parse(raw) as { models: Array<{ slug: unknown; display_name?: unknown; visibility?: unknown }> };
        return JSON.stringify(models.map(({ slug, display_name, visibility }) => [slug, display_name, visibility]));
    } catch {
        // Another program's file, possibly missing, unreadable, or read mid-write.
        // It only decides when to look again, so it must not stop a lookup.
        return null;
    }
}

/** The installed version, asked rather than read from disk: `codex` may be a shim that an upgrade leaves unchanged. Runs where discovery does, since a shim can pick by directory. */
async function readCodexVersion({ command, args }: CodexCommand): Promise<string | null> {
    try {
        const { stdout } = await promisify(execFile)(command, [...args, '--version'], { cwd: homedir(), timeout: 10_000, windowsHide: true });
        return stdout.trim();
    } catch {
        // The lookup itself reports an executable that does not run.
        return null;
    }
}

async function catalogFingerprint(command: CodexCommand): Promise<string> {
    const home = resolveCodexHome();
    const config = await readOptionalFile(join(home, 'config.toml'));
    const auth = await readOptionalFile(join(home, 'auth.json'));
    const rootConfig = config?.toString('utf8').split(/^\s*\[/m, 1)[0] ?? '';
    const rawPath = rootConfig.match(/^\s*["']?model_catalog_json["']?\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')/m)?.[1];
    let catalogPath: string | undefined;
    const override = resolveModelCatalogArgs();
    if (override.length) {
        catalogPath = JSON.parse(override[1].slice('model_catalog_json='.length)) as string;
    } else if (rawPath) {
        catalogPath = rawPath.startsWith('"') ? JSON.parse(rawPath) as string : rawPath.slice(1, -1);
    }
    const catalog = catalogPath ? await readOptionalFile(resolve(home, catalogPath)) : null;
    const cachedModels = await readCodexCachedModels(home);
    const version = await readCodexVersion(command);
    const hash = createHash('sha256');
    for (const value of [home, config, auth, catalogPath, catalog, cachedModels, command.command, ...command.args, version]) {
        hash.update(value === null || value === undefined ? 'missing' : value);
        hash.update('\0');
    }
    return hash.digest('hex');
}

export async function listCodexModels(includeHidden: boolean = false): Promise<CodexModelSummary[]> {
    // Ask the executable sessions launch (`resolveSharedCodex`): another install
    // on this machine can offer different models.
    const command = resolveCodexCommand();
    const fingerprint = await catalogFingerprint(command);
    const cached = cache.get(includeHidden);
    if (cached && cached.fingerprint === fingerprint && cached.expiresAt > Date.now()) {
        return cached.models;
    }

    const existing = inflight.get(includeHidden);
    if (existing?.fingerprint === fingerprint) {
        return existing.promise;
    }

    const promise = fetchCodexModelsFromAppServer(command, includeHidden)
        .then((models) => {
            if (models.length > 0 && inflight.get(includeHidden)?.promise === promise) {
                cache.set(includeHidden, {
                    expiresAt: Date.now() + CACHE_TTL_MS,
                    fingerprint,
                    models
                });
            }
            return models;
        })
        .finally(() => {
            if (inflight.get(includeHidden)?.promise === promise) inflight.delete(includeHidden);
        });

    inflight.set(includeHidden, { fingerprint, promise });
    return promise;
}

async function fetchCodexModelsFromAppServer(command: CodexCommand, includeHidden: boolean): Promise<CodexModelSummary[]> {
    // Model discovery is account-scoped. Never inherit a session/runner cwd:
    // project config or a deleted worktree must not alter or break the catalog.
    const client = new CodexAppServerClient({ cwd: homedir(), command });

    try {
        await client.connect();
        await client.initialize({
            clientInfo: {
                name: 'hapi-codex-models',
                version: '1.0.0'
            },
            capabilities: {
                experimentalApi: true
            }
        });

        const models: CodexModelSummary[] = [];
        let cursor: string | undefined;
        do {
            const page = await client.listModels({ cursor, includeHidden });
            // Part of a catalog could resolve a family to an older version.
            if (!Array.isArray(page.data)) throw new Error('Codex returned an unreadable model list');
            for (const entry of page.data) {
                const model = normalizeCodexModel(entry);
                if (model) models.push(model);
            }
            cursor = page.nextCursor ?? undefined;
        } while (cursor);
        return models;
    } catch (error) {
        throw new Error(getErrorMessage(error, 'Failed to list Codex models'));
    } finally {
        // Not awaited: stopping a process tree can take longer than the lookup on Windows.
        void client.disconnect({ gracefulTimeoutMs: 2_000 }).catch(() => undefined);
    }
}

/**
 * Clear the in-process cache and any in-flight probe. Exposed for tests.
 */
export function _resetCodexModelsCacheForTests(): void {
    cache.clear();
    inflight.clear();
}
