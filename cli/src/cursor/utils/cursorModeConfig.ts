import type { PermissionModeOf, Flavors } from '@hapi/protocol/types';
import { cursorCliSkuBaseId, cursorModelBaseId, cursorModelBaseMatches, isCursorAutoModelId, matchCliSkuToAcpWireId, parseCursorSkuParamHints, parseCursorWireParams, resolveCursorLegacyModelBase } from '@hapi/protocol';
import type { AcpSdkBackend } from '@/agent/backends/acp';
import { logger } from '@/ui/logger';

export type CursorAcpMode = 'agent' | 'plan' | 'ask' | 'debug';

export function toCursorAcpMode(mode: PermissionModeOf<typeof Flavors.cursor> | undefined): CursorAcpMode {
    if (mode === 'plan') return 'plan';
    if (mode === 'ask') return 'ask';
    if (mode === 'debug') return 'debug';
    // autoReview / yolo / default map to agent; auto-review is a spawn flag + slash, not ACP mode.
    return 'agent';
}

/**
 * Permission mode to use after the operator accepts a CreatePlan request.
 * Plan/ask are read-only planning modes — leave them for an executable mode so
 * "Yes" means continue the task, not "plan complete, stop".
 */
export function resolveCursorModeAfterPlanApproval(
    mode: PermissionModeOf<typeof Flavors.cursor> | undefined
): PermissionModeOf<typeof Flavors.cursor> {
    if (mode === 'plan' || mode === 'ask' || mode === undefined) {
        return 'default';
    }
    return mode;
}

/** True when HAPI permission mode should spawn/toggle Cursor Auto-review. */
export function isCursorAutoReviewMode(mode: PermissionModeOf<typeof Flavors.cursor> | undefined): boolean {
    return mode === 'autoReview';
}

function resolveAcpModeConfigValue(
    mode: PermissionModeOf<typeof Flavors.cursor> | undefined,
    backend: AcpSdkBackend,
    sessionId: string
): string {
    const acpMode = toCursorAcpMode(mode);
    const modeOption = backend.getConfigOptionByCategory?.(sessionId, 'mode');
    const optionValues = modeOption?.options.map((entry) => entry.value) ?? [];
    if (optionValues.includes(acpMode)) {
        return acpMode;
    }
    if (mode === 'yolo' || mode === 'default' || mode === 'autoReview') {
        if (optionValues.includes('agent')) {
            return 'agent';
        }
    }
    if (mode === 'debug' && optionValues.includes('debug')) {
        return 'debug';
    }
    return acpMode;
}

export async function applyCursorAcpMode(
    backend: AcpSdkBackend,
    sessionId: string,
    mode: PermissionModeOf<typeof Flavors.cursor> | undefined
): Promise<void> {
    const configValue = resolveAcpModeConfigValue(mode, backend, sessionId);

    const modeOption = backend.getConfigOptionByCategory?.(sessionId, 'mode');
    if (modeOption && backend.setConfigOption) {
        try {
            await backend.setConfigOption(sessionId, modeOption.id, configValue);
            return;
        } catch (error) {
            logger.debug('[cursor-acp] session/set_config_option for mode failed, trying set_mode', error);
        }
    }

    try {
        await backend.setMode(sessionId, configValue);
    } catch (error) {
        logger.warn(`[cursor-acp] Failed to set mode ${configValue}`, error);
    }
}

export type ApplyCursorAcpModelResult = {
    applied: boolean;
    partiallyAppliedWireId?: string;
    /** Wire id applied via ACP when switching succeeds */
    resolvedWireId?: string;
    /** Original hub/UI request before catalog resolution */
    requestedWireId?: string;
};

type ConfigOption = NonNullable<ReturnType<AcpSdkBackend['getConfigOptionByCategory']>>;
type ParameterizedCursorModelResult = ApplyCursorAcpModelResult | 'unsupported' | 'failed';

/**
 * Wire id stored on session + keepalive.
 * Spawn-safe requested ids (bare / CLI SKU) must stay spawn-safe — do not
 * re-persist ACP parameterized wires after apply (#1428 / #1430).
 */
export function wireIdForCursorSessionState(requested: string, resolved: string): string {
    const trimmedRequested = requested.trim();
    const trimmedResolved = resolved.trim();

    // Bare/SKU request: keep it even when ACP resolved a bracket wire.
    if (trimmedRequested && !trimmedRequested.includes('[')) {
        return trimmedRequested;
    }

    // Prefer a spawn-safe resolved id when the request was a wire.
    if (trimmedResolved && !trimmedResolved.includes('[')) {
        return trimmedResolved;
    }

    if (trimmedRequested.includes('[')) {
        const legacyBase = resolveCursorLegacyModelBase(cursorModelBaseId(trimmedRequested));
        if (legacyBase !== cursorModelBaseId(trimmedRequested)) {
            return trimmedResolved || trimmedRequested;
        }
        // Keep the request only when Cursor confirmed every parameter it names.
        const actual = parseCursorWireParams(trimmedResolved);
        const confirmed = cursorModelBaseId(trimmedRequested) === cursorModelBaseId(trimmedResolved)
            && Object.entries(parseCursorWireParams(trimmedRequested)).every(([key, value]) => actual[key] === value);
        return confirmed ? trimmedRequested : trimmedResolved || trimmedRequested;
    }

    return trimmedResolved || trimmedRequested;
}

/**
 * Map a spawn / hub wire id onto a live ACP configOptions entry.
 * Uses exact match, then SKU/wire remap (including non-legacy bracket strip).
 */
export function resolveCursorAcpWireId(
    requested: string,
    available: readonly { modelId: string }[]
): string | null {
    const trimmed = requested.trim();
    if (!trimmed) {
        return null;
    }

    const exact = available.find((entry) => entry.modelId === trimmed);
    if (exact) {
        return exact.modelId;
    }

    return matchCliSkuToAcpWireId(trimmed, available);
}

function findConfigOption(backend: AcpSdkBackend, sessionId: string, key: string): ConfigOption | undefined {
    return backend.getConfigOptionByCategory?.(sessionId, key)
        ?? backend.getSessionConfigOptions?.(sessionId)?.find((option) => option.id === key || option.category === key);
}

function optionHasValue(option: ConfigOption | undefined, value: string): boolean {
    return Boolean(option?.options?.some((entry) => entry.value === value));
}

function fastHintForCursorSkuOrWire(modelId: string): 'false' | 'true' {
    const lower = modelId.trim().toLowerCase();
    const fastMatch = lower.match(/[\[,](?:\s*)fast=(true|false)(?:\s*)[\],]/)
        ?? lower.match(/\[\s*fast=(true|false)\s*\]/);
    if (fastMatch?.[1] === 'true' || fastMatch?.[1] === 'false') {
        return fastMatch[1];
    }
    return lower.includes('-fast') ? 'true' : 'false';
}

function cursorRequestBaseId(modelId: string, modelOption?: ConfigOption): string {
    const raw = modelId.includes('[')
        ? cursorModelBaseId(modelId)
        : cursorCliSkuBaseId(modelId);
    // CLI skus may carry the legacy `cursor-` family prefix (cursor-grok-4.6-high).
    const advertised = modelOption?.options?.find((option) => cursorModelBaseMatches(option.value, raw));
    return advertised?.value ?? raw;
}

/** CLI sku / ACP wire effort values → Cursor config option values (aliases included). */
const EFFORT_OPTION_VALUES: Readonly<Record<string, readonly string[]>> = {
    none: ['none'],
    low: ['low'],
    medium: ['medium'],
    high: ['high'],
    xhigh: ['xhigh', 'extra-high'],
    'extra-high': ['extra-high', 'xhigh'],
    max: ['max']
};

/** Cursor exposes the effort axis under different ids per model family. */
const EFFORT_OPTION_IDS = ['effort', 'reasoning', 'reasoning_effort'] as const;

function effortHintForCursorSkuOrWire(modelId: string): string | null {
    const params = modelId.includes('[')
        ? parseCursorWireParams(modelId)
        : parseCursorSkuParamHints(modelId);
    const hint = params.effort ?? params.reasoning ?? params.reasoning_effort;
    return hint?.trim() || null;
}

function resolveOptionValue(option: ConfigOption | undefined, candidates: readonly string[]): string | null {
    if (!option?.options?.length) {
        return null;
    }
    for (const candidate of candidates) {
        if (option.options.some((entry) => entry.value === candidate)) {
            return candidate;
        }
    }
    return null;
}

/**
 * Effort config option for the model that is currently selected. Ids are tried first
 * because `thought_level` also covers Claude's separate `thinking` toggle.
 */
function findEffortConfigOption(
    backend: AcpSdkBackend,
    sessionId: string,
    hint: string
): { option: ConfigOption; value: string } | null {
    const candidates = EFFORT_OPTION_VALUES[hint] ?? [hint];
    for (const id of EFFORT_OPTION_IDS) {
        const option = findConfigOption(backend, sessionId, id);
        const value = resolveOptionValue(option, candidates);
        if (option && value) {
            return { option, value };
        }
    }
    const thoughtLevel = backend.getConfigOptionByCategory?.(sessionId, 'thought_level');
    const value = resolveOptionValue(thoughtLevel, candidates);
    return thoughtLevel && value ? { option: thoughtLevel, value } : null;
}

async function applyParameterizedCursorModel(
    backend: AcpSdkBackend,
    sessionId: string,
    requested: string
): Promise<ParameterizedCursorModelResult> {
    const modelOption = findConfigOption(backend, sessionId, 'model');
    if (!modelOption || !backend.setConfigOption) {
        return 'unsupported';
    }

    const baseModel = cursorRequestBaseId(requested, modelOption);
    const fast = fastHintForCursorSkuOrWire(requested);
    // Parameterized sessions advertise bare bases. A model option holding complete
    // wires belongs to the non-parameterized path, which applies the wire as-is.
    if (!optionHasValue(modelOption, baseModel)) {
        return 'unsupported';
    }

    let partiallyAppliedWireId: string | undefined;
    try {
        // What Cursor reports for each option set so far. A later set can change an
        // earlier one; an empty acknowledgement (older agents) is taken at its word.
        const actual = new Map<string, string>();
        // Cursor may echo the base in another spelling (`cursor-` prefix, bracketed wire).
        const onRequestedBase = (): boolean =>
            cursorModelBaseMatches(cursorModelBaseId(actual.get(modelOption.id) ?? baseModel), baseModel);
        // Set once a reply reports state without naming the active model.
        let modelUnconfirmed = false;
        const set = async (option: ConfigOption, value: string): Promise<void> => {
            const lastModel = actual.get(modelOption.id);
            const reply = await backend.setConfigOption(sessionId, option.id, value);
            const reported = reply?.configOptions;
            actual.set(option.id, value);
            for (const id of reported ? [...actual.keys()] : []) {
                if (id === modelOption.id) continue;
                const entry = reported?.find((candidate) => candidate.id === id);
                // An option missing from a reported list no longer applies.
                if (!entry) actual.delete(id);
                else if (entry.currentValue) actual.set(id, entry.currentValue);
            }
            // Some replies report the active model only as `currentModelId`. A reply with an
            // option list has to name the model one way or the other.
            const reportedModel = reported?.find((entry) => entry.id === modelOption.id)?.currentValue
                ?? reply?.currentModelId;
            if (reportedModel) {
                actual.set(modelOption.id, reportedModel);
            } else if (reported) {
                modelUnconfirmed = true;
                if (lastModel) actual.set(modelOption.id, lastModel);
                else actual.delete(modelOption.id);
            }
            const params = [...actual].filter(([id]) => id !== modelOption.id).map(([id, v]) => `${id}=${v}`);
            partiallyAppliedWireId = !onRequestedBase()
                ? actual.get(modelOption.id)
                : params.length > 0 ? `${baseModel}[${params.join(',')}]` : baseModel;
        };
        const wanted = new Map<string, string>();
        await set(modelOption, baseModel);
        // A base-write reply that reports state without naming a model does not confirm the switch.
        if (modelUnconfirmed) {
            logger.warn(`[cursor-acp] Cursor reported no model after requesting ${baseModel}`);
            return { applied: false };
        }

        // Selecting the base refreshes Cursor's per-model config options. Re-read them so
        // the parameters are applied against the model that is now active, and skipped
        // for models that do not expose that axis.
        const hints = requested.includes('[') ? parseCursorWireParams(requested) : parseCursorSkuParamHints(requested);
        for (const [key, value] of [['thinking', hints.thinking], ['context', hints.context], ['fast', fast]]) {
            const option = findConfigOption(backend, sessionId, key);
            if (value && option && optionHasValue(option, value) && onRequestedBase() && !modelUnconfirmed) {
                wanted.set(option.id, value);
                await set(option, value);
            }
        }

        const effortHint = effortHintForCursorSkuOrWire(requested);
        const effort = effortHint ? findEffortConfigOption(backend, sessionId, effortHint) : null;
        if (effort && onRequestedBase() && !modelUnconfirmed) {
            wanted.set(effort.option.id, effort.value);
            await set(effort.option, effort.value);
        }

        // Only parameters that were actually applied belong in the pinned wire; a model
        // that exposes neither axis stays on its bare base.
        const resolved = partiallyAppliedWireId ?? baseModel;
        backend.pinSessionModelWireId(sessionId, resolved);
        if (modelUnconfirmed || !onRequestedBase() || [...wanted].some(([id, value]) => actual.get(id) !== value)) {
            logger.warn(`[cursor-acp] Cursor reports ${resolved} after requesting ${requested}`);
            return { applied: false, partiallyAppliedWireId: resolved };
        }
        return { applied: true, resolvedWireId: resolved, requestedWireId: requested };
    } catch (error) {
        logger.debug('[cursor-acp] parameterized model config failed', error);
        if (partiallyAppliedWireId) {
            backend.pinSessionModelWireId(sessionId, partiallyAppliedWireId);
            return { applied: false, partiallyAppliedWireId };
        }
        return 'failed';
    }
}

/**
 * Apply a model from the live ACP configOptions list (Zed-style).
 * Only wire ids present in `availableModels` are accepted.
 */
export async function applyCursorAcpModel(
    backend: AcpSdkBackend,
    sessionId: string,
    modelId: string | null | undefined
): Promise<ApplyCursorAcpModelResult> {
    const trimmed = modelId?.trim();
    if (!trimmed || isCursorAutoModelId(trimmed)) {
        return { applied: false };
    }

    const metadata = backend.getSessionModelsMetadata(sessionId);
    const available = metadata?.availableModels ?? [];
    const modelOption = backend.getConfigOptionByCategory?.(sessionId, 'model');

    const parameterized = await applyParameterizedCursorModel(backend, sessionId, trimmed);
    if (parameterized === 'failed') {
        return { applied: false };
    }
    if (parameterized !== 'unsupported') {
        return parameterized;
    }

    // Prefer the live model-option value list for set_config_option. Merging in
    // metadata bare bases first lets spawn-safe remap return a bare id that the
    // option catalog rejects (wire-only options).
    const optionWireIds = modelOption?.options?.map((option) => ({ modelId: option.value })) ?? [];
    const resolved = (
        optionWireIds.length > 0
            ? resolveCursorAcpWireId(trimmed, optionWireIds)
            : null
    ) ?? resolveCursorAcpWireId(trimmed, [...available, ...optionWireIds]);
    if (!resolved) {
        logger.debug(`[cursor-acp] Model ${trimmed} is not in ACP configOptions; skipping`);
        return { applied: false };
    }
    if (
        modelOption?.options
        && modelOption.options.length > 0
        && !optionHasValue(modelOption, resolved)
    ) {
        logger.debug(`[cursor-acp] Model ${resolved} is not an ACP model option value; skipping`);
        return { applied: false };
    }

    const trySetConfigOption = async (): Promise<boolean> => {
        if (!modelOption || !backend.setConfigOption) {
            return false;
        }
        try {
            await backend.setConfigOption(sessionId, modelOption.id, resolved);
            return true;
        } catch (error) {
            logger.debug('[cursor-acp] session/set_config_option failed, trying set_model', error);
            return false;
        }
    };

    for (let attempt = 0; attempt < 2; attempt += 1) {
        if (await trySetConfigOption()) {
            backend.pinSessionModelWireId(sessionId, resolved);
            return { applied: true, resolvedWireId: resolved, requestedWireId: trimmed };
        }
        if (attempt === 0) {
            await new Promise((resolve) => setTimeout(resolve, 150));
        }
    }

    return { applied: false };
}
