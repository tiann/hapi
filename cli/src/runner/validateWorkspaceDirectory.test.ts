import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, writeFile, symlink, rm, chmod } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

import {
    describeCwdSpawnError,
    describeDirectoryCreatedMessage,
    describeMkdirError,
    isResumeSpawn,
    resolveApprovedNewDirectoryCreation,
    validateWorkspaceDirectory,
} from './validateWorkspaceDirectory';

let workRoot: string;

beforeEach(async () => {
    workRoot = await mkdtemp(join(tmpdir(), 'hapi-validate-workspace-'));
});

afterEach(async () => {
    await rm(workRoot, { recursive: true, force: true });
});

describe('validateWorkspaceDirectory', () => {
    it('creates a missing directory when approved', async () => {
        const target = join(workRoot, 'new-workspace');
        const result = await validateWorkspaceDirectory(target, {
            approvedNewDirectoryCreation: true,
        });
        expect(result).toEqual({ type: 'ok', created: true });
    });

    it('requests approval when path is missing and creation is not approved', async () => {
        const target = join(workRoot, 'unapproved');
        const result = await validateWorkspaceDirectory(target, {
            approvedNewDirectoryCreation: false,
        });
        expect(result).toEqual({ type: 'requestApproval' });
    });

    it('returns ok without creating when path is already a directory', async () => {
        const target = join(workRoot, 'existing-dir');
        await mkdir(target);
        const result = await validateWorkspaceDirectory(target, {
            approvedNewDirectoryCreation: true,
        });
        expect(result).toEqual({ type: 'ok', created: false });
    });

    it('returns an error when path is a regular file', async () => {
        const target = join(workRoot, 'collision-file');
        await writeFile(target, 'hello');
        const result = await validateWorkspaceDirectory(target, {
            approvedNewDirectoryCreation: true,
        });
        expect(result.type).toBe('error');
        if (result.type === 'error') {
            expect(result.errorMessage).toContain('non-directory file');
            expect(result.errorMessage).toContain(target);
        }
    });

    it('preserves the ENOTDIR diagnostic when the parent path is a regular file', async () => {
        const parentFile = join(workRoot, 'parent-file');
        await writeFile(parentFile, 'hello');
        const target = join(parentFile, 'child-dir');
        const result = await validateWorkspaceDirectory(target, {
            approvedNewDirectoryCreation: true,
        });
        expect(result.type).toBe('error');
        if (result.type === 'error') {
            expect(result.errorMessage).toContain(target);
            expect(result.errorMessage).toMatch(/file already exists/i);
            expect(result.errorMessage).not.toMatch(/Unable to inspect workspace path/);
        }
    });

    it('returns ok when path is a symlink to an existing directory', async () => {
        const realTarget = join(workRoot, 'real-target');
        await mkdir(realTarget);
        const link = join(workRoot, 'good-symlink');
        await symlink(realTarget, link);

        const result = await validateWorkspaceDirectory(link, {
            approvedNewDirectoryCreation: true,
        });
        expect(result).toEqual({ type: 'ok', created: false });
    });

    it('returns a diagnostic error when path is a dangling symlink', async () => {
        const missingTarget = join(workRoot, 'gone-target');
        const link = join(workRoot, 'dangling-symlink');
        await symlink(missingTarget, link);
        // missingTarget is never created, so the link is dangling.

        const result = await validateWorkspaceDirectory(link, {
            approvedNewDirectoryCreation: true,
        });
        expect(result.type).toBe('error');
        if (result.type === 'error') {
            expect(result.errorMessage).toContain(link);
            expect(result.errorMessage).toContain(missingTarget);
            expect(result.errorMessage).toMatch(/symbolic link/i);
            expect(result.errorMessage).toMatch(/no longer exists/i);
            expect(result.errorMessage).toMatch(/Recovery:/);
            expect(result.errorMessage).not.toMatch(/EEXIST/);
            // Regression: must not embed the user-controlled path inside a
            // copy-pasteable shell command (`rm '...'`) - a path with a
            // single quote would break the quoting and create an injection
            // / accidental-delete vector. (Codex review on PR #892.)
            expect(result.errorMessage).not.toMatch(/`rm /);
        }
    });

    it('does not produce a copy-pasteable rm command when the path contains a single quote', async () => {
        // Regression for the PR #892 Codex review Major: paths with
        // single quotes used to break out of the literal `rm '...'`
        // recovery hint and turn the diagnostic into a shell-injection
        // / accidental-delete vector.
        const trickyDir = join(workRoot, "weird'name");
        await mkdir(trickyDir);
        const missingTarget = join(trickyDir, 'gone-target');
        const link = join(trickyDir, 'dangling-symlink');
        await symlink(missingTarget, link);

        const result = await validateWorkspaceDirectory(link, {
            approvedNewDirectoryCreation: true,
        });
        expect(result.type).toBe('error');
        if (result.type === 'error') {
            expect(result.errorMessage).toContain(link);
            expect(result.errorMessage).toContain(missingTarget);
            expect(result.errorMessage).not.toMatch(/`rm /);
        }
    });

    it('returns an error when path is a symlink to a non-directory', async () => {
        const targetFile = join(workRoot, 'target-file');
        await writeFile(targetFile, 'hello');
        const link = join(workRoot, 'symlink-to-file');
        await symlink(targetFile, link);

        const result = await validateWorkspaceDirectory(link, {
            approvedNewDirectoryCreation: true,
        });
        expect(result.type).toBe('error');
        if (result.type === 'error') {
            expect(result.errorMessage).toContain(link);
            expect(result.errorMessage).toContain(targetFile);
            expect(result.errorMessage).toMatch(/not a directory/i);
        }
    });
});

describe('resolveApprovedNewDirectoryCreation', () => {
    it('defaults to true for a fresh spawn with no session-identity signal', () => {
        expect(resolveApprovedNewDirectoryCreation({})).toBe(true);
    });

    it('defaults to false when resuming an existing hub session', () => {
        // Regression: a resumed session's workspace is supposed to already
        // exist. Before this fix, `approvedNewDirectoryCreation` defaulted to
        // true unconditionally, so a deleted workspace (e.g. `git worktree
        // remove`) silently got mkdir'd into an empty folder on resume.
        expect(resolveApprovedNewDirectoryCreation({ existingSessionId: 'sess-1' })).toBe(false);
    });

    it('defaults to false when resuming a specific agent conversation', () => {
        expect(resolveApprovedNewDirectoryCreation({ resumeSessionId: 'agent-sess-1' })).toBe(false);
    });

    it('honors an explicit approvedNewDirectoryCreation over either resume signal', () => {
        expect(resolveApprovedNewDirectoryCreation({ existingSessionId: 'sess-1', approvedNewDirectoryCreation: true })).toBe(true);
        expect(resolveApprovedNewDirectoryCreation({ resumeSessionId: 'agent-sess-1', approvedNewDirectoryCreation: true })).toBe(true);
        expect(resolveApprovedNewDirectoryCreation({ approvedNewDirectoryCreation: false })).toBe(false);
    });

    it('does not treat a hub-preallocated spawn stub paired with resumeSessionId as a resume', () => {
        // No current call site combines reservedSessionId (new machine-spawn
        // stub, "must NOT take the reopen path") with resumeSessionId, but if
        // one ever does, the fresh stub's directory is new by definition and
        // must not be forced through the approval gate.
        expect(resolveApprovedNewDirectoryCreation({ resumeSessionId: 'agent-sess-1', reservedSessionId: 'stub-1' })).toBe(true);
    });

    it('still treats existingSessionId as a resume even alongside a reservedSessionId', () => {
        // existingSessionId is the unconditional "this hub row already
        // existed" signal - reservedSessionId never overrides it.
        expect(resolveApprovedNewDirectoryCreation({ existingSessionId: 'sess-1', reservedSessionId: 'stub-1' })).toBe(false);
    });
});

describe('isResumeSpawn', () => {
    it('matches resolveApprovedNewDirectoryCreation\'s resume signal for every case above', () => {
        expect(isResumeSpawn({})).toBe(false);
        expect(isResumeSpawn({ existingSessionId: 'sess-1' })).toBe(true);
        expect(isResumeSpawn({ resumeSessionId: 'agent-sess-1' })).toBe(true);
        expect(isResumeSpawn({ resumeSessionId: 'agent-sess-1', reservedSessionId: 'stub-1' })).toBe(false);
        expect(isResumeSpawn({ existingSessionId: 'sess-1', reservedSessionId: 'stub-1' })).toBe(true);
    });
});

describe('describeDirectoryCreatedMessage', () => {
    it('describes a fresh spawn as a normal new-folder creation', () => {
        expect(describeDirectoryCreatedMessage('/tmp/new', false)).toBe(
            "The path '/tmp/new' did not exist. We created a new folder and spawned a new session there."
        );
    });

    it('describes a resume as a recreated, possibly-lost workspace', () => {
        const message = describeDirectoryCreatedMessage('/tmp/gone', true);
        expect(message).toContain('/tmp/gone');
        expect(message).toMatch(/recreated/i);
        expect(message).toMatch(/resumed session/i);
    });
});

describe('describeCwdSpawnError', () => {
    // chmod does not restrict access on Windows or for root.
    const canMakeInaccessible = process.platform !== 'win32' && process.getuid?.() !== 0;

    it('names the workspace directory as missing when it does not exist', () => {
        const message = describeCwdSpawnError('/tmp/gone-workspace', 'spawn claude ENOENT');
        expect(message).toContain("Workspace directory '/tmp/gone-workspace' does not exist.");
        expect(message).toContain('spawn claude ENOENT');
    });

    it.skipIf(!canMakeInaccessible)('distinguishes an inaccessible directory from a missing one', async () => {
        // stat() on `target` itself only needs lookup permission on its
        // parent, not on `target` - so the parent (not the target) must be
        // the one locked down to force EACCES rather than a clean stat.
        const lockedParent = join(workRoot, 'locked-parent');
        const target = join(lockedParent, 'child');
        await mkdir(target, { recursive: true });
        await chmod(lockedParent, 0o000);
        try {
            const message = describeCwdSpawnError(target, 'spawn claude ENOENT');
            expect(message).toContain(`Workspace directory '${target}' is inaccessible`);
            expect(message).toContain('EACCES');
            expect(message).not.toMatch(/does not exist/i);
            expect(message).toContain('spawn claude ENOENT');
        } finally {
            await chmod(lockedParent, 0o755);
        }
    });

    it('returns the fallback unchanged when the directory exists and is accessible', async () => {
        const target = join(workRoot, 'accessible-dir');
        await mkdir(target);
        const message = describeCwdSpawnError(target, 'spawn claude ENOENT');
        expect(message).toBe('spawn claude ENOENT');
    });
});

describe('validateWorkspaceDirectory + resolveApprovedNewDirectoryCreation (resume integration)', () => {
    it('requests approval instead of recreating a missing workspace on resume', async () => {
        const target = join(workRoot, 'deleted-workspace');
        // target never created: simulates `git worktree remove` having
        // deleted it while a session row referencing it still exists.
        const approvedNewDirectoryCreation = resolveApprovedNewDirectoryCreation({ existingSessionId: 'sess-1' });
        const result = await validateWorkspaceDirectory(target, { approvedNewDirectoryCreation });
        expect(result).toEqual({ type: 'requestApproval' });
    });

    it('still auto-creates a missing workspace for a genuinely new spawn', async () => {
        const target = join(workRoot, 'new-workspace');
        const approvedNewDirectoryCreation = resolveApprovedNewDirectoryCreation({});
        const result = await validateWorkspaceDirectory(target, { approvedNewDirectoryCreation });
        expect(result).toEqual({ type: 'ok', created: true });
    });
});

describe('describeMkdirError', () => {
    const directory = '/tmp/hapi-test-target';

    it('produces a Permission denied message for EACCES', () => {
        const msg = describeMkdirError(directory, {
            code: 'EACCES',
            message: 'permission denied',
        });
        expect(msg).toContain(directory);
        expect(msg).toContain('Permission denied');
    });

    it('produces an ENOTDIR message for ENOTDIR', () => {
        const msg = describeMkdirError(directory, {
            code: 'ENOTDIR',
            message: 'not a directory',
        });
        expect(msg).toContain(directory);
        expect(msg).toMatch(/file already exists/i);
    });

    it('produces a No space left on device message for ENOSPC', () => {
        const msg = describeMkdirError(directory, {
            code: 'ENOSPC',
            message: 'no space left on device',
        });
        expect(msg).toContain(directory);
        expect(msg).toMatch(/No space left on device/i);
    });

    it('produces a read-only file system message for EROFS', () => {
        const msg = describeMkdirError(directory, {
            code: 'EROFS',
            message: 'read-only file system',
        });
        expect(msg).toContain(directory);
        expect(msg).toMatch(/read-only/i);
    });

    it('produces a non-directory race message for EEXIST', () => {
        const msg = describeMkdirError(directory, {
            code: 'EEXIST',
            message: 'file already exists',
        });
        expect(msg).toContain(directory);
        expect(msg).toMatch(/non-directory file/i);
        expect(msg).not.toMatch(/EEXIST/);
    });

    it('falls back to System error for unknown codes', () => {
        const msg = describeMkdirError(directory, {
            code: 'EWEIRD',
            message: 'something strange',
        });
        expect(msg).toContain(directory);
        expect(msg).toContain('System error: something strange');
    });
});
