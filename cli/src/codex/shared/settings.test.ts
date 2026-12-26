import { describe, expect, it } from 'vitest';
import { dclEffectiveEffort, dclPermissionMode, inheritedSandbox, resolveDclEffort, settingsMatch } from './settings';

describe('DeepSeek Code settings', () => {
    const catalog = { models: [
        { id: 'a', displayName: 'A', isDefault: true, supportedReasoningEfforts: ['none', 'minimal', 'high'] },
        { id: 'b', displayName: 'B', isDefault: false, supportedReasoningEfforts: ['high'] },
        { id: 'c', displayName: 'C', isDefault: false }
    ] };
    it('uses the selected provider model or the reported default and preserves omitted values', () => {
        expect(resolveDclEffort(catalog, {})).toBeUndefined();
        expect(resolveDclEffort(catalog, { modelReasoningEffort: 'minimal' })).toBe('minimal');
        expect(resolveDclEffort(catalog, { modelReasoningEffort: 'off' })).toBe('none');
        expect(() => resolveDclEffort(catalog, { model: 'stale' })).toThrow('not available');
        expect(() => resolveDclEffort(catalog, { model: 'b', modelReasoningEffort: 'minimal' })).toThrow('effort');
        expect(() => resolveDclEffort(catalog, { modelReasoningEffort: 'high' }, { model: 'c' })).toThrow('effort');
    });
    it('clears only incompatible overrides on model switch', () => {
        const current = { model: 'a', modelReasoningEffort: 'high' };
        expect(resolveDclEffort(catalog, { model: 'b' }, current)).toBeUndefined();
        expect(resolveDclEffort(catalog, { model: 'c' }, current)).toBeNull();
        expect(resolveDclEffort(catalog, { modelReasoningEffort: null }, current)).toBeNull();
    });
    it('requires live native permission support while keeping old sandbox modes distinct', () => {
        const restricted = { ...catalog, permissionModes: [{ id: 'plan' as const, isDefault: true, displayName: 'Plan', description: '' }] };
        expect(resolveDclEffort(catalog, { permissionMode: 'read-only' })).toBeUndefined();
        expect(resolveDclEffort(restricted, { permissionMode: 'plan' })).toBeUndefined();
        expect(() => resolveDclEffort(restricted, { permissionMode: 'auto' })).toThrow('permission');
        expect(() => resolveDclEffort(catalog, { permissionMode: 'bypass' })).toThrow('permission');
        expect(dclPermissionMode('dont-ask', 'readOnly')).toBe('read-only');
        expect(dclPermissionMode('bypass', 'workspaceWrite')).toBe('bypass');
        expect(dclPermissionMode('bypass', 'dangerFullAccess')).toBe('yolo');
    });
    it('reports resolved defaults, not unsupported global preferences or the default sentinel', () => {
        expect(resolveDclEffort(catalog, { modelReasoningEffort: 'default' })).toBeNull();
        expect(dclEffectiveEffort({ ...catalog.models[1], defaultReasoningEffort: 'high' }, 'medium')).toBe('high');
        expect(dclEffectiveEffort({ ...catalog.models[2], defaultReasoningEffort: 'default' }, 'medium')).toBeNull();
        expect(dclEffectiveEffort({ ...catalog.models[0], defaultReasoningEffort: 'high' }, 'minimal')).toBe('minimal');
    });
});

describe('native shared settings', () => {
    it('does not acknowledge another client changing an unrelated field', () => {
        expect(settingsMatch({ model: 'a', effort: 'high' }, { threadId: 't', model: 'b' })).toBe(false);
        expect(settingsMatch({ model: 'b', effort: 'high' }, { threadId: 't', model: 'b' })).toBe(true);
        expect(settingsMatch({ serviceTier: 'priority' }, { serviceTier: null })).toBe(false);
    });
    it('matches collaboration settings including model and effort, but accepts expanded built-in instructions', () => {
        const expected = { collaborationMode: { mode: 'plan', settings: { model: 'b', reasoning_effort: 'high', developer_instructions: null } } };
        expect(settingsMatch({ collaborationMode: { mode: 'plan', settings: { model: 'a', reasoning_effort: 'high' } } }, expected)).toBe(false);
        expect(settingsMatch({ collaborationMode: { mode: 'plan', settings: { model: 'b', reasoning_effort: 'high', developer_instructions: 'native instructions' } } }, expected)).toBe(true);
    });
    it('preserves workspace sandbox restrictions and never widens an external or named profile', () => {
        expect(inheritedSandbox({ sandboxPolicy: { type: 'workspaceWrite', writableRoots: ['/project'], networkAccess: false,
            excludeTmpdirEnvVar: true, excludeSlashTmp: true } })).toEqual({ sandbox: 'workspace-write', config: {
            'sandbox_workspace_write.writable_roots': ['/project'], 'sandbox_workspace_write.network_access': false,
            'sandbox_workspace_write.exclude_tmpdir_env_var': true, 'sandbox_workspace_write.exclude_slash_tmp': true
        } });
        expect(() => inheritedSandbox({ sandboxPolicy: { type: 'externalSandbox' } })).toThrow('Cannot inherit');
        expect(() => inheritedSandbox({ activePermissionProfile: { id: 'restricted' } })).toThrow('named permission profile');
    });
});
