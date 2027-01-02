import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getClaudeProjectsDir, getProjectPath, resolveClaudeConfigDir } from './path';
import { join, resolve } from 'node:path';

vi.mock('node:os', () => ({
    homedir: vi.fn(() => '/home/user')
}));

// Store original env
const originalEnv = process.env;

function expectedProjectPath(workingDir: string, claudeConfigDir = join('/home/user', '.claude')): string {
    return join(
        claudeConfigDir,
        'projects',
        resolve(workingDir).replace(/[^a-zA-Z0-9]/g, '-')
    );
}

describe('getProjectPath', () => {
    beforeEach(() => {
        // Reset process.env to a clean state
        process.env = { ...originalEnv };
        delete process.env.CLAUDE_CONFIG_DIR;
    });

    afterEach(() => {
        // Restore original env
        process.env = originalEnv;
    });
    it('should replace slashes with hyphens in the project path', () => {
        const workingDir = '/Users/steve/projects/my-app';
        const result = getProjectPath(workingDir);
        expect(result).toBe(expectedProjectPath(workingDir));
    });

    it('should replace dots with hyphens in the project path', () => {
        const workingDir = '/Users/steve/projects/app.test.js';
        const result = getProjectPath(workingDir);
        expect(result).toBe(expectedProjectPath(workingDir));
    });

    it('should handle paths with both slashes and dots', () => {
        const workingDir = '/var/www/my.site.com/public';
        const result = getProjectPath(workingDir);
        expect(result).toBe(expectedProjectPath(workingDir));
    });

    it('should replace underscores with hyphens in the project path', () => {
        const workingDir = '/data/github/hapi__worktrees/ime';
        const result = getProjectPath(workingDir);
        expect(result).toBe(expectedProjectPath(workingDir));
    });

    it('should handle relative paths by resolving them first', () => {
        const workingDir = './my-project';
        const result = getProjectPath(workingDir);
        expect(result).toContain(join('/home/user', '.claude', 'projects'));
        expect(result).toContain('my-project');
    });

    it('should handle empty directory path', () => {
        const workingDir = '';
        const result = getProjectPath(workingDir);
        expect(result).toContain(join('/home/user', '.claude', 'projects'));
    });

    describe('CLAUDE_CONFIG_DIR support', () => {
        it('should use default .claude directory when CLAUDE_CONFIG_DIR is not set', () => {
            const workingDir = '/Users/steve/projects/my-app';
            const result = getProjectPath(workingDir);
            expect(result).toBe(expectedProjectPath(workingDir));
        });

        it('should use CLAUDE_CONFIG_DIR when set', () => {
            process.env.CLAUDE_CONFIG_DIR = '/custom/claude/config';
            const workingDir = '/Users/steve/projects/my-app';
            const result = getProjectPath(workingDir);
            expect(result).toBe(expectedProjectPath(workingDir, '/custom/claude/config'));
        });

        it('should resolve relative CLAUDE_CONFIG_DIR against the working directory', () => {
            process.env.CLAUDE_CONFIG_DIR = './config/claude';
            const workingDir = '/Users/steve/projects/my-app';
            const result = getProjectPath(workingDir);
            expect(result).toBe(expectedProjectPath(workingDir, resolve(workingDir, './config/claude')));
        });

        it('should resolve parent-relative CLAUDE_CONFIG_DIR against the working directory', () => {
            process.env.CLAUDE_CONFIG_DIR = '../shared-claude';
            const workingDir = '/Users/steve/projects/my-app';
            const result = getProjectPath(workingDir);
            expect(result).toBe(expectedProjectPath(workingDir, resolve(workingDir, '../shared-claude')));
        });

        it('should fallback to default when CLAUDE_CONFIG_DIR is empty string', () => {
            process.env.CLAUDE_CONFIG_DIR = '';
            const workingDir = '/Users/steve/projects/my-app';
            const result = getProjectPath(workingDir);
            expect(result).toBe(expectedProjectPath(workingDir));
        });

        it('should fallback to default when CLAUDE_CONFIG_DIR is whitespace-only', () => {
            process.env.CLAUDE_CONFIG_DIR = '   ';
            const workingDir = '/Users/steve/projects/my-app';
            const result = getProjectPath(workingDir);
            expect(result).toBe(expectedProjectPath(workingDir));
        });

        it('should trim surrounding whitespace from CLAUDE_CONFIG_DIR', () => {
            process.env.CLAUDE_CONFIG_DIR = '  .claude-local  ';
            const workingDir = '/Users/steve/projects/my-app';
            expect(getProjectPath(workingDir)).toBe(
                expectedProjectPath(workingDir, resolve(workingDir, '.claude-local'))
            );

            process.env.CLAUDE_CONFIG_DIR = '  /custom/claude/config  ';
            expect(getProjectPath(workingDir)).toBe(
                expectedProjectPath(workingDir, '/custom/claude/config')
            );
        });

        it('should handle CLAUDE_CONFIG_DIR with trailing slash', () => {
            process.env.CLAUDE_CONFIG_DIR = '/custom/claude/config/';
            const workingDir = '/Users/steve/projects/my-app';
            const result = getProjectPath(workingDir);
            expect(result).toBe(expectedProjectPath(workingDir, '/custom/claude/config/'));
        });

        it('should honor home fallback when CLAUDE_CONFIG_DIR is unset or whitespace-only', () => {
            const workingDir = '/Users/steve/projects/my-app';
            expect(resolveClaudeConfigDir(workingDir, '/custom/home')).toBe(join('/custom/home', '.claude'));
            process.env.CLAUDE_CONFIG_DIR = '   ';
            expect(resolveClaudeConfigDir(workingDir, '/custom/home')).toBe(join('/custom/home', '.claude'));
            process.env.CLAUDE_CONFIG_DIR = '.claude-rel';
            expect(resolveClaudeConfigDir(workingDir, '/custom/home')).toBe(resolve(workingDir, '.claude-rel'));
        });

        it('should resolve relative CLAUDE_CONFIG_DIR against workspace when provided to getClaudeProjectsDir and cwd otherwise', () => {
            process.env.CLAUDE_CONFIG_DIR = '.claude-rel';
            const workingDir = '/Users/steve/projects/my-app';
            expect(getClaudeProjectsDir(workingDir)).toBe(join(resolve(workingDir, '.claude-rel'), 'projects'));
            expect(getClaudeProjectsDir()).toBe(join(resolve('.claude-rel'), 'projects'));
        });
    });
});
