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
    currentCursorSelector,
    currentResolvedCursorPath,
    getCursorCatalogProfileDir,
    getResolvedCursorExecutableIdentity,
    getSharedCursorModelsCacheAgeMs,
    readSharedCursorModelsCacheEnvelope,
    resolvedPathsCompatible,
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
    // SKU is dropped by filterCliSkusForWireBases below and stays absent from
    // the picker's own cliModelSkus list until the ACP catalog happens to
    // refresh or expire, even though the probe just confirmed it is
    // available right now.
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
     * -- the picker would show it for THIS call (in-memory, right now), but
     * a later read of the persisted envelope -- another process sharing this
     * cache file, or this one after a restart -- would not, since the write
     * never recorded the family as confirmed.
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
    expectedIdentity: { cursorExecutable: CursorExecutableIdentity | null; cursorProfile: string | null; cursorSelector?: string | null; resolvedPath?: string | null } | null
): Promise<EnrichedCliSkusResult> {
    const wires = (response.availableModels ?? []).filter((entry) => isCursorAcpCatalogModelId(entry.modelId));
    if (wires.length === 0) {
        return { response, liveDiscoveredBases: [] };
    }

    const candidates: CursorModelSummary[] = [];

    // A family the live probe discovers below that the ACP snapshot's own
    // `wires` does not have yet (Cursor added it after capture) is still
    // positive evidence from the same resolved executable, not a stale
    // source -- unlike the shared disk cache below, which can belong to a
    // DIFFERENT Cursor profile sharing this cache file.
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
        && executableIdentitiesMatch(
            sharedEnvelope.cursorExecutable,
            expectedIdentity.cursorExecutable,
            sharedEnvelope.cursorSelector,
            expectedIdentity.cursorSelector,
            sharedEnvelope.resolvedPath,
            expectedIdentity.resolvedPath
        )
        && (sharedEnvelope.cursorProfile ?? null) === (expectedIdentity.cursorProfile ?? null)
    );
    // Gated by the SAME identity check as liveDiscoveredBases below -- a
    // different profile'''s cliModelSkus describe ITS confirmed variants, not
    // necessarily this response'''s. Without this, a variant only valid for
    // the other install could ride in under a family base this response
    // legitimately shares with it (same base, different capability set).
    if (sharedEnvelopeMatchesThisResponse && sharedEnvelope?.response.cliModelSkus?.length) {
        candidates.push(...sharedEnvelope.response.cliModelSkus);
    }
    let liveDiscoveredBases: string[] = sharedEnvelopeMatchesThisResponse
        ? [...(sharedEnvelope?.liveDiscoveredFamilyBases ?? [])]
        : [];

    // Never spawn `agent --list-models` while an ACP session holds the CLI lock.
    if (!isAgentAcpTransportActive()) {
        try {
            const probe = await runCursorModelProbe(expectedIdentity);
            candidates.push(...(probe.availableModels ?? []));
            const probedBases = (probe.availableModels ?? [])
                // probe.availableModels are CLI --list-models slugs
                // (gpt-5.5-high), not ACP wire ids; cursorCliSkuBaseId
                // strips the effort/speed suffix, cursorModelBaseId does
                // not, so a family whose probe rows are all variant-suffixed
                // (no bare row) would otherwise never match its own SKUs.
                //
                // Recorded even when `wires` ALREADY has this family (not
                // just when it's CLI-only): a family both sources confirm
                // today can still be dropped from a LATER ACP reseed while
                // CLI probing is blocked, and without a liveDiscoveredBases
                // entry recorded from THIS confirmation, that later reseed
                // has no persisted evidence the CLI ever saw it -- the exact
                // #3107 retention gap this value exists to close, just
                // reached from a family that happened to start dual-
                // confirmed instead of CLI-only.
                .map((entry) => cursorCliSkuBaseId(entry.modelId))
                .filter((base) => base.length > 0);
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

/**
 * cwd, when supplied, is a client-selected workspace (e.g. New Session's
 * target directory), not necessarily the runner's own invoked cwd -- the
 * machine-scoped handler validates it against the workspace path policy
 * before trusting it (see registerCursorModelHandlers).
 */
export interface ListCursorModelsRequest {
    cwd?: string;
}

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
     * Family bases this cycle (or a prior one, carried forward) confirmed
     * live, alongside cache.response -- without storing this, a later
     * re-filter of the SAME warm response (e.g. the ACP-active fallback,
     * which must re-attach cliModelSkus against whatever cache.response's
     * own availableModels currently show) has no record that a CLI-only
     * family was already confirmed, and silently drops it again even
     * though nothing proved it wrong since cache.response was built.
     */
    liveDiscoveredFamilyBases?: readonly string[];
    /**
     * Selector + resolved launcher path ambient when this entry's response
     * was captured. cache is already keyed by profile (getCacheEntry), so
     * this does not need to repeat a profile check -- it exists for the
     * executable-unverifiable case, where the fingerprint alone cannot tell
     * two different opaque installs sharing one profile apart. The shared
     * disk envelope is not a reliable stand-in for what THIS entry was
     * produced under: it can belong to a different profile, be stale, or
     * not exist at all, so this is stamped directly alongside
     * cache.response rather than re-derived from disk at read time.
     */
    cursorSelector?: string | null;
    resolvedPath?: string | null;
    /**
     * Fingerprint ambient when this entry's response was captured. An
     * in-place upgrade of a verifiable executable leaves cursorSelector and
     * resolvedPath unchanged (same path, same override), so without this
     * cacheEntryMatchesAmbientIdentity could not tell the upgrade happened
     * and would keep serving the pre-upgrade warm entry until it expires.
     */
    cursorExecutable?: CursorExecutableIdentity | null;
}

const CACHE_TTL_MS = 60_000;
/** Beyond this, a cached catalog is too old to reject a model id against. */
const CACHED_CATALOG_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const PROBE_TIMEOUT_MS = 30_000;
// Keyed by Cursor profile, same reason as inflightByProfile below: once two
// different profiles' cold-discovery cycles can genuinely run concurrently
// in this process, a single shared in-memory entry lets one profile's catalog
// silently overwrite and be read back as another profile's -- a cross-profile
// leak through the warm cache, not just the disk envelope the rest of this
// file already guards.
const cacheByProfile = new Map<string, CacheEntry>();

function getCacheEntry(profile: string): CacheEntry {
    let entry = cacheByProfile.get(profile);
    if (!entry) {
        entry = { expiresAt: 0, response: { success: true, availableModels: [], currentModelId: null } };
        cacheByProfile.set(profile, entry);
    }
    return entry;
}

// Keyed by resolved Cursor profile so a concurrent cold-discovery request for
// a DIFFERENT profile cannot join another profile's in-flight cycle. Entries
// are removed on settle (see the `finally` in listCursorModels), so this
// cannot grow unbounded.
const inflightByProfile = new Map<string, Promise<ListCursorModelsResponse>>();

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

async function runCursorModelProbe(
    expectedIdentity?: { cursorExecutable: CursorExecutableIdentity | null; cursorProfile: string | null; cursorSelector?: string | null; resolvedPath?: string | null } | null
): Promise<ListCursorModelsResponse> {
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

    const launchCwd = getInvokedCwd();
    // SKU enrichment must not replace the identity captured for the model
    // rows -- keyed under the SAME invokedCwd-aware profile launchCwd below
    // resolves under, or this seeds catalogOriginByProfile for a profile
    // this call never actually touches.
    captureCursorCatalogOriginIdentity({ replace: false, cwd: launchCwd });
    return await new Promise((resolve, reject) => {
        const launchCommand = resolveCursorLaunchCommand();
        if (!launchCommand) {
            releaseLeaseOnce();
            reject(new Error('Cursor CLI executable could not be resolved'));
            return;
        }
        if (expectedIdentity) {
            // expectedIdentity can describe a PAST capture (enrichment's
            // sourceEnvelope may have been written long before this cycle,
            // by a different process entirely) or this cycle's own 'live'
            // capture -- either way, whatever actually resolves RIGHT NOW
            // (ambient PATH / HAPI_CURSOR_PATH, re-read on every call) must
            // still be the SAME install, or the probe about to run would
            // attribute a DIFFERENT executable's results to the identity
            // this enrichment cycle claims to be enriching. Reject before
            // spawning rather than trust results that cannot be attributed.
            //
            // cursorProfile is deliberately NOT re-checked here, unlike
            // executable/selector: there is no single live-ambient value to
            // re-read it against. The live ('cold') path's cursorProfile IS
            // requestedProfile -- a local value this cycle computed once and
            // passed straight through, not reread from shared state, so it
            // cannot drift in this gap the way ambient PATH/HAPI_CURSOR_PATH
            // can. The enrichment path's cursorProfile comes from
            // sourceEnvelope -- whether THAT envelope is one this response
            // should trust at all is decided upstream (isEnvelopeTrusted /
            // sharedEnvelopeMatchesThisResponse), before expectedIdentity is
            // even built; this check's job is only "has the executable
            // identity we are about to attribute this spawn to changed",
            // not "was the source we got cursorProfile from trustworthy".
            if (
                !executableIdentitiesMatch(
                    getResolvedCursorExecutableIdentity(),
                    expectedIdentity.cursorExecutable,
                    currentCursorSelector(),
                    expectedIdentity.cursorSelector,
                    currentResolvedCursorPath(),
                    expectedIdentity.resolvedPath
                )
            ) {
                releaseLeaseOnce();
                reject(new Error('Cursor executable identity changed before the CLI probe could run'));
                return;
            }
        }
        let child: ReturnType<typeof spawn>;
        try {
            const trustedCwd = getCursorResolveCwd();
            // expectedIdentity's profile, when the caller has one pinned, is
            // used instead of resolving ambiently here -- this spawn can
            // happen after an await (the lease acquire above), and ambient
            // CURSOR_CONFIG_DIR resolution is process-wide state a
            // concurrent request for a DIFFERENT profile can now genuinely
            // mutate in that gap (inflightByProfile lets two profiles'
            // cycles run at once). Pinning to the identity THIS call
            // believes it's enriching closes that TOCTOU window.
            const env = cursorSpawnEnv(launchCommand, absolutizeEnvPath(filterEnv({
                ...process.env,
                CURSOR_CONFIG_DIR: expectedIdentity?.cursorProfile ?? getCursorCatalogProfileDir()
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
 * executable identity — otherwise a leftover snapshot looks current again, and
 * the picker is served that stale snapshot's availableModels/currentModelId
 * (missing a model Cursor added since, or still offering one it retired)
 * instead of whatever `current` on disk actually replaced it with.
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
            ? { cursorExecutable: sourceEnvelope.cursorExecutable, cursorProfile: sourceEnvelope.cursorProfile, cursorSelector: sourceEnvelope.cursorSelector, resolvedPath: sourceEnvelope.resolvedPath }
            // No surviving disk envelope to enrich (seedCursorModelsCache's
            // own write did not land, or belongs to a different identity) --
            // capture, when the caller has one, is still this call's own
            // correctly-resolved identity and must be used instead of
            // falling through to ambient resolution below.
            : (capture
                ? { cursorExecutable: capture.cursorExecutable, cursorProfile: capture.cursorProfile, cursorSelector: capture.cursorSelector, resolvedPath: capture.resolvedPath }
                : null))
        : (capture
            // capture is a unit: a genuinely null cursorExecutable/cursorSelector
            // INSIDE a supplied capture means "this capture's own identity is
            // unverifiable", and must be preserved as null, not treated as
            // absent and replaced by a fresh ambient resolve (?? treats null
            // the same as undefined, which is exactly the bug here -- a
            // capture from an opaque launcher silently adopts whatever
            // resolves right now across the intervening await, and the
            // TOCTOU check below ends up comparing that fresh resolve
            // against itself: self-agreeing, unable to ever fail). Only
            // fall through to ambient resolution when no capture object was
            // supplied at all.
            ? { cursorExecutable: capture.cursorExecutable, cursorProfile: capture.cursorProfile, cursorSelector: capture.cursorSelector, resolvedPath: capture.resolvedPath }
            : {
                cursorExecutable: getResolvedCursorExecutableIdentity(),
                cursorProfile: getCursorCatalogProfileDir(),
                cursorSelector: currentCursorSelector(),
                resolvedPath: currentResolvedCursorPath()
            });
    // Same profile this call's own identity resolution above already settled
    // on -- reused rather than re-resolved, so the cache entry this write
    // lands in always agrees with the identity gate that just ran.
    const profile = expectedIdentity?.cursorProfile ?? getCursorCatalogProfileDir();
    const cache = getCacheEntry(profile);
    const { response: enriched, liveDiscoveredBases } = await enrichCursorModelsWithCliSkus(response, expectedIdentity);
    if ((enriched.availableModels?.length ?? 0) > 0) {
        if (persist === 'enrichment' && sourceEnvelope) {
            const current = readSharedCursorModelsCacheEnvelope();
            // A newer live snapshot landed while SKU enrichment was in flight.
            // Keep those rows and merge in only the SKUs we discovered -- but
            // ONLY when the replacement is still the SAME executable and
            // profile this probe ran under. A different profile sharing this
            // cache (another HAPI process, a different CURSOR_CONFIG_DIR)
            // replacing it mid-probe is not a newer snapshot of OUR work to
            // adopt -- it is an interloper. Treating its base response
            // (availableModels, currentModelId), not just its SKUs, as this
            // cycle's authoritative result would hand a foreign profile's
            // catalog back to this caller and cache it under this caller's
            // own profile slot. So this branch requires identity to match
            // before touching `current` at all; on mismatch, control falls
            // through to the normal path below, which persists and returns
            // `enriched` under THIS call's own identity -- the write there
            // expects `sourceEnvelope`'s own revision/capturedAt, which the
            // interloper's envelope won't match, so it is safely skipped
            // (the interloper's envelope is left untouched; the next cycle
            // retries) while this caller still gets back and caches its own
            // correct enrichment.
            if (
                current
                && catalogSnapshotWasReplaced(sourceEnvelope, current)
                && executableIdentitiesMatch(
                    sourceEnvelope.cursorExecutable,
                    current.cursorExecutable,
                    sourceEnvelope.cursorSelector,
                    current.cursorSelector,
                    sourceEnvelope.resolvedPath,
                    current.resolvedPath
                )
                && (sourceEnvelope.cursorProfile ?? null) === (current.cursorProfile ?? null)
            ) {
                // `current` is confirmed the SAME identity (checked above),
                // so its own already-persisted liveDiscoveredFamilyBases are
                // valid evidence too, not just what THIS cycle's own probe
                // discovered -- a family current already confirmed (an
                // earlier cycle's own discovery) but that this cycle's own
                // probe didn't re-find (or never ran, e.g. ACP active) must
                // not get silently dropped just because this merge only
                // looked at `liveDiscoveredBases`.
                const mergedFamilyBases = [...new Set([...liveDiscoveredBases, ...(current.liveDiscoveredFamilyBases ?? [])])];
                const merged = attachCliSkusToResponse(
                    current.response,
                    mergeCliModelSkus(current.response.cliModelSkus ?? [], enriched.cliModelSkus ?? []),
                    mergedFamilyBases
                );
                cache.expiresAt = Date.now() + CACHE_TTL_MS;
                cache.response = merged;
                cache.liveDiscoveredFamilyBases = mergedFamilyBases;
                cache.cursorSelector = current.cursorSelector ?? null;
                cache.resolvedPath = current.resolvedPath ?? null;
                cache.cursorExecutable = current.cursorExecutable ?? null;
                writeSharedCursorModelsCache(merged, {
                    preserveCapture: true,
                    expectedCapturedAt: current.capturedAt,
                    expectedRevision: current.revision ?? 0,
                    expectedAvailableModelIds: catalogAvailableModelIds(current.response),
                    extraFamilyBases: mergedFamilyBases
                });
                // preserveCapture persists UNDER current's own identity, not
                // sourceEnvelope's (expectedIdentity, in scope below, is
                // built from sourceEnvelope) -- the two differ by
                // construction in this branch.
                rememberInMemoryCacheEnvelope(profile, {
                    cursorExecutable: current.cursorExecutable,
                    cursorProfile: current.cursorProfile,
                    cursorSelector: current.cursorSelector,
                    resolvedPath: current.resolvedPath
                });
                return merged;
            }
        }
        cache.expiresAt = Date.now() + CACHE_TTL_MS;
        cache.response = enriched;
        cache.liveDiscoveredFamilyBases = liveDiscoveredBases;
        cache.cursorSelector = expectedIdentity?.cursorSelector ?? null;
        cache.resolvedPath = expectedIdentity?.resolvedPath ?? null;
        cache.cursorExecutable = expectedIdentity?.cursorExecutable ?? null;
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
        rememberInMemoryCacheEnvelope(profile, expectedIdentity);
    }
    return enriched;
}

function rememberInMemoryCacheEnvelope(
    profile: string,
    expectedIdentity: { cursorExecutable: CursorExecutableIdentity | null; cursorProfile: string | null; cursorSelector?: string | null; resolvedPath?: string | null } | null
): void {
    const cache = getCacheEntry(profile);
    const envelope = readSharedCursorModelsCacheEnvelope();
    // The write just above is best-effort and can silently no-op (a CAS
    // mismatch, an interloper winning the race, the preserveCapture
    // vacuous-pass guard) -- a fresh disk read right after is NOT proof
    // THIS write is what landed. On an IDENTITY mismatch (a different
    // install's envelope), this guard declines entirely -- see below.
    //
    // But identity matching is not sufficient on its own: the SAME install
    // can legitimately publish a newer catalog (same executable+profile)
    // that wins the CAS race against THIS cycle's own rejected enrichment
    // write. The envelope read here then reflects that winning publication
    // (right revision/capturedAt), while `cache.response` still holds this
    // cycle's own stale attempt -- stamping only capturedAt/revision/
    // liveDiscoveredFamilyBases from `envelope` without ALSO adopting
    // envelope.response would leave cache.response and cache.revision
    // permanently out of sync: inMemoryCacheMatchesEnvelope only compares
    // wire ids + currentModelId, so two publications that happen to share
    // both (e.g. same models, only `parameterized` differs) would read as
    // "already in sync" forever after, serving the stale response under the
    // winning publication's own metadata on every later warm request.
    // Adopting envelope.response here is safe even when THIS write DID
    // land (envelope.response is then identical to what was just set).
    //
    // UNTESTED (the identity-MISMATCH branch only): reaching that specific
    // branch requires a second installation to win a write race at the
    // exact moment of THIS write's own rename -- not reliably reproducible
    // without either a flaky test or exporting internals purely for
    // inspection. Accepted without a dedicated test because its failure
    // direction is conservative: on mismatch this leaves cache.capturedAt/
    // revision/response at their old values rather than guessing, which
    // only costs an extra re-validation on the next read
    // (inMemoryCacheMatchesEnvelope sees a stale revision and returns
    // false). A guard whose failure mode were "silently trust the
    // interloper" would need one; this one's failure mode is "do more
    // work", which the existing suite already exercises as a passing path.
    if (
        !envelope
        || !expectedIdentity
        || !executableIdentitiesMatch(
            envelope.cursorExecutable,
            expectedIdentity.cursorExecutable,
            envelope.cursorSelector,
            expectedIdentity.cursorSelector,
            envelope.resolvedPath,
            expectedIdentity.resolvedPath
        )
        || (envelope.cursorProfile ?? null) !== (expectedIdentity.cursorProfile ?? null)
    ) {
        return;
    }
    cache.capturedAt = envelope.capturedAt;
    cache.revision = envelope.revision;
    cache.liveDiscoveredFamilyBases = envelope.liveDiscoveredFamilyBases;
    // KNOWN GAP (tiann/hapi#3133, declined on #1753): adopting envelope
    // wholesale is correct when THIS cycle's own write is what landed (the
    // common case -- envelope is then identical to what was just set), but
    // when a DIFFERENT publication from the SAME install won the race and
    // this write was rejected, it silently discards whatever family/SKU
    // THIS cycle's own probe just discovered in favor of the winner's
    // content. The merge-on-replace branch above in applyInMemoryCache
    // already merges in that exact situation for an EARLIER version of this
    // race (caught at its own `current` read); this is the narrower window
    // between that read and this write's own internal CAS re-check.
    cache.response = envelope.response;
    cache.cursorSelector = envelope.cursorSelector ?? null;
    cache.resolvedPath = envelope.resolvedPath ?? null;
    cache.cursorExecutable = envelope.cursorExecutable ?? null;
}

function inMemoryCacheMatchesEnvelope(
    envelope: NonNullable<ReturnType<typeof readSharedCursorModelsCacheEnvelope>>
): boolean {
    const cache = getCacheEntry(envelope.cursorProfile ?? getCursorCatalogProfileDir());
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
    cwd: string = getInvokedCwd()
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
        // An executable this process cannot fingerprint cannot be confirmed
        // STILL the same install that wrote this envelope -- a silent
        // in-place upgrade of an opaque launcher wrapper is exactly the kind
        // of change this check cannot detect (see the KNOWN GAP on
        // tiann/hapi#3118). Rather than extend 24h CACHED_CATALOG_MAX_AGE_MS
        // trust to an identity we cannot verify, this falls back to the
        // narrower profile+selector+CACHE_TTL_MS (60s) branch above this
        // function's only caller -- less certainty earns less trust, not
        // the same trust on a shorter clock by coincidence.
        return false;
    }
    // cwd is passed straight into getCursorCatalogProfileDir, no wrapper --
    // the established convention everywhere else in this file is the
    // caller's own invokedCwd-aware value passed through directly.
    try {
        realpathSync(cwd);
    } catch {
        return false;
    }
    if (!envelope.cursorProfile || envelope.cursorProfile !== getCursorCatalogProfileDir({ cwd })) {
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

// DUPLICATE: mirrors cursorExecutableIdentityEqual in
// cli/src/modules/common/cursorModelsSharedCache.ts. Two copies, not one
// shared function -- keep both in sync if either changes; not deduplicated
// now to avoid import churn while Code review is engaged on this PR for the
// first time.
// KNOWN GAP (tiann/hapi#3116, declined on #1753): the two copies are not
// deduplicated into one shared function; dedup tracked separately.
function executableIdentitiesMatch(
    left: { path: string; realPath: string; mtimeMs: number; size: number; ino: number } | null | undefined,
    right: { path: string; realPath: string; mtimeMs: number; size: number; ino: number } | null | undefined,
    selectorLeft: string | null | undefined,
    selectorRight: string | null | undefined,
    resolvedPathLeft: string | null | undefined,
    resolvedPathRight: string | null | undefined
): boolean {
    if (!left && !right) {
        // Neither side's executable identity could be fingerprinted -- a
        // legitimate, supported state for some launcher wrapper shapes, not
        // an error. Every caller of this function also separately requires
        // the resolved Cursor profile directory to match before trusting
        // the result -- but profile alone is NOT a reliable discriminator
        // between two different unverifiable installs sharing one profile,
        // so this also requires the selected launcher override AND the
        // resolved launcher path to match (see currentCursorSelector and
        // currentResolvedCursorPath in cursorModelsSharedCache.ts). That
        // closes the case where an operator explicitly points
        // HAPI_CURSOR_PATH at a different install, and the case where PATH
        // itself resolves to a DIFFERENT opaque wrapper location with no
        // override at all. It does NOT close a SILENT in-place upgrade of
        // the SAME wrapper path with no override change and no PATH change:
        // resolveCursorIdentityTarget marks a launcher opaque specifically
        // when it is a stable wrapper that can dispatch to a
        // separately-updated payload, so the wrapper (hence this resolved
        // path, hence the override pointing at it) does not change across
        // exactly that upgrade -- the two are the SAME path by construction.
        // KNOWN GAP (tiann/hapi#3118, declined on #1753): after a SILENT
        // in-place upgrade of an unfingerprintable launcher at an UNCHANGED
        // path (no operator override change, no PATH change), a stale
        // liveDiscoveredFamilyBases entry may be served until the next full
        // probe; a model the new version dropped can reach preflight and
        // fail at the Cursor handshake instead of being rejected early.
        return (selectorLeft ?? null) === (selectorRight ?? null)
            && resolvedPathsCompatible(resolvedPathLeft, resolvedPathRight);
    }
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

/**
 * Whether a disk envelope's profile+selector+resolvedPath still match the
 * caller's own identity right now. Used specifically where the executable
 * fingerprint itself is unverifiable (no `executableIdentitiesMatch` operand
 * to compare): profile alone is not sufficient, because an operator can
 * explicitly point HAPI_CURSOR_PATH at a different install while BOTH remain
 * unverifiable and share a profile -- the selector and resolved launcher path
 * have to match too (same reason executableIdentitiesMatch/
 * cursorExecutableIdentityEqual require it for their own "both null" case).
 *
 * Pulled out of four call sites that carried this exact check independently
 * (tiann/hapi#1753 code review) to remove the drift risk of four
 * separately-maintained copies -- this session already caught one real
 * instance of that failure mode elsewhere (a Windows/Unix identity-
 * fingerprint pair where one copy had silently drifted from the other).
 * This only reduces how many places could drift the comparison itself; it
 * does not reduce the number of call sites that must remember to call a
 * check at all before trusting an envelope.
 *
 * KNOWN GAP (tiann/hapi#3131, declined on #1753): no structural chokepoint
 * forces every read site to call this before trusting an envelope -- a new
 * call site could still forget to.
 */
function sharedEnvelopeMatchesProfile(
    envelope: ReturnType<typeof readSharedCursorModelsCacheEnvelope>,
    requestedProfile: string
): boolean {
    return Boolean(
        envelope
        && (envelope.cursorProfile ?? null) === requestedProfile
        && (envelope.cursorSelector ?? null) === (currentCursorSelector() ?? null)
        && resolvedPathsCompatible(envelope.resolvedPath, currentResolvedCursorPath())
    );
}

/**
 * Whether a warm CacheEntry's own stamped selector/resolvedPath still match
 * ambient identity right now. Used instead of re-deriving the answer from
 * the shared disk envelope (sharedEnvelopeMatchesProfile): a warm in-memory
 * entry can still be correct after an opaque wrapper swap even when no
 * process has re-written the disk envelope yet, and -- the gap this closes
 * -- can also be WRONG while the disk envelope happens to belong to a
 * different profile or doesn't exist, cases sharedEnvelopeMatchesProfile
 * cannot speak to at all since it has no envelope to check.
 */
function cacheEntryMatchesAmbientIdentity(cache: CacheEntry): boolean {
    return executableIdentitiesMatch(
        cache.cursorExecutable,
        getResolvedCursorExecutableIdentity(),
        cache.cursorSelector,
        currentCursorSelector(),
        cache.resolvedPath,
        currentResolvedCursorPath()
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

function catalogCaptureFromAcpSnapshot(acp: CursorModelsSnapshot, profile: string): CursorCatalogCapture | undefined {
    if (!acp.cursorExecutable || typeof acp.capturedAt !== 'number') {
        return undefined;
    }
    return {
        capturedAt: acp.capturedAt,
        cursorExecutable: acp.cursorExecutable,
        cursorProfile: profile,
        cursorSelector: currentCursorSelector(),
        resolvedPath: currentResolvedCursorPath()
    };
}

function snapshotMatchesCurrentExecutable(acp: CursorModelsSnapshot): boolean {
    if (!acp.cursorExecutable) {
        return true;
    }
    // CursorModelsSnapshot has no profile, selector, or resolvedPath field
    // at all (the early return above already short-circuits the
    // null-executable case, so this call never reaches the
    // selector/resolvedPath-dependent branch).
    // KNOWN GAP (tiann/hapi#3117, declined on #1753): CursorModelsSnapshot
    // carries no profile/selector/resolvedPath field, so this comparison
    // cannot apply them even when the executable IS fingerprinted; tracked
    // separately from this function's own fix.
    return executableIdentitiesMatch(acp.cursorExecutable, getResolvedCursorExecutableIdentity(), null, null, null, null);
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
async function listCursorModelsWhileAcpActive(invokedCwd: string): Promise<ListCursorModelsResponse> {
    // KNOWN GAP (tiann/hapi#3221, declined on #1753): defect at cli/src/modules/common/cursorModels.ts --
    // this function correctly resolves against whatever cwd it is given,
    // but the New Session RPC handler (cli/src/modules/common/handlers/cursorModels.ts)
    // always passes the runner's own ambient invoked cwd here, never the
    // specific workspace the New Session UI is targeting -- the RPC request
    // shape carries no workspace field at all. With a relative
    // CURSOR_CONFIG_DIR and a runner cwd different from that workspace, this
    // profile mismatch discards an active session's own catalog while ACP
    // blocks rediscovery.
    const requestedProfile = getCursorCatalogProfileDir({ cwd: invokedCwd });
    const cache = getCacheEntry(requestedProfile);
    const acp = getCursorAcpModelsSnapshot();
    // No identity gate here, deliberately: isAgentAcpTransportActive() being
    // true (the only reason this function runs at all) already proves a
    // backend is actually connected RIGHT NOW. That backend's own snapshot
    // is self-authoritative for itself regardless of what the on-disk
    // executable looks like this instant -- an in-place upgrade does not
    // retroactively change an already-running process's behavior. Gating on
    // snapshotMatchesCurrentExecutable here (as an earlier round of this PR
    // did) declined a still-100%-valid live snapshot purely because the
    // disk file changed underneath the still-running, unaffected backend --
    // a regression relative to the merge base, which served this
    // unconditionally. The actual stale-snapshot-after-reconnect hazard this
    // guarded against is already closed at the source: disconnectBackend /
    // cleanup null the snapshot on every teardown (cursorAcpRemoteLauncher.ts),
    // so a snapshot surviving to this point was never left behind by a
    // backend that has since gone away.
    if (acp && acp.availableModels.length > 0) {
        return applyInMemoryCache(snapshotResponse(acp), 'live', null, catalogCaptureFromAcpSnapshot(acp, requestedProfile));
    }
    // Session child writes the on-disk cache; prefer it over this process's
    // in-memory entry -- but only when it belongs to THIS profile. The disk
    // envelope can belong to a DIFFERENT Cursor profile sharing this cache
    // file (another HAPI process, a different CURSOR_CONFIG_DIR); treating
    // it as this session's own enrichment source, or merging its SKUs
    // below, would leak a foreign profile's catalog into this response.
    const sharedEnvelope = readSharedCursorModelsCacheEnvelope();
    // sharedEnvelopeMatchesProfile alone only checks profile+selector+
    // resolvedPath -- by design (see its own doc comment), for the case
    // where the executable fingerprint itself is unverifiable. It does NOT
    // itself compare fingerprints when one IS available, so a verifiable
    // payload that was upgraded in place (same path, same selector, same
    // resolvedPath, different fingerprint) still reads as a match here
    // while ACP is active, serving CLI confirmations from the PRE-upgrade
    // payload. executableIdentitiesMatch's own "both null" branch already
    // reduces to the exact same selector+resolvedPath check, so composing
    // the two adds nothing when fingerprints are unverifiable and closes
    // exactly this gap when they are.
    const envelopeMatchesProfile = sharedEnvelopeMatchesProfile(sharedEnvelope, requestedProfile)
        && executableIdentitiesMatch(
            sharedEnvelope?.cursorExecutable,
            getResolvedCursorExecutableIdentity(),
            sharedEnvelope?.cursorSelector,
            currentCursorSelector(),
            sharedEnvelope?.resolvedPath,
            currentResolvedCursorPath()
        );
    if (envelopeMatchesProfile && sharedEnvelope) {
        return applyInMemoryCache(sharedEnvelope.response, 'enrichment', sharedEnvelope);
    }
    // envelopeMatchesProfile above required a fingerprint match whenever one
    // was verifiable on either side. If Cursor is upgraded in place while a
    // session child elsewhere is STILL connected under the pre-upgrade
    // executable, that child's own live-snapshot branch keeps serving it
    // unconditionally (see its own comment on the acp/snapshotResponse
    // branch above) -- but THIS process has no in-process snapshot of its
    // own (ACP connections are per-process), so without this fallback it
    // would see an empty catalog for the entire upgrade window even though
    // a session is actively using exactly this catalog right now.
    // isAgentAcpTransportActive() being true is the same affirmative
    // evidence that branch relies on: something is genuinely connected
    // under this profile/selector/resolvedPath, so it is safe to SERVE this
    // envelope read-only -- but not to persist/adopt it the way the branch
    // above does, which would attribute the upgraded executable's eventual
    // confirmations to the pre-upgrade identity this envelope is still
    // stamped with.
    if (
        sharedEnvelope
        && isAgentAcpTransportActive()
        && sharedEnvelopeMatchesProfile(sharedEnvelope, requestedProfile)
        && (sharedEnvelope.response.availableModels?.length ?? 0) > 0
    ) {
        // Only the base ACP wire rows (availableModels/currentModelId), NOT
        // cliModelSkus -- a CLI-confirmed variant SKU needs a FRESH probe's
        // own confirmation to trust (see the sibling test forbidding exactly
        // that for a fingerprint-mismatched envelope). The base wire catalog
        // is different: it is what the CONNECTED backend itself already
        // reported when it connected, unaffected by what the on-disk
        // executable looks like now.
        const { availableModels, currentModelId, parameterized } = sharedEnvelope.response;
        return {
            success: true,
            availableModels,
            currentModelId,
            ...(parameterized ? { parameterized: true } : {})
        };
    }
    if (
        cache.expiresAt > Date.now()
        && (cache.response.availableModels?.length ?? 0) > 0
        // This profile's own disk envelope may not match here (checked
        // above) or may not exist at all -- neither says whether THIS
        // entry is still good, so cache's own stamped selector+resolvedPath
        // (see CacheEntry) are checked directly, same as the idle-path
        // fallback in listCursorModels. Without this, a wrapper swap mid-
        // TTL would keep serving the FIRST wrapper's warm rows here with no
        // check at all.
        && cacheEntryMatchesAmbientIdentity(cache)
    ) {
        const cachedSkus = mergeCliModelSkus(
            cache.response.cliModelSkus ?? [],
            envelopeMatchesProfile ? (sharedEnvelope?.response.cliModelSkus ?? []) : []
        );
        return attachCliSkusToResponse(cache.response, cachedSkus, cache.liveDiscoveredFamilyBases ?? []);
    }
    // KNOWN GAP (tiann/hapi#3226, declined on #1753): defect at cli/src/modules/common/cursorModels.ts --
    // this flat empty response is indistinguishable, in shape, from "this
    // profile genuinely has no models" -- there is no signal that the guard
    // is merely held by a DIFFERENT profile's in-flight probe and a catalog
    // might be available moments later. Confirmed pre-existing (not
    // introduced by #1753: merge-base's own single-global-cache version of
    // this fallback already returned this exact shape in the equivalent
    // situation). A SAME-profile instance of this symptom was fixed directly
    // on #1753 (inflightByProfile is now checked before this function is
    // ever reached); a DIFFERENT profile's request has nothing of its own to
    // join and would need a new "blocked, retry" response shape threaded
    // through cli/hub/web/Android -- real scope, tracked separately.
    return { success: true, availableModels: [], currentModelId: null };
}

export async function listCursorModels(options: { cwd?: string } = {}): Promise<ListCursorModelsResponse> {
    // The caller's own resolved directory -- a session-scoped RPC registration
    // (apiSession.ts) already knows this is session.path, not this process's
    // own invoked cwd; a machine-scoped one (apiMachine.ts) has only its own
    // invokedCwd to offer. Falling back to getInvokedCwd() here covers
    // callers with no session context at all (the runner's own prewarm).
    const invokedCwd = options.cwd ?? getInvokedCwd();
    // Resolved once, up front: every in-memory cache read/write below (and the
    // inflight dedup right after) must agree on the same profile a concurrent
    // request for a DIFFERENT profile would resolve differently, or this
    // process-wide warm cache would hand one profile's catalog back to
    // another's request.
    const requestedProfile = getCursorCatalogProfileDir({ cwd: invokedCwd });

    // Checked BEFORE isAgentAcpTransportActive(), deliberately: a discovery
    // cycle for THIS EXACT profile already in flight (started by an earlier
    // call to this function, before ACP became active) can itself be the
    // reason the transport guard now reports active -- the probe spawns
    // Cursor under the same cross-process spawn lease a live ACP session
    // uses. Checking the guard first would route a second concurrent
    // request for the SAME profile straight to listCursorModelsWhileAcpActive,
    // which has no visibility into this in-flight work and can report an
    // empty catalog mere seconds before the real discovery completes.
    // Joining it here instead means the second caller gets the SAME result
    // the first one is about to produce.
    const existingInflight = inflightByProfile.get(requestedProfile);
    if (existingInflight) {
        return existingInflight;
    }

    if (isAgentAcpTransportActive()) {
        return listCursorModelsWhileAcpActive(invokedCwd);
    }

    const cache = getCacheEntry(requestedProfile);

    const acp = getCursorAcpModelsSnapshot();
    if (acp && acp.availableModels.length > 0 && snapshotCanPublishLive(acp)) {
        return applyInMemoryCache(snapshotResponse(acp), 'live', null, catalogCaptureFromAcpSnapshot(acp, requestedProfile));
    }

    const sharedEnvelope = readSharedCursorModelsCacheEnvelope();
    const envelopeTrusted = Boolean(sharedEnvelope && isEnvelopeTrusted(sharedEnvelope, invokedCwd));
    const currentIdentity = getResolvedCursorExecutableIdentity();

    // The picker may still reuse a just-discovered catalog when the
    // launcher payload cannot be fingerprinted (an unverified executable
    // only narrows the TRUST WINDOW below, via isEnvelopeTrusted -- see its
    // own comment -- it does not force re-discovery on every request;
    // otherwise every New Session request would re-probe).
    if (
        !currentIdentity
        && cache.expiresAt > Date.now()
        && (cache.response.availableModels?.length ?? 0) > 0
        // cache.response was populated under whatever identity was ambient
        // at THAT time, not necessarily the one ambient now -- with the
        // executable unverifiable on both occasions, neither capture can be
        // fingerprinted, so cache's own stamped selector+resolvedPath (see
        // CacheEntry) are the only evidence left that the install has not
        // changed since. Checked against cache's own stamp, not the shared
        // disk envelope: the disk envelope can belong to a different
        // profile, be stale, or not exist at all, none of which say
        // anything about whether THIS entry is still good. Without this,
        // two different opaque installs sharing a profile could swap and
        // this fast path would keep serving the first one's now-stale
        // in-memory catalog.
        && cacheEntryMatchesAmbientIdentity(cache)
        // Matching identity is not the same question as "is this still the
        // BEST evidence available" -- a Cursor session that ran under the
        // SAME (still-unverifiable) install can publish a newer, more
        // complete disk envelope and then exit, and the branch below this
        // one already knows how to adopt it. Returning here first would
        // never give that branch a chance to run, serving stale or
        // incomplete rows (missing a newly confirmed SKU, or showing a
        // retired one) for the rest of the warm TTL.
        && !(
            sharedEnvelope
            && sharedEnvelopeMatchesProfile(sharedEnvelope, requestedProfile)
            && catalogSnapshotWasReplaced(
                { capturedAt: cache.capturedAt, revision: cache.revision, response: cache.response },
                sharedEnvelope
            )
        )
    ) {
        // KNOWN GAP (tiann/hapi#3213, declined on #1753): defect at cursorModels.ts --
        // this returns the warm response with no enrichment attempt at all,
        // even on the first idle request right after an ACP lease clears,
        // when a CLI probe could run and discover confirmed variants the ACP
        // snapshot alone never carried. Predates this PR's identity-check
        // work (confirmed: this bare return already existed before it); that
        // work tightened WHEN this branch is reachable, not what it does
        // once reached.
        return cache.response;
    }
    if (
        !currentIdentity
        // An unverifiable executable identity is process-wide ambient state
        // (getResolvedCursorExecutableIdentity takes no cwd), so it is null
        // for EVERY concurrent profile's request alike -- without the
        // profile/selector/resolvedPath check below, any one of them would
        // blindly trust whatever disk envelope happens to exist, including a
        // different profile's or a different install sharing this profile.
        && sharedEnvelope
        // sharedEnvelopeMatchesProfile checks profile+selector+resolvedPath
        // ONLY, by design, for installs that were NEVER fingerprintable on
        // either side. A fingerprintable launcher replaced in place by an
        // opaque wrapper makes currentIdentity null NOW, but the envelope
        // can still carry a non-null cursorExecutable from BEFORE that
        // replacement -- profile/selector/resolvedPath can all still match
        // (the resolved launcher path itself does not change, only the
        // opaque payload behind it does), so without this check a cache the
        // warm-memory identity check (above) correctly rejected on exactly
        // this fingerprint mismatch would still be adopted here moments
        // later via the looser, no-fingerprint-available path -- serving
        // the previous executable's model choices without ever attempting
        // discovery against the new one.
        && !sharedEnvelope.cursorExecutable
        && sharedEnvelopeMatchesProfile(sharedEnvelope, requestedProfile)
        && (envelopeAgeMs(sharedEnvelope) ?? Number.POSITIVE_INFINITY) <= CACHE_TTL_MS
        && (sharedEnvelope.response.availableModels?.length ?? 0) > 0
    ) {
        cache.expiresAt = Date.now() + CACHE_TTL_MS;
        cache.response = sharedEnvelope.response;
        cache.capturedAt = sharedEnvelope.capturedAt;
        cache.revision = sharedEnvelope.revision;
        cache.liveDiscoveredFamilyBases = sharedEnvelope.liveDiscoveredFamilyBases;
        cache.cursorSelector = sharedEnvelope.cursorSelector ?? null;
        cache.resolvedPath = sharedEnvelope.resolvedPath ?? null;
        cache.cursorExecutable = sharedEnvelope.cursorExecutable ?? null;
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

    // existingInflight was already checked at the top of this function (no
    // await between there and here can let a concurrent call set a new one).

    const thisInflight: Promise<ListCursorModelsResponse> = (async () => {
        try {
            captureCursorCatalogOriginIdentity({ cwd: invokedCwd });
            // Hold the producing capture before any await. A local-to-remote
            // handoff can recapture the process-wide origin while the probe
            // is still finishing.
            const capture = snapshotLiveCatalogCapture({ cwd: invokedCwd });
            // Without this, the ACP probe resolves its own profile from
            // ambient getInvokedCwd() while `capture` above (and the CLI
            // enrichment that follows) is pinned to invokedCwd -- an RPC
            // handler supplying a working directory different from this
            // process's own invoked cwd would then have its ACP wire
            // catalog published under the WRONG profile.
            // runCursorAcpModelProbe's own spawn can block an arbitrary time
            // on the agent-cli spawn lease before the real spawn happens --
            // `capture` above is pinned too early to attribute THIS probe's
            // own discoveries, the same TOCTOU class fixed for the
            // untrusted-fallback path below. acpProbeCapture, supplied via
            // onCapture, reflects identity at the probe's actual spawn
            // (after its lease wait), not before it.
            let acpProbeCapture: CursorCatalogCapture | null = null;
            const acpResponse = await runCursorAcpModelProbe(invokedCwd, (c) => {
                acpProbeCapture = c;
            });
            if (cursorProbeResponseHasWireCatalog(acpResponse)) {
                // `return promise` lets `finally` clear inflight while SKU
                // enrichment is still running, so a second picker can recapture.
                return await applyInMemoryCache(acpResponse, 'live', null, acpProbeCapture ?? capture);
            }

            let probeResponse: ListCursorModelsResponse | null = null;
            if (!isAgentAcpTransportActive()) {
                // capture is now invokedCwd-aware (snapshotLiveCatalogCapture
                // above is called with { cwd: invokedCwd }), so
                // capture.cursorProfile already equals requestedProfile --
                // no override needed here.
                probeResponse = await runCursorModelProbe(capture);
                // Never promote CLI `--list-models` slug catalogs into the ACP wire cache.
                if (responseHasParameterizedWireIds(probeResponse)) {
                    return await applyInMemoryCache(probeResponse, 'live', null, capture);
                }
            }

            // CLI `--list-models` returns slug ids without bracket params; never cache
            // those for the web picker (New Session would show only Default + current slug).
            // A readable untrusted cache is still better picker evidence than an empty list
            // -- but only THIS profile's own envelope, confirmed under the SAME selected
            // launcher. The disk cache can belong to a DIFFERENT Cursor profile sharing
            // this file (another HAPI process, a different CURSOR_CONFIG_DIR), or the
            // SAME profile under a DIFFERENT HAPI_CURSOR_PATH selection; this fallback has
            // no executable identity to check (the probe above found nothing usable), so
            // profile + selector are the only evidence left that it is not serving a
            // foreign install's catalog.
            //
            // Deliberately NOT fingerprint-gated like the ACP-active branch above: this
            // path is reached only when BOTH probes just failed/found nothing, so the old
            // envelope is the ONLY evidence available at all, not a stale alternative to a
            // fresh one ACP is actively serving. Rejecting it here would also break two
            // established, intentional behaviors -- serving the last-good catalog through
            // a Cursor restart/upgrade transition while the new executable's own probe is
            // still failing to report anything, and trusting a legacy on-disk envelope
            // that predates the cursorExecutable field entirely (undefined, not null) once
            // a verifiable launcher happens to be ambient.
            if (sharedEnvelope && sharedEnvelopeMatchesProfile(sharedEnvelope, requestedProfile)) {
                // Regression relative to the merge base, which always ran
                // enrichCursorModelsWithCliSkus on this read: a probe above
                // already ran (isAgentAcpTransportActive() false to reach
                // here) and can have discovered a variant this last-good
                // envelope does not have yet, but returning the envelope
                // unchanged discarded that result. Merge it in without
                // touching capturedAt/revision -- this is a read-time
                // enrichment of the returned value, not a re-persist.
                //
                // liveDiscoveredBases must include bases THIS probe just
                // confirmed, not only the previously persisted ones: a
                // brand-new family the probe discovered (absent from both
                // the saved ACP rows and liveDiscoveredFamilyBases) would
                // otherwise fail attachCliSkusToResponse's own eligibility
                // filter and be silently dropped, even though it just
                // passed the probe a moment ago. Same derivation
                // enrichCursorModelsWithCliSkus uses for its own probe.
                if (!probeResponse?.success) {
                    return sharedEnvelope.response;
                }
                // sharedEnvelopeMatchesProfile checks profile+selector+
                // resolvedPath only, not the fingerprint -- those three stay
                // the SAME across an in-place Cursor upgrade. The probe that
                // just ran reflects whatever executable `capture` pinned
                // BEFORE either probe awaited (not a fresh ambient resolve
                // here), which can be the upgraded one even though this
                // envelope's own recorded identity is the pre-upgrade
                // payload. Merging and persisting its results under this
                // envelope's stamp would attribute a newer executable's
                // confirmations to the older one's provenance, which a
                // rollback could then trust as if the old executable had
                // advertised them. Re-resolving ambient identity here instead
                // of using `capture` would itself be a TOCTOU window: an
                // upgrade-then-rollback entirely within the probe's own
                // await would read back as "origin" and wrongly match.
                if (!executableIdentitiesMatch(
                    sharedEnvelope.cursorExecutable,
                    capture.cursorExecutable,
                    sharedEnvelope.cursorSelector,
                    capture.cursorSelector,
                    sharedEnvelope.resolvedPath,
                    capture.resolvedPath
                )) {
                    return sharedEnvelope.response;
                }
                const probedBases = (probeResponse.availableModels ?? [])
                    .map((entry) => cursorCliSkuBaseId(entry.modelId))
                    .filter((base) => base.length > 0);
                const mergedFamilyBases = [...new Set([...(sharedEnvelope.liveDiscoveredFamilyBases ?? []), ...probedBases])];
                const merged = attachCliSkusToResponse(
                    sharedEnvelope.response,
                    probeResponse.availableModels ?? [],
                    mergedFamilyBases
                );
                // Persisted, not just returned to this one caller: an
                // ACP-active read right after this (lease blocks another
                // probe) or a reseed would otherwise lose this discovery
                // the moment it reads the envelope fresh from disk. Revision-
                // guarded and preserveCapture so a concurrent writer wins
                // normally and the ACP capture time this envelope was
                // originally stamped with is untouched.
                writeSharedCursorModelsCache(merged, {
                    preserveCapture: true,
                    expectedCapturedAt: sharedEnvelope.capturedAt,
                    expectedRevision: sharedEnvelope.revision ?? 0,
                    expectedAvailableModelIds: catalogAvailableModelIds(sharedEnvelope.response),
                    extraFamilyBases: mergedFamilyBases
                });
                cache.expiresAt = Date.now() + CACHE_TTL_MS;
                cache.response = merged;
                cache.capturedAt = sharedEnvelope.capturedAt;
                cache.revision = sharedEnvelope.revision;
                cache.liveDiscoveredFamilyBases = mergedFamilyBases;
                cache.cursorSelector = sharedEnvelope.cursorSelector ?? null;
                cache.resolvedPath = sharedEnvelope.resolvedPath ?? null;
                cache.cursorExecutable = sharedEnvelope.cursorExecutable ?? null;
                return merged;
            }
            if (acpResponse.success) {
                return acpResponse;
            }
            if (probeResponse?.success) {
                return { success: true, availableModels: [], currentModelId: null };
            }
            return probeResponse ?? acpResponse;
        } catch (error) {
            if (sharedEnvelope && sharedEnvelopeMatchesProfile(sharedEnvelope, requestedProfile)) {
                return sharedEnvelope.response;
            }
            return {
                success: false,
                error: getErrorMessage(error, 'Failed to discover Cursor models')
            };
        } finally {
            inflightByProfile.delete(requestedProfile);
        }
    })();
    inflightByProfile.set(requestedProfile, thisInflight);

    return thisInflight;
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
    const rawSourceEnvelope = readSharedCursorModelsCacheEnvelope();
    // The disk envelope can belong to a DIFFERENT Cursor profile sharing this
    // cache file (another HAPI process, a different CURSOR_CONFIG_DIR) --
    // only treat it as THIS seed's own surviving snapshot when its identity
    // matches what this call is actually seeding. Otherwise `enrichResponse`
    // below would silently become a foreign profile's response, and
    // applyInMemoryCache's enrichment identity (derived from sourceEnvelope)
    // would adopt that foreign identity as if it were this seed's own.
    const sourceEnvelope = rawSourceEnvelope
        && executableIdentitiesMatch(
            rawSourceEnvelope.cursorExecutable,
            capture?.cursorExecutable ?? null,
            rawSourceEnvelope.cursorSelector,
            capture?.cursorSelector ?? null,
            rawSourceEnvelope.resolvedPath,
            capture?.resolvedPath ?? null
        )
        && (rawSourceEnvelope.cursorProfile ?? null) === (capture?.cursorProfile ?? null)
        ? rawSourceEnvelope
        : null;
    // An older session's live write is skipped when a newer capture is already
    // on disk. SKU follow-up must enrich that surviving snapshot, not republish
    // the skipped rows under the newer capture metadata. Matching model ids are
    // not enough: the surviving envelope can still carry a different current model.
    const enrichResponse = sourceEnvelope?.response ?? response;
    void applyInMemoryCache(enrichResponse, 'enrichment', sourceEnvelope, capture);
}

export function _resetCursorModelsCacheForTests(): void {
    cacheByProfile.clear();
    inflightByProfile.clear();
    _resetSharedCursorModelsCacheForTests();
}

/**
 * Clears only the in-memory warm cache/inflight maps -- unlike
 * {@link _resetCursorModelsCacheForTests}, leaves the on-disk envelope and
 * captured origin identity intact. Simulates a fresh process picking up an
 * existing on-disk cache file, so a test can exercise the disk-envelope
 * trust check (isEnvelopeTrusted) instead of a same-process warm-cache hit.
 */
export function _clearInMemoryCursorModelsCacheForTests(): void {
    cacheByProfile.clear();
    inflightByProfile.clear();
}
