import { realpathSync } from 'node:fs';
import spawn from 'cross-spawn';
import {
    absolutizeEnvPath,
    cursorSpawnEnv,
    filterEnv,
    getCursorResolveCwd,
    resolveCursorLaunchCommand,
} from '@/agent/agentLaunchCommand';
import type { CursorModelsResponse, CursorModelSummary } from '@hapi/protocol/apiTypes';
import {
    releaseAgentCliSpawnLeaseSync,
    tryAcquireAgentCliSpawnLeaseSync
} from '@hapi/protocol/agentCliSpawnLease';
import { isAgentAcpTransportActive } from '@/agent/backends/acp/agentCliGuard';
import { resolveHapiHomeDir } from '@/configuration';
import { killProcessByChildProcess } from '@/utils/process';
import { getCursorAcpModelsSnapshot, type CursorModelsSnapshot } from '@/cursor/utils/cursorAcpModelsBridge';
import { getInvokedCwd } from '@/utils/invokedCwd';
import { getErrorMessage } from './rpcResponses';
import {
    captureCursorCatalogOriginIdentity,
    getCursorCatalogProfileDir,
    getCursorSessionChildCwd,
    getResolvedCursorExecutableIdentity,
    getSharedCursorModelsCacheAgeMs,
    readSharedCursorModelsCache,
    readSharedCursorModelsCacheEnvelope,
    snapshotLiveCatalogCapture,
    writeSharedCursorModelsCache,
    _resetSharedCursorModelsCacheForTests,
    type CursorCatalogCapture,
    type CursorExecutableIdentity
} from './cursorModelsSharedCache';
import {
    cursorCliSkuBaseId,
    cursorModelBaseId,
    cursorModelBaseMatches,
    isCursorAcpCatalogModelId,
    isCursorAcpWireModelId
} from '@hapi/protocol';
import {
    cursorProbeResponseHasWireCatalog,
    runCursorAcpModelProbe
} from './cursorAcpModelProbe';

export function buildCursorModelsSeedPayload(
    snapshot: {
        availableModels: CursorModelSummary[];
        currentModelId: string | null;
        cliModelSkus?: readonly CursorModelSummary[];
        parameterized?: boolean;
    },
    shared?: CursorModelsResponse | null,
    /**
     * Family bases a live probe confirmed in an earlier cycle (tiann/hapi#3107),
     * persisted on the shared envelope under the same executable+profile.
     * This function runs on every new ACP session resync with no probe of
     * its own, so without this a family the ACP snapshot doesn't carry yet
     * is indistinguishable from one that was genuinely retired -- both are
     * just absent from `snapshot.availableModels`.
     */
    extraFamilyBases: readonly string[] = []
): ListCursorModelsResponse {
    const cliModelSkus = filterCliSkusForWireBases(
        mergeCliModelSkus(
            snapshot.cliModelSkus ?? [],
            shared?.cliModelSkus ?? []
        ),
        snapshot.availableModels,
        extraFamilyBases
    );
    return {
        success: true,
        availableModels: snapshot.availableModels,
        currentModelId: snapshot.currentModelId,
        ...(snapshot.parameterized ? { parameterized: true } : {}),
        ...(cliModelSkus.length > 0 ? { cliModelSkus } : {})
    };
}

export function mergeCliModelSkus(
    ...lists: readonly (readonly CursorModelSummary[])[]
): CursorModelSummary[] {
    const merged = new Map<string, CursorModelSummary>();
    for (const list of lists) {
        for (const entry of list) {
            const modelId = entry.modelId.trim();
            if (!modelId) {
                continue;
            }
            if (!merged.has(modelId)) {
                merged.set(modelId, entry);
            }
        }
    }
    return [...merged.values()];
}

function filterCliSkusForWireBases(
    cliSkus: CursorModelSummary[],
    wires: CursorModelSummary[],
    extraBases: readonly string[] = []
): CursorModelSummary[] {
    const wireBases = [
        ...wires.map((entry) => cursorModelBaseId(entry.modelId)),
        ...extraBases
    ].filter((base) => base.length > 0);

    return cliSkus.filter((entry) => {
        const modelId = entry.modelId.trim();
        // Keep bare base SKUs (composer-2.5); drop parameterized ACP wires only.
        if (!modelId || modelId === 'auto' || isCursorAcpWireModelId(modelId)) {
            return false;
        }
        const skuBase = cursorCliSkuBaseId(modelId);
        return wireBases.some((base) => cursorModelBaseMatches(skuBase, base));
    });
}

function attachCliSkusToResponse(
    response: ListCursorModelsResponse,
    cliSkus: readonly CursorModelSummary[],
    liveDiscoveredBases: readonly string[] = []
): ListCursorModelsResponse {
    const wires = (response.availableModels ?? []).filter((entry) => isCursorAcpCatalogModelId(entry.modelId));
    // Variant skus are only usable when the ACP apply path can express them:
    // parameterized pickers apply model + fast + thought_level over config options,
    // and wire catalogs already pair each variant with a base wire. Bare-only
    // catalogs without the parameterized picker keep base rows only.
    //
    // liveDiscoveredBases widens this past the ACP snapshot's own families: a
    // live --list-models probe (same resolved executable, run during idle
    // enrichment, never on the spawn path) can observe a family Cursor added
    // after the ACP snapshot was captured. Without this, that family's bare
    // SKU is dropped by filterCliSkusForWireBases below and spawn preflight
    // keeps rejecting it until the ACP catalog happens to refresh or expire,
    // even though the probe just confirmed it is available right now.
    const applyableBases = (response.parameterized === true
        ? wires.map((entry) => cursorModelBaseId(entry.modelId))
        : wires
            .filter((entry) => isCursorAcpWireModelId(entry.modelId))
            .map((entry) => cursorModelBaseId(entry.modelId))
    ).filter((base) => base.length > 0);
    const filtered = filterCliSkusForWireBases(
        mergeCliModelSkus(response.cliModelSkus ?? [], [...cliSkus]),
        wires,
        liveDiscoveredBases
    ).filter((entry) => {
        const modelId = entry.modelId.trim();
        const base = cursorCliSkuBaseId(modelId);
        return modelId === base
            || applyableBases.some((candidate) => cursorModelBaseMatches(base, candidate))
            // A live-discovered family has no ACP wire entry at all (that is
            // why it is "live discovered"), so there is no wire to check for
            // isCursorAcpWireModelId the way applyableBases does above. The
            // same "bare-only catalogs keep base rows only" rule still
            // applies: a variant-shaped SKU for a brand-new family is only
            // expressible when the ACP apply path is parameterized.
            || (response.parameterized === true
                && liveDiscoveredBases.some((candidate) => cursorModelBaseMatches(base, candidate)));
    });
    if (filtered.length === 0) {
        return response.cliModelSkus?.length
            ? { ...response, cliModelSkus: undefined }
            : response;
    }
    if (
        filtered.length === (response.cliModelSkus?.length ?? 0)
        && filtered.every((entry, index) => entry.modelId === response.cliModelSkus?.[index]?.modelId)
    ) {
        return response;
    }
    return { ...response, cliModelSkus: filtered };
}

type EnrichedCliSkusResult = {
    response: ListCursorModelsResponse;
    /**
     * Families the live probe discovered this run that the ACP snapshot's
     * own `availableModels` does not have yet. Callers that persist
     * `response` to the shared cache must also pass this through to
     * {@link writeSharedCursorModelsCache}'s `extraFamilyBases`, or the
     * write-time family filter there strips the same family right back out
     * -- the picker would show it for this call but spawn preflight (which
     * reads only the persisted envelope) would still reject it.
     */
    liveDiscoveredBases: string[];
};

async function enrichCursorModelsWithCliSkus(
    response: ListCursorModelsResponse,
    /**
     * The executable+profile this `response` actually belongs to. Gates the
     * persisted liveDiscoveredFamilyBases read below: two Cursor profiles
     * (another HAPI process, a different CURSOR_CONFIG_DIR) can share this
     * cache file, and the disk envelope at read time can belong to either
     * one. Without this check, a family confirmed only for a DIFFERENT
     * install would widen this response's own wire bases and leak a
     * cliModelSku for a family this response's Cursor install does not
     * actually have -- the same cross-profile contamination the
     * merge-on-replace branch below guards against, reached from this
     * function's own disk read instead.
     */
    expectedIdentity: { cursorExecutable: CursorExecutableIdentity | null; cursorProfile: string | null } | null
): Promise<EnrichedCliSkusResult> {
    const wires = (response.availableModels ?? []).filter((entry) => isCursorAcpCatalogModelId(entry.modelId));
    if (wires.length === 0) {
        return { response, liveDiscoveredBases: [] };
    }

    const candidates: CursorModelSummary[] = [];
    const shared = readSharedCursorModelsCache();
    if (shared?.cliModelSkus?.length) {
        candidates.push(...shared.cliModelSkus);
    }

    // A family the live probe discovers below that the ACP snapshot's own
    // `wires` does not have yet (Cursor added it after capture) is still
    // positive evidence from the same resolved executable, not a stale
    // source -- unlike shared.cliModelSkus above, which could be left over
    // from an earlier capture.
    //
    // A cycle that skips the probe below (ACP active) or whose probe fails
    // has no fresh evidence of its own, but a family an EARLIER cycle
    // already confirmed is not retroactively wrong just because this cycle
    // didn't re-check -- so this starts from whatever is already persisted
    // on disk (which the write path keeps accumulating under the same
    // executable+profile) rather than only this cycle's own discovery. Only
    // when the persisted envelope's own identity matches this response's --
    // see expectedIdentity above.
    const sharedEnvelope = readSharedCursorModelsCacheEnvelope();
    const sharedEnvelopeMatchesThisResponse = Boolean(
        expectedIdentity
        && sharedEnvelope
        && executableIdentitiesMatch(sharedEnvelope.cursorExecutable, expectedIdentity.cursorExecutable)
        && (sharedEnvelope.cursorProfile ?? null) === (expectedIdentity.cursorProfile ?? null)
    );
    let liveDiscoveredBases: string[] = sharedEnvelopeMatchesThisResponse
        ? [...(sharedEnvelope?.liveDiscoveredFamilyBases ?? [])]
        : [];

    // Never spawn `agent --list-models` while an ACP session holds the CLI lock.
    if (!isAgentAcpTransportActive()) {
        try {
            const probe = await runCursorModelProbe();
            candidates.push(...(probe.availableModels ?? []));
            const probedBases = (probe.availableModels ?? [])
                // probe.availableModels are CLI --list-models slugs
                // (gpt-5.5-high), not ACP wire ids; cursorCliSkuBaseId
                // strips the effort/speed suffix, cursorModelBaseId does
                // not, so a family whose probe rows are all variant-suffixed
                // (no bare row) would otherwise never match its own SKUs.
                .map((entry) => cursorCliSkuBaseId(entry.modelId))
                .filter((base) => base.length > 0 && !wires.some((wire) => cursorModelBaseMatches(cursorModelBaseId(wire.modelId), base)));
            liveDiscoveredBases = [...new Set([...liveDiscoveredBases, ...probedBases])];
        } catch {
            // Keep partial candidates from shared cache.
        }
    }

    if (candidates.length === 0) {
        return { response, liveDiscoveredBases };
    }

    return {
        response: attachCliSkusToResponse(response, candidates, liveDiscoveredBases),
        liveDiscoveredBases
    };
}

export type ListCursorModelsResponse = CursorModelsResponse;

function responseHasParameterizedWireIds(response: ListCursorModelsResponse): boolean {
    // CLI `--list-models` returns bare/SKU slugs; only treat bracket wires as an ACP catalog.
    return (response.availableModels ?? []).some((model) => isCursorAcpWireModelId(model.modelId));
}

interface CacheEntry {
    expiresAt: number;
    response: ListCursorModelsResponse;
    capturedAt?: number;
    revision?: number;
    /**
     * Identity of the capture that produced `response`, tracked separately
     * from `capturedAt`/`revision` above: those two sync to the disk envelope
     * via rememberInMemoryCacheEnvelope and go stale (or stay unset) when a
     * best-effort write fails, while this field always reflects what is
     * actually sitting in `response` right now.
     */
    capture?: CursorCatalogCapture | null;
}

const CACHE_TTL_MS = 60_000;
/** Beyond this, a cached catalog is too old to reject a model id against. */
const CACHED_CATALOG_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const PROBE_TIMEOUT_MS = 30_000;
const cache: CacheEntry = {
    expiresAt: 0,
    response: { success: true, availableModels: [], currentModelId: null }
};
let inflight: Promise<ListCursorModelsResponse> | null = null;

export function parseCursorModelsOutput(output: string): {
    availableModels: CursorModelSummary[];
    currentModelId: string | null;
} {
    const availableModels: CursorModelSummary[] = [];
    let currentModelId: string | null = null;

    for (const rawLine of output.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line === 'Available models' || line.startsWith('Tip:')) {
            continue;
        }

        const separatorIndex = line.indexOf(' - ');
        if (separatorIndex <= 0) {
            continue;
        }

        const modelId = line.slice(0, separatorIndex).trim();
        const rawName = line.slice(separatorIndex + 3).trim();
        if (!modelId || !rawName) {
            continue;
        }

        const isCurrent = /\s*\(current\)\s*$/.test(rawName);
        const isDefault = /\s*\(default\)\s*$/.test(rawName);
        const name = rawName.replace(/\s*\((?:current|default)\)\s*$/, '').trim();
        availableModels.push(name && name !== modelId ? { modelId, name } : { modelId });

        if (isCurrent) {
            currentModelId = modelId;
        } else if (isDefault && currentModelId === null) {
            currentModelId = modelId;
        }
    }

    return { availableModels, currentModelId };
}

async function runCursorModelProbe(): Promise<ListCursorModelsResponse> {
    if (!tryAcquireAgentCliSpawnLeaseSync(resolveHapiHomeDir())) {
        throw new Error('Cursor ACP transport is active');
    }
    if (isAgentAcpTransportActive()) {
        releaseAgentCliSpawnLeaseSync();
        throw new Error('Cursor ACP transport is active');
    }

    let leaseReleased = false;
    const releaseLeaseOnce = (): void => {
        if (leaseReleased) {
            return;
        }
        leaseReleased = true;
        releaseAgentCliSpawnLeaseSync();
    };

    // SKU enrichment must not replace the identity captured for the model rows.
    captureCursorCatalogOriginIdentity({ replace: false });
    return await new Promise((resolve, reject) => {
        const launchCwd = getInvokedCwd();
        const launchCommand = resolveCursorLaunchCommand();
        if (!launchCommand) {
            releaseLeaseOnce();
            reject(new Error('Cursor CLI executable could not be resolved'));
            return;
        }
        let child: ReturnType<typeof spawn>;
        try {
            const trustedCwd = getCursorResolveCwd();
            const env = cursorSpawnEnv(launchCommand, absolutizeEnvPath(filterEnv({
                ...process.env,
                CURSOR_CONFIG_DIR: getCursorCatalogProfileDir()
            }), trustedCwd));
            child = spawn(launchCommand, ['--list-models'], {
                cwd: launchCwd,
                env,
                stdio: ['ignore', 'pipe', 'pipe'],
                windowsHide: process.platform === 'win32'
            });
        } catch (error) {
            releaseLeaseOnce();
            reject(error instanceof Error ? error : new Error(String(error)));
            return;
        }
        let stdout = '';
        let stderr = '';
        let settled = false;

        let timeoutError: Error | null = null;

        const finish = (handler: () => void): void => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timeout);
            releaseLeaseOnce();
            handler();
        };

        const timeout = setTimeout(() => {
            timeoutError = new Error('Cursor model discovery timed out');
            void killProcessByChildProcess(child, true);
        }, PROBE_TIMEOUT_MS);

        child.stdout?.on('data', (chunk) => {
            stdout += chunk.toString();
        });
        child.stderr?.on('data', (chunk) => {
            stderr += chunk.toString();
        });
        child.on('error', (error) => {
            finish(() => reject(error));
        });
        child.on('exit', (code) => {
            finish(() => {
                if (timeoutError) {
                    reject(timeoutError);
                    return;
                }
                if (code !== 0) {
                    reject(new Error(stderr.trim() || `agent --list-models exited with code ${code}`));
                    return;
                }

                resolve({
                    success: true,
                    ...parseCursorModelsOutput(stdout)
                });
            });
        });
    });
}

/**
 * Live sources (ACP snapshot or probe) stamp a new capture. Shared-cache reads
 * may persist SKU enrichment, but they must keep the original capture time and
 * executable identity — otherwise a leftover snapshot looks current again and
 * the spawn preflight can reject models added since that capture.
 */
function catalogSnapshotWasReplaced(
    source: { capturedAt?: number; revision?: number; response: ListCursorModelsResponse },
    current: { capturedAt?: number; revision?: number; response: ListCursorModelsResponse }
): boolean {
    if (
        typeof current.revision === 'number'
        && typeof source.revision === 'number'
        && current.revision !== source.revision
    ) {
        return current.revision > source.revision;
    }
    if (
        typeof current.capturedAt === 'number'
        && typeof source.capturedAt === 'number'
        && current.capturedAt !== source.capturedAt
    ) {
        return current.capturedAt > source.capturedAt;
    }
    if ((source.response.currentModelId ?? null) !== (current.response.currentModelId ?? null)) {
        return true;
    }
    const sourceIds = (source.response.availableModels ?? []).map((row) => row.modelId).join('\0');
    const currentIds = (current.response.availableModels ?? []).map((row) => row.modelId).join('\0');
    return sourceIds !== currentIds;
}

async function applyInMemoryCache(
    response: ListCursorModelsResponse,
    persist: 'live' | 'enrichment' = 'live',
    sourceEnvelope: ReturnType<typeof readSharedCursorModelsCacheEnvelope> = persist === 'enrichment'
        ? readSharedCursorModelsCacheEnvelope()
        : null,
    capture?: CursorCatalogCapture
): Promise<ListCursorModelsResponse> {
    const expectedIdentity = persist === 'enrichment'
        ? (sourceEnvelope
            ? { cursorExecutable: sourceEnvelope.cursorExecutable, cursorProfile: sourceEnvelope.cursorProfile }
            : null)
        : {
            cursorExecutable: capture?.cursorExecutable ?? getResolvedCursorExecutableIdentity(),
            cursorProfile: capture?.cursorProfile ?? getCursorCatalogProfileDir()
        };
    const { response: enriched, liveDiscoveredBases } = await enrichCursorModelsWithCliSkus(response, expectedIdentity);
    if ((enriched.availableModels?.length ?? 0) > 0) {
        if (persist === 'enrichment' && sourceEnvelope) {
            const current = readSharedCursorModelsCacheEnvelope();
            if (current && catalogSnapshotWasReplaced(sourceEnvelope, current)) {
                // A newer live snapshot landed while SKU enrichment was in flight.
                // Keep those rows and merge only the SKUs we discovered -- but
                // only when the replacement is still the SAME executable and
                // profile this probe ran under. A different profile sharing
                // this cache (another HAPI process, a different
                // CURSOR_CONFIG_DIR) replacing it mid-probe means `enriched`
                // describes a DIFFERENT install than `current` now does;
                // attributing this probe's discoveries to that replacement
                // would let a spawn under the OTHER profile pass preflight
                // for a family its own Cursor handshake would reject.
                const sourceMatchesReplacementIdentity = executableIdentitiesMatch(sourceEnvelope.cursorExecutable, current.cursorExecutable)
                    && (sourceEnvelope.cursorProfile ?? null) === (current.cursorProfile ?? null);
                const merged = attachCliSkusToResponse(
                    current.response,
                    sourceMatchesReplacementIdentity
                        ? mergeCliModelSkus(current.response.cliModelSkus ?? [], enriched.cliModelSkus ?? [])
                        : (current.response.cliModelSkus ?? []),
                    sourceMatchesReplacementIdentity ? liveDiscoveredBases : []
                );
                cache.expiresAt = Date.now() + CACHE_TTL_MS;
                cache.response = merged;
                cache.capture = typeof current.capturedAt === 'number'
                    ? { capturedAt: current.capturedAt, cursorExecutable: current.cursorExecutable ?? null, cursorProfile: current.cursorProfile ?? null }
                    : null;
                writeSharedCursorModelsCache(merged, {
                    preserveCapture: true,
                    expectedCapturedAt: current.capturedAt,
                    expectedRevision: current.revision ?? 0,
                    expectedAvailableModelIds: catalogAvailableModelIds(current.response),
                    extraFamilyBases: sourceMatchesReplacementIdentity ? liveDiscoveredBases : []
                });
                rememberInMemoryCacheEnvelope();
                return merged;
            }
        }
        cache.expiresAt = Date.now() + CACHE_TTL_MS;
        cache.response = enriched;
        cache.capture = persist === 'enrichment'
            ? (sourceEnvelope && typeof sourceEnvelope.capturedAt === 'number'
                ? { capturedAt: sourceEnvelope.capturedAt, cursorExecutable: sourceEnvelope.cursorExecutable ?? null, cursorProfile: sourceEnvelope.cursorProfile ?? null }
                : null)
            : (capture ?? null);
        writeSharedCursorModelsCache(
            enriched,
            persist === 'enrichment'
                ? {
                    preserveCapture: true,
                    expectedCapturedAt: sourceEnvelope?.capturedAt,
                    expectedRevision: sourceEnvelope ? (sourceEnvelope.revision ?? 0) : undefined,
                    expectedAvailableModelIds: sourceEnvelope
                        ? catalogAvailableModelIds(sourceEnvelope.response)
                        : undefined,
                    extraFamilyBases: liveDiscoveredBases
                }
                : (capture ? { capture, extraFamilyBases: liveDiscoveredBases } : { extraFamilyBases: liveDiscoveredBases })
        );
        rememberInMemoryCacheEnvelope();
    }
    return enriched;
}

function rememberInMemoryCacheEnvelope(): void {
    const envelope = readSharedCursorModelsCacheEnvelope();
    cache.capturedAt = envelope?.capturedAt;
    cache.revision = envelope?.revision;
}

function inMemoryCacheMatchesEnvelope(
    envelope: NonNullable<ReturnType<typeof readSharedCursorModelsCacheEnvelope>>
): boolean {
    if (typeof cache.revision === 'number' && cache.revision !== (envelope.revision ?? 0)) {
        return false;
    }
    if (
        typeof cache.capturedAt === 'number'
        && typeof envelope.capturedAt === 'number'
        && cache.capturedAt !== envelope.capturedAt
    ) {
        return false;
    }
    return catalogAvailableModelIds(cache.response) === catalogAvailableModelIds(envelope.response)
        && (cache.response.currentModelId ?? null) === (envelope.response.currentModelId ?? null);
}

function envelopeAgeMs(envelope: NonNullable<ReturnType<typeof readSharedCursorModelsCacheEnvelope>>): number | null {
    if (typeof envelope.capturedAt === 'number') {
        return Math.max(0, Date.now() - envelope.capturedAt);
    }
    return getSharedCursorModelsCacheAgeMs();
}

function isEnvelopeTrusted(
    envelope: NonNullable<ReturnType<typeof readSharedCursorModelsCacheEnvelope>>,
    cwd?: string
): boolean {
    const ageMs = envelopeAgeMs(envelope);
    if (ageMs === null || ageMs > CACHED_CATALOG_MAX_AGE_MS) {
        return false;
    }
    const recorded = envelope.cursorExecutable;
    if (
        !recorded
        || typeof recorded.path !== 'string'
        || typeof recorded.realPath !== 'string'
        || typeof recorded.mtimeMs !== 'number'
        || typeof recorded.size !== 'number'
        || typeof recorded.ino !== 'number'
    ) {
        // Unknown provenance cannot reject a model. The picker may still read
        // the file; spawn preflight stays dormant until a live capture lands.
        return false;
    }
    const profileCwd = cwd ? getCursorSessionChildCwd(cwd) : process.cwd();
    try {
        realpathSync(profileCwd);
    } catch {
        return false;
    }
    if (!envelope.cursorProfile || envelope.cursorProfile !== getCursorCatalogProfileDir({ cwd: profileCwd })) {
        return false;
    }
    const current = getResolvedCursorExecutableIdentity();
    if (!current) {
        return false;
    }
    return current.path === recorded.path
        && current.realPath === recorded.realPath
        && current.mtimeMs === recorded.mtimeMs
        && current.size === recorded.size
        && current.ino === recorded.ino;
}

/**
 * Mirrors isEnvelopeTrusted's age/identity/profile checks against the
 * capture that produced the in-memory cache rather than the disk envelope.
 * Runner discovery can succeed while the best-effort disk write that should
 * persist it fails; without this, getCachedCursorModelIds has no evidence at
 * all for that cycle and a model the runner already confirmed is available
 * still reaches the same late handshake failure preflight exists to avoid.
 */
/**
 * `captureCapturedAt` -- the capture's OWN `capturedAt` (always a definite
 * number), not the legacy `cache.capturedAt` bookkeeping field. That field
 * only gets set when this process's envelope-sync has actually succeeded at
 * least once (rememberInMemoryCacheEnvelope re-reads disk after every write
 * attempt); a process whose very first disk sync never landed would have it
 * stay `undefined` forever, silently disabling this staleness check for
 * exactly the case it exists to catch.
 */
function cacheSupersededByEnvelope(
    envelope: ReturnType<typeof readSharedCursorModelsCacheEnvelope>,
    captureCapturedAt: number
): boolean {
    if (!envelope) {
        return false;
    }
    if (typeof envelope.revision === 'number' && typeof cache.revision === 'number') {
        return envelope.revision > cache.revision;
    }
    if (typeof envelope.capturedAt === 'number') {
        return envelope.capturedAt > captureCapturedAt;
    }
    return false;
}

function isCaptureTrusted(capture: CursorCatalogCapture, cwd?: string): boolean {
    const ageMs = Math.max(0, Date.now() - capture.capturedAt);
    if (ageMs > CACHED_CATALOG_MAX_AGE_MS) {
        return false;
    }
    const recorded = capture.cursorExecutable;
    if (
        !recorded
        || typeof recorded.path !== 'string'
        || typeof recorded.realPath !== 'string'
        || typeof recorded.mtimeMs !== 'number'
        || typeof recorded.size !== 'number'
        || typeof recorded.ino !== 'number'
    ) {
        return false;
    }
    const profileCwd = cwd ? getCursorSessionChildCwd(cwd) : process.cwd();
    try {
        realpathSync(profileCwd);
    } catch {
        return false;
    }
    if (!capture.cursorProfile || capture.cursorProfile !== getCursorCatalogProfileDir({ cwd: profileCwd })) {
        return false;
    }
    const current = getResolvedCursorExecutableIdentity();
    if (!current) {
        return false;
    }
    return current.path === recorded.path
        && current.realPath === recorded.realPath
        && current.mtimeMs === recorded.mtimeMs
        && current.size === recorded.size
        && current.ino === recorded.ino;
}

function executableIdentitiesMatch(
    left: { path: string; realPath: string; mtimeMs: number; size: number; ino: number } | null | undefined,
    right: { path: string; realPath: string; mtimeMs: number; size: number; ino: number } | null | undefined
): boolean {
    return Boolean(
        left
        && right
        && left.path === right.path
        && left.realPath === right.realPath
        && left.mtimeMs === right.mtimeMs
        && left.size === right.size
        && left.ino === right.ino
    );
}

function snapshotResponse(acp: CursorModelsSnapshot): ListCursorModelsResponse {
    return {
        success: true,
        availableModels: acp.availableModels,
        currentModelId: acp.currentModelId,
        ...(acp.parameterized ? { parameterized: true } : {})
    };
}

function catalogCaptureFromAcpSnapshot(acp: CursorModelsSnapshot): CursorCatalogCapture | undefined {
    if (!acp.cursorExecutable || typeof acp.capturedAt !== 'number') {
        return undefined;
    }
    return {
        capturedAt: acp.capturedAt,
        cursorExecutable: acp.cursorExecutable,
        cursorProfile: getCursorCatalogProfileDir()
    };
}

function snapshotMatchesCurrentExecutable(acp: CursorModelsSnapshot): boolean {
    if (!acp.cursorExecutable) {
        return true;
    }
    return executableIdentitiesMatch(acp.cursorExecutable, getResolvedCursorExecutableIdentity());
}

function snapshotCanPublishLive(acp: CursorModelsSnapshot): boolean {
    if (!snapshotMatchesCurrentExecutable(acp)) {
        return false;
    }
    // Unstamped snapshots are live only while the producing ACP transport is
    // still registered. After relaunch recaptures identity, leftover rows must
    // not be written as a fresh capture.
    return Boolean(acp.cursorExecutable) || isAgentAcpTransportActive();
}

/** ACP session snapshot (Zed-style); falls back to seeded / on-disk cache from the last live session. */
async function listCursorModelsWhileAcpActive(): Promise<ListCursorModelsResponse> {
    const acp = getCursorAcpModelsSnapshot();
    if (acp && acp.availableModels.length > 0 && snapshotMatchesCurrentExecutable(acp)) {
        return applyInMemoryCache(snapshotResponse(acp), 'live', null, catalogCaptureFromAcpSnapshot(acp));
    }
    // Session child writes the on-disk cache; prefer it over this process's in-memory entry.
    const sharedEnvelope = readSharedCursorModelsCacheEnvelope();
    if (sharedEnvelope) {
        return applyInMemoryCache(sharedEnvelope.response, 'enrichment', sharedEnvelope);
    }
    if (cache.expiresAt > Date.now() && (cache.response.availableModels?.length ?? 0) > 0) {
        const shared = readSharedCursorModelsCache();
        const cachedSkus = mergeCliModelSkus(
            cache.response.cliModelSkus ?? [],
            shared?.cliModelSkus ?? []
        );
        return attachCliSkusToResponse(cache.response, cachedSkus);
    }
    return { success: true, availableModels: [], currentModelId: null };
}

export async function listCursorModels(): Promise<ListCursorModelsResponse> {
    if (isAgentAcpTransportActive()) {
        return listCursorModelsWhileAcpActive();
    }

    const acp = getCursorAcpModelsSnapshot();
    if (acp && acp.availableModels.length > 0 && snapshotCanPublishLive(acp)) {
        return applyInMemoryCache(snapshotResponse(acp), 'live', null, catalogCaptureFromAcpSnapshot(acp));
    }

    const sharedEnvelope = readSharedCursorModelsCacheEnvelope();
    const envelopeTrusted = Boolean(sharedEnvelope && isEnvelopeTrusted(sharedEnvelope));
    const currentIdentity = getResolvedCursorExecutableIdentity();

    // Spawn rejection still requires a verified executable. The picker may
    // reuse a just-discovered catalog when the launcher payload cannot be
    // fingerprinted, otherwise every New Session request would re-probe.
    if (
        !currentIdentity
        && cache.expiresAt > Date.now()
        && (cache.response.availableModels?.length ?? 0) > 0
    ) {
        return cache.response;
    }
    if (
        !currentIdentity
        && sharedEnvelope
        && (envelopeAgeMs(sharedEnvelope) ?? Number.POSITIVE_INFINITY) <= CACHE_TTL_MS
        && (sharedEnvelope.response.availableModels?.length ?? 0) > 0
    ) {
        cache.expiresAt = Date.now() + CACHE_TTL_MS;
        cache.response = sharedEnvelope.response;
        cache.capturedAt = sharedEnvelope.capturedAt;
        cache.revision = sharedEnvelope.revision;
        return sharedEnvelope.response;
    }

    if (
        envelopeTrusted
        && sharedEnvelope
        && cache.expiresAt > Date.now()
        && (cache.response.availableModels?.length ?? 0) > 0
    ) {
        if (!inMemoryCacheMatchesEnvelope(sharedEnvelope)) {
            return applyInMemoryCache(sharedEnvelope.response, 'enrichment', sharedEnvelope);
        }
        // A warm picker request still runs the enrichment probe below (ACP
        // is not active on this branch) and can discover a new family -- go
        // through the same capture-preserving write applyInMemoryCache does
        // for the cold path, so an immediate spawn sees it too. Returning
        // enrichCursorModelsWithCliSkus's bare response here handed the
        // discovery to this one caller and let it evaporate everywhere else.
        return applyInMemoryCache(cache.response, 'enrichment', sharedEnvelope);
    }

    if (sharedEnvelope && envelopeTrusted) {
        return applyInMemoryCache(sharedEnvelope.response, 'enrichment', sharedEnvelope);
    }

    if (inflight) {
        return inflight;
    }

    inflight = (async () => {
        try {
            captureCursorCatalogOriginIdentity({ cwd: getInvokedCwd() });
            // Hold the producing capture before any await. A local-to-remote
            // handoff can recapture the process-wide origin while the probe
            // is still finishing.
            const capture = snapshotLiveCatalogCapture();
            const acpResponse = await runCursorAcpModelProbe();
            if (cursorProbeResponseHasWireCatalog(acpResponse)) {
                // `return promise` lets `finally` clear inflight while SKU
                // enrichment is still running, so a second picker can recapture.
                return await applyInMemoryCache(acpResponse, 'live', null, capture);
            }

            let probeResponse: ListCursorModelsResponse | null = null;
            if (!isAgentAcpTransportActive()) {
                probeResponse = await runCursorModelProbe();
                // Never promote CLI `--list-models` slug catalogs into the ACP wire cache.
                if (responseHasParameterizedWireIds(probeResponse)) {
                    return await applyInMemoryCache(probeResponse, 'live', null, capture);
                }
            }

            // CLI `--list-models` returns slug ids without bracket params; never cache
            // those for the web picker (New Session would show only Default + current slug).
            // A readable untrusted cache is still better picker evidence than an empty list.
            if (sharedEnvelope) {
                return sharedEnvelope.response;
            }
            if (acpResponse.success) {
                return acpResponse;
            }
            if (probeResponse?.success) {
                return { success: true, availableModels: [], currentModelId: null };
            }
            return probeResponse ?? acpResponse;
        } catch (error) {
            if (sharedEnvelope) {
                return sharedEnvelope.response;
            }
            return {
                success: false,
                error: getErrorMessage(error, 'Failed to discover Cursor models')
            };
        } finally {
            inflight = null;
        }
    })();

    return inflight;
}

/**
 * Catalog ids from whatever is already cached (ACP snapshot, in-process cache,
 * on-disk shared cache). Never probes: the spawn preflight must not block on
 * `agent --list-models`, which can take 30s and contends with the ACP spawn
 * lease. Returns [] when nothing usable is cached, which callers must read as
 * "unknown catalog", not "no models".
 */
export function getCachedCursorModelIds(cwd?: string): string[] {
    const sources: (readonly CursorModelSummary[] | undefined)[] = [];
    const acpSnapshot = getCursorAcpModelsSnapshot();
    // Live ACP session snapshot — current by construction when it still matches
    // the executable that produced it. A leftover snapshot from a replaced
    // backend must not reject models the new binary supports.
    if (acpSnapshot && snapshotMatchesCurrentExecutable(acpSnapshot)) {
        sources.push(acpSnapshot.availableModels);
    }

    // Capture time dates both the in-memory entry and the file. Past the age
    // bound, or when the resolved Cursor executable no longer matches the
    // identity recorded at capture, both are dropped: a catalog that predates
    // a Cursor upgrade would reject an id that is now valid.
    const envelope = readSharedCursorModelsCacheEnvelope();
    if (envelope && isEnvelopeTrusted(envelope, cwd)) {
        // In-memory rows can belong to an earlier capture. Once a fresh disk
        // catalog is trusted, only that snapshot may reject or allow a spawn.
        sources.push(envelope.response.availableModels, envelope.response.cliModelSkus);
    }
    // Independent of the disk envelope's own trust, not an else: a trusted
    // disk envelope can still be STALE relative to this process's own more
    // recent discovery -- e.g. an enrichment write that confirmed a new
    // family failed to persist, so the disk envelope (same identity, just
    // older) still passes its own trust checks while never having seen the
    // family this process already confirmed. This only ever adds ids, so a
    // disk source that is also trusted is unaffected by unioning this in --
    // UNLESS a disk write this process never saw has since superseded what
    // cache last synced to (rememberInMemoryCacheEnvelope re-reads disk
    // after every write attempt, success or failure, so cache.revision only
    // tracks "the disk state as of this process's last write", not "the
    // current disk state"). Without this check, a directly-written fresh
    // catalog that dropped a retired family would not actually drop it: the
    // stale in-memory rows would keep getting unioned back in forever.
    if (
        cache.capture
        && isCaptureTrusted(cache.capture, cwd)
        && !cacheSupersededByEnvelope(envelope, cache.capture.capturedAt)
    ) {
        sources.push(cache.response.availableModels, cache.response.cliModelSkus);
    }

    const ids = new Set<string>();
    for (const source of sources) {
        for (const entry of source ?? []) {
            const modelId = typeof entry?.modelId === 'string' ? entry.modelId.trim() : '';
            if (modelId) ids.add(modelId);
        }
    }
    return [...ids];
}

function catalogAvailableModelIds(response: ListCursorModelsResponse): string {
    return (response.availableModels ?? []).map((row) => row.modelId).join('\0');
}

export function seedCursorModelsCache(
    response: ListCursorModelsResponse,
    capture?: CursorCatalogCapture,
    extraFamilyBases: readonly string[] = []
): void {
    if ((response.availableModels?.length ?? 0) > 0) {
        writeSharedCursorModelsCache(response, capture ? { capture, extraFamilyBases } : { extraFamilyBases });
    }
    const sourceEnvelope = readSharedCursorModelsCacheEnvelope();
    // An older session's live write is skipped when a newer capture is already
    // on disk. SKU follow-up must enrich that surviving snapshot, not republish
    // the skipped rows under the newer capture metadata. Matching model ids are
    // not enough: the surviving envelope can still carry a different current model.
    const enrichResponse = sourceEnvelope?.response ?? response;
    void applyInMemoryCache(enrichResponse, 'enrichment', sourceEnvelope);
}

export function _resetCursorModelsCacheForTests(): void {
    cache.expiresAt = 0;
    cache.response = { success: true, availableModels: [], currentModelId: null };
    cache.capturedAt = undefined;
    cache.revision = undefined;
    cache.capture = undefined;
    inflight = null;
    _resetSharedCursorModelsCacheForTests();
}
