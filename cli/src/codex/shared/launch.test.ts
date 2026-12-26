import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkSharedCapabilities, dclThreadParams, sharedLaunchConfig, takeReservedSessionId } from './launch';
import { parseCodexCliOverrides } from '../utils/codexCliOverrides';
import { resolveCodexPermissionModeConfig } from '../utils/permissionModeConfig';

describe('shared launch configuration', () => {
    it('restores a cold DCL thread without losing restrictions or applying stale native modes', () => {
        const catalog = {
            models: [{ id: 'm', displayName: 'Model', isDefault: false, supportedReasoningEfforts: ['none'] }],
            permissionModes: [{ id: 'ask' as const, displayName: 'Ask', description: '', isDefault: true }]
        };
        const saved = { model: 'm', permissionMode: 'read-only' };
        expect(dclThreadParams(catalog, { threadId: 't', effort: 'off' }, saved))
            .toEqual({ threadId: 't', effort: 'none', sandbox: 'read-only', approvalPolicy: 'never' });
        expect(dclThreadParams(catalog, { permissionMode: 'ask' }, saved)).toEqual({ permissionMode: 'ask' });
        expect(dclThreadParams(catalog, {}, { permissionMode: 'ask' })).toEqual({ permissionMode: 'ask' });
        expect(() => dclThreadParams(catalog, { effort: 'high' }, saved)).toThrow('effort');
        expect(() => dclThreadParams(catalog, {}, { permissionMode: 'bypass' })).toThrow('permission');
    });

    it('passes DCL settings through the protocol without Codex flags or model catalogs', () => {
        expect(sharedLaunchConfig({ flavor: 'dcl', model: 'local', modelReasoningEffort: 'minimal' }, '.')).toEqual({
            cwd: resolve('.'), serverArgs: [], tuiArgs: [],
            threadParams: { model: 'local', effort: 'minimal' }
        });
        expect(sharedLaunchConfig({ flavor: 'dcl', permissionMode: 'read-only' }, '.').threadParams)
            .toEqual({ approvalPolicy: 'never', sandbox: 'read-only' });
        expect(() => sharedLaunchConfig({ flavor: 'dcl', codexArgs: ['--yolo'] }, '.')).toThrow();
        expect(() => sharedLaunchConfig({ flavor: 'dcl', permissionMode: 'autoReview' }, '.')).toThrow();
        expect(sharedLaunchConfig({ flavor: 'dcl', permissionMode: 'plan' }, '.').threadParams).toEqual({ permissionMode: 'plan' });
        expect(sharedLaunchConfig({ flavor: 'dcl', permissionMode: 'default' }, '.').threadParams).toEqual({});
        expect(() => sharedLaunchConfig({ permissionMode: 'plan' }, '.')).toThrow('Codex permission mode');
    });
    it.each(['default', 'read-only', 'yolo'] as const)('keeps explicit %s authoritative over native permission flags', permissionMode => {
        for (const flags of [
            ['--yolo'], ['--dangerously-bypass-approvals-and-sandbox'], ['--full-auto'],
            ['-sdanger-full-access', '-aon-request'], ['--sandbox=read-only', '--ask-for-approval=untrusted'],
            ['--approve-for-me'], ['--not-so-yolo'],
            ['-c', 'sandbox_mode="danger-full-access"', '-c', 'approval_policy="never"', '-c', 'approvals_reviewer="auto_review"']
        ]) {
            const result = sharedLaunchConfig({ permissionMode, codexArgs: [...flags, '--no-alt-screen', '--', '--yolo'] }, '/tmp');
            const { approvalPolicy, sandbox } = resolveCodexPermissionModeConfig(permissionMode);
            expect(result.threadParams).toMatchObject({ approvalPolicy, sandbox, approvalsReviewer: 'user' });
            expect(parseCodexCliOverrides(result.tuiArgs)).toEqual({});
            expect(result.tuiArgs).toEqual(['--no-alt-screen', '--', '--yolo']);
            expect(result.tuiArgs.slice(-2)).toEqual(['--', '--yolo']);
            expect(result.tuiArgs).toContain('--no-alt-screen');
            expect(result.tuiArgs.slice(0, -2)).not.toContain('--yolo');
            expect(result.serverArgs.slice(-6)).toEqual([
                '-c', `approval_policy=${JSON.stringify(approvalPolicy)}`,
                '-c', `sandbox_mode=${JSON.stringify(sandbox)}`, '-c', 'approvals_reviewer="user"'
            ]);
        }
    });
    it('keeps unspecified settings inherited and explicit Standard distinct', () => {
        expect(sharedLaunchConfig({}, '/tmp').threadParams).not.toHaveProperty('developerInstructions');
        expect(sharedLaunchConfig({}, '/tmp').threadParams).not.toHaveProperty('serviceTier');
        expect(sharedLaunchConfig({}, '/tmp').threadParams.config).not.toHaveProperty('model_reasoning_effort');
        expect(sharedLaunchConfig({ serviceTier: 'standard' }, '/tmp').threadParams.serviceTier).toBeNull();
        expect(sharedLaunchConfig({ serviceTier: 'fast' }, '/tmp').threadParams.serviceTier).toBe('priority');
    });
    it('normalizes short flags, forwards configuration and resolves cwd exactly once', () => {
        const result = sharedLaunchConfig({ codexArgs: ['-C', 'project', '-mcustom', '-a', 'never', '--search', '--add-dir', '../extra', '-c', 'model_reasoning_effort="high"'] }, '/tmp');
        const expectedCwd = resolve('/tmp', 'project');
        expect(result.cwd).toBe(expectedCwd); expect(result.tuiArgs).not.toContain('-C');
        expect(result.threadParams).toMatchObject({ model: 'custom', approvalPolicy: 'never', config: { web_search: 'live', 'sandbox_workspace_write.writable_roots': [resolve(expectedCwd, '../extra')] } });
        expect(result.serverArgs).toContain('model_reasoning_effort="high"');
    });
    it('rejects unsupported flags before starting an execution rather than silently ignoring them', () => {
        for (const args of [['-pwork'], ['--profile=work'], ['--remote=ws://other'], ['--worktree'], ['--oss'], ['-m']]) {
            expect(() => sharedLaunchConfig({ codexArgs: args }, '/tmp')).toThrow();
        }
    });
    it('does not interpret flags after -- as configuration', () => {
        expect(sharedLaunchConfig({ codexArgs: ['--', '--profile=explain'] }, '/tmp').tuiArgs).toEqual(['--', '--profile=explain']);
        expect(sharedLaunchConfig({ codexArgs: ['--', '-C', 'literal'] }, '/tmp').tuiArgs).toEqual(['--', '-C', 'literal']);
    });
    it('maps HAPI autoReview to native auto-review in the workspace-write sandbox', () => {
        const result = sharedLaunchConfig({ permissionMode: 'autoReview', codexArgs: ['--yolo'] }, '/tmp');
        expect(result.threadParams).toMatchObject({ approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', sandbox: 'workspace-write' });
        expect(result.serverArgs).toEqual(['-c', 'approval_policy="on-request"', '-c', 'sandbox_mode="workspace-write"', '-c', 'approvals_reviewer="auto_review"']);
    });
    it('preserves launch-time provider and automatic-review policy', () => {
        const result = sharedLaunchConfig({ codexArgs: ['--oss', '--local-provider', 'ollama', '--approve-for-me'] }, '/tmp');
        expect(result.threadParams).toMatchObject({ modelProvider: 'ollama', approvalsReviewer: 'auto_review', sandbox: 'workspace-write' });
    });
});

describe('takeReservedSessionId', () => {
    it('returns the reservation once and clears it for subsequent prepare calls', () => {
        const options = { reservedSessionId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' };
        expect(takeReservedSessionId(options)).toBe('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
        expect(options.reservedSessionId).toBeUndefined();
        expect(takeReservedSessionId(options)).toBeUndefined();
    });
});

it('rejects an engine without atomic queue replacement before accepting batched messages', async () => {
    const client = { supportsMethod: async (method: string) => method !== 'thread/queue/update' };
    await expect(checkSharedCapabilities(client)).rejects.toThrow('Codex lacks thread/queue/update');
});
