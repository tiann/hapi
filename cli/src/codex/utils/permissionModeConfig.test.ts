import { describe, expect, it } from 'vitest';
import { resolveCodexPermissionModeConfig } from './permissionModeConfig';

describe('resolveCodexPermissionModeConfig', () => {
    it('uses on-request approvals for default mode', () => {
        expect(resolveCodexPermissionModeConfig('default')).toEqual({
            approvalPolicy: 'on-request',
            sandbox: 'workspace-write',
            sandboxPolicy: { type: 'workspaceWrite' }
        });
    });

    it('lets yolo receive approval requests, because never makes Codex refuse rm -rf', () => {
        expect(resolveCodexPermissionModeConfig('yolo')).toEqual({
            approvalPolicy: 'on-request',
            sandbox: 'danger-full-access',
            sandboxPolicy: { type: 'dangerFullAccess' }
        });
    });
});
