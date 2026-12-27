import { isDeepStrictEqual } from 'node:util';
import type { CodexModelsResponse, CodexModelSummary } from '@hapi/protocol/apiTypes';
import { Flavors, type PermissionMode } from '@hapi/protocol/modes';
import { record } from './gateway';

type DclSelection = { model?: string | null; modelReasoningEffort?: string | null; permissionMode?: string };

export function dclPermissionMode(value: unknown, sandbox: unknown): PermissionMode {
    // Older sessions used sandbox presets. A read-only sandbox isn't equivalent
    // to the native dont-ask mode reported for its approval policy.
    if (sandbox === 'readOnly') return 'read-only';
    if (sandbox === 'dangerFullAccess') return 'yolo';
    return typeof value === 'string' && Flavors.dcl.allowsPermissionMode(value) ? value : 'default';
}

/** DCL snapshots carry the stored preference, which can be outside this model's
 * range. The catalog reports the model-specific level for a saved default. */
export function dclEffectiveEffort(model: CodexModelSummary | undefined, value: string | null): string | null {
    if (!model || !value || model.supportedReasoningEfforts?.includes(value)) return value;
    const fallback = model.defaultReasoningEffort;
    return fallback && model.supportedReasoningEfforts?.includes(fallback) ? fallback : null;
}

/** Validate against this server, not Codex's catalog or a static list of effort names.
 * A model change must clear an incompatible override in the same native update. */
export function resolveDclEffort(
    catalog: { models: CodexModelSummary[]; permissionModes?: CodexModelsResponse['permissionModes'] },
    change: DclSelection,
    current: DclSelection = {}
): string | null | undefined {
    const mode = change.permissionMode;
    if (mode && mode !== 'default' && mode !== 'read-only' && mode !== 'yolo'
        && !catalog.permissionModes?.some(option => option.id === mode)) {
        throw new Error('Unsupported DeepSeek Code permission mode');
    }
    const requested = change.modelReasoningEffort === 'default' ? null : change.modelReasoningEffort;
    if (!change.model && !requested) return requested;
    const id = change.model ?? current.model;
    const model = catalog.models.find(entry => id ? entry.id === id : entry.isDefault);
    if (!model) throw new Error('DeepSeek Code model is not available; refresh the model list');
    const levels = model.supportedReasoningEfforts ?? [];
    if (requested) {
        const effort = requested === 'off' && !levels.includes('off') ? 'none' : requested;
        if (!levels.includes(effort)) throw new Error('Unsupported reasoning effort for this DeepSeek Code model');
        return effort;
    }
    if (change.model && change.model !== current.model && current.modelReasoningEffort
        && !levels.includes(current.modelReasoningEffort)) return null;
    return requested;
}

/** Native updates are asynchronous; an unrelated notification is not our ACK. */
export function settingsMatch(actual: Record<string, unknown>, expected: Record<string, unknown>): boolean {
    return Object.entries(expected).every(([key, value]) => {
        if (key === 'threadId') return true;
        // null developer instructions select the native built-in instructions;
        // the effective snapshot is allowed to contain their expanded text.
        if (key === 'developer_instructions' && value === null) return true;
        if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
            return settingsMatch(record(actual[key]), record(value));
        }
        return isDeepStrictEqual(actual[key], value);
    });
}

/** Never silently convert a named/external sandbox into workspace-write. */
export function inheritedSandbox(settings: Record<string, unknown>): Record<string, unknown> {
    if (settings.activePermissionProfile) throw new Error('Create this conversation in the native TUI: named permission profile inheritance is not supported');
    const sandbox = record(settings.sandboxPolicy ?? settings.sandbox);
    if (!sandbox.type) return {};
    if (sandbox.type === 'dangerFullAccess') return { sandbox: 'danger-full-access' };
    if (sandbox.type === 'readOnly') {
        // Native readOnly can carry a restricted filesystem view, which the
        // public thread/start sandbox enum cannot express.
        if (sandbox.access && record(sandbox.access).type !== 'fullAccess') throw new Error('Cannot inherit a restricted read-only filesystem; create this conversation in the native TUI');
        return { sandbox: 'read-only' };
    }
    if (sandbox.type !== 'workspaceWrite') throw new Error(`Cannot inherit sandbox ${String(sandbox.type)}; create this conversation in the native TUI`);
    return { sandbox: 'workspace-write', config: {
        ...(Array.isArray(sandbox.writableRoots) ? { 'sandbox_workspace_write.writable_roots': sandbox.writableRoots } : {}),
        ...(typeof sandbox.networkAccess === 'boolean' ? { 'sandbox_workspace_write.network_access': sandbox.networkAccess } : {}),
        ...(typeof sandbox.excludeTmpdirEnvVar === 'boolean' ? { 'sandbox_workspace_write.exclude_tmpdir_env_var': sandbox.excludeTmpdirEnvVar } : {}),
        ...(typeof sandbox.excludeSlashTmp === 'boolean' ? { 'sandbox_workspace_write.exclude_slash_tmp': sandbox.excludeSlashTmp } : {})
    } };
}
