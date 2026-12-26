import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import type { CodexModelsResponse, CodexModelSummary, CodexPermissionModeSummary } from '@hapi/protocol/apiTypes';
import { DCL_NATIVE_PERMISSION_MODES } from '@hapi/protocol/modes';
import { CodexAppServerClient } from '@/codex/codexAppServerClient';
import { resolveModelCatalogArgs } from '@/codex/utils/modelCatalog';
import { resolveCodexHome } from '@/codex/utils/codexHome';
import { getErrorMessage } from './rpcResponses';

export interface ListCodexModelsRequest {
    flavor?: 'codex' | 'dcl';
    includeHidden?: boolean;
}

export type ListCodexModelsResponse = CodexModelsResponse;

function asNonEmptyString(value: unknown): string | null {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function normalizeSupportedReasoningEfforts(value: unknown, preserveEmpty: boolean): string[] | undefined {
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

    return efforts.length > 0 || preserveEmpty ? efforts : undefined;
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

export function normalizeCodexModel(entry: unknown, flavor: 'codex' | 'dcl' = 'codex'): CodexModelSummary | null {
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
        supportedReasoningEfforts: normalizeSupportedReasoningEfforts(record.supportedReasoningEfforts, flavor === 'dcl'),
        serviceTiers: normalizeServiceTiers(record.serviceTiers)
    };
}

type ModelCatalog = { models: CodexModelSummary[]; permissionModes?: CodexModelsResponse['permissionModes'] };

const dclPermissionModeSchema = z.object({
    id: z.enum(DCL_NATIVE_PERMISSION_MODES),
    displayName: z.string(),
    description: z.string(),
    isDefault: z.boolean()
});

async function readDclPermissionModes(client: Pick<CodexAppServerClient, 'request'>): Promise<CodexPermissionModeSummary[] | undefined> {
    let response: unknown;
    try {
        response = await client.request('permissionMode/list', {});
    } catch (error) {
        // Only older servers lacking this method should fall back to HAPI modes.
        if (typeof error === 'object' && error !== null && 'code' in error && error.code === -32601) return undefined;
        throw error;
    }
    const { data } = z.object({ data: z.array(z.unknown()) }).parse(response);
    const modes: CodexPermissionModeSummary[] = [];
    for (const entry of data) {
        const mode = dclPermissionModeSchema.safeParse(entry);
        if (mode.success && !modes.some(existing => existing.id === mode.data.id)) modes.push(mode.data);
    }
    return modes;
}

export async function readModelCatalog(
    client: Pick<CodexAppServerClient, 'listModels' | 'request'>,
    includeHidden: boolean,
    flavor: 'codex' | 'dcl'
): Promise<ModelCatalog> {
    const catalog: ModelCatalog = { models: [] };
    const seen = new Set<string>();
    let cursor: string | undefined;
    while (true) {
        const page = await client.listModels({ includeHidden, cursor });
        if (Array.isArray(page.data)) {
            for (const entry of page.data) {
                const model = normalizeCodexModel(entry, flavor);
                if (model) catalog.models.push(model);
            }
        }
        const next = page.nextCursor;
        if (typeof next !== 'string' || !next.trim() || seen.has(next)) break;
        seen.add(next);
        cursor = next;
    }
    if (flavor === 'dcl') {
        const modes = await readDclPermissionModes(client);
        if (modes !== undefined) catalog.permissionModes = modes;
    }
    return catalog;
}

interface CacheEntry {
    expiresAt: number;
    fingerprint: string;
    catalog: ModelCatalog;
}

// A model lookup starts a fresh app-server. Keep successful discovery for a
// day, but discard it as soon as local auth, config, or the configured model
// catalog changes. File checks happen only when discovery is requested.
const CACHE_TTL_MS = 24 * 60 * 60_000;
const cache = new Map<boolean, CacheEntry>();
const inflight = new Map<boolean, { fingerprint: string; promise: Promise<ModelCatalog> }>();

async function readOptionalFile(path: string): Promise<Buffer | null> {
    try {
        return await readFile(path);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
    }
}

async function catalogFingerprint(): Promise<string> {
    const home = resolveCodexHome();
    const config = await readOptionalFile(join(home, 'config.toml'));
    const auth = await readOptionalFile(join(home, 'auth.json'));
    const rootConfig = config?.toString('utf8').split(/^\s*\[/m, 1)[0] ?? '';
    const rawPath = rootConfig.match(/^\s*model_catalog_json\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')/m)?.[1];
    let catalogPath: string | undefined;
    const override = resolveModelCatalogArgs();
    if (override.length) {
        catalogPath = JSON.parse(override[1].slice('model_catalog_json='.length)) as string;
    } else if (rawPath) {
        catalogPath = rawPath.startsWith('"') ? JSON.parse(rawPath) as string : rawPath.slice(1, -1);
    }
    const catalog = catalogPath ? await readOptionalFile(resolve(home, catalogPath)) : null;
    const hash = createHash('sha256');
    for (const value of [home, config, auth, catalogPath, catalog]) {
        hash.update(value === null || value === undefined ? 'missing' : value);
        hash.update('\0');
    }
    return hash.digest('hex');
}

export async function listCodexModels(includeHidden: boolean = false, flavor: 'codex' | 'dcl' = 'codex'): Promise<ModelCatalog> {
    // DCL has independent provider settings. Neither read nor cache by CODEX_HOME.
    if (flavor === 'dcl') return fetchCodexModelsFromAppServer(includeHidden, flavor);
    const fingerprint = await catalogFingerprint();
    const cached = cache.get(includeHidden);
    if (cached && cached.fingerprint === fingerprint && cached.expiresAt > Date.now()) {
        return cached.catalog;
    }

    const existing = inflight.get(includeHidden);
    if (existing?.fingerprint === fingerprint) {
        return existing.promise;
    }

    const promise = fetchCodexModelsFromAppServer(includeHidden)
        .then((catalog) => {
            if (catalog.models.length > 0 && inflight.get(includeHidden)?.promise === promise) {
                cache.set(includeHidden, {
                    expiresAt: Date.now() + CACHE_TTL_MS,
                    fingerprint,
                    catalog
                });
            }
            return catalog;
        })
        .finally(() => {
            if (inflight.get(includeHidden)?.promise === promise) inflight.delete(includeHidden);
        });

    inflight.set(includeHidden, { fingerprint, promise });
    return promise;
}

async function fetchCodexModelsFromAppServer(includeHidden: boolean, flavor: 'codex' | 'dcl' = 'codex'): Promise<ModelCatalog> {
    // Model discovery is account-scoped. Never inherit a session/runner cwd:
    // project config or a deleted worktree must not alter or break the catalog.
    const client = new CodexAppServerClient({ cwd: homedir(), ...(flavor === 'dcl' ? { flavor } : {}) });

    try {
        await client.connect();
        await client.initialize({
            clientInfo: {
                name: `hapi-${flavor}-models`,
                version: '1.0.0'
            },
            capabilities: {
                experimentalApi: true
            }
        });

        return await readModelCatalog(client, includeHidden, flavor);
    } catch (error) {
        throw new Error(getErrorMessage(error, `Failed to list ${flavor === 'dcl' ? 'DeepSeek Code' : 'Codex'} models`));
    } finally {
        await client.disconnect().catch(() => undefined);
    }
}

/**
 * Clear the in-process cache and any in-flight probe. Exposed for tests.
 */
export function _resetCodexModelsCacheForTests(): void {
    cache.clear();
    inflight.clear();
}
