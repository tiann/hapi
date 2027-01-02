import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appServerLaunch, checkSharedCapabilities, remoteResumeLaunch, sharedLaunchConfig, takeReservedSessionId } from './launch';
import { parseCodexCliOverrides } from '../utils/codexCliOverrides';
import { resolveCodexPermissionModeConfig } from '../utils/permissionModeConfig';

describe('shared Codex process launches', () => {
    const executable = { command: 'node', args: ['codex.js'], codexHome: 'isolated' };
    afterEach(() => { vi.unstubAllEnvs(); });

    it('keeps the launcher prefix, home and distinct private sockets across launch and resume', () => {
        vi.stubEnv('HAPI_SESSION_ID', 'parent');
        const server = appServerLaunch(executable, ['-c', 'model="custom"'], { endpoint: 'unix://engine' });
        const terminal = remoteResumeLaunch({ ...executable, endpoint: 'unix://gateway' }, 'thread', ['--', '--literal']);
        expect(server.command).toBe('node');
        expect(server.args).toEqual(['codex.js', 'app-server', '-c', 'model="custom"', '--listen', 'unix://engine']);
        expect(server.env.CODEX_HOME).toBe('isolated');
        expect(server.env.HAPI_SESSION_ID).toBeUndefined();
        expect(process.env.HAPI_SESSION_ID).toBe('parent');
        expect(terminal.command).toBe('node');
        expect(terminal.args).toEqual(['codex.js', '--remote', 'unix://gateway', 'resume', 'thread', '--', '--literal']);
        expect(terminal.env.CODEX_HOME).toBe('isolated');
        expect(executable.args).toEqual(['codex.js']);
    });

    it('passes only the upstream digest and the gateway credential variable name on the command line', () => {
        const upstream = { endpoint: 'ws://engine', token: randomUUID() };
        const gateway = { ...executable, endpoint: 'ws://gateway', token: randomUUID() };
        const server = appServerLaunch(executable, [], upstream);
        const terminal = remoteResumeLaunch(gateway, 'thread', ['--no-alt-screen']);
        expect(server.args).toEqual(['codex.js', 'app-server', '--listen', upstream.endpoint,
            '--ws-auth', 'capability-token', '--ws-token-sha256', createHash('sha256').update(upstream.token).digest('hex')]);
        expect(terminal.args).toEqual(['codex.js', '--remote', gateway.endpoint,
            '--remote-auth-token-env', 'HAPI_CODEX_REMOTE_TOKEN', 'resume', 'thread', '--no-alt-screen']);
        expect(terminal.env.HAPI_CODEX_REMOTE_TOKEN).toBe(gateway.token);
    });
});

describe('shared launch configuration', () => {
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
