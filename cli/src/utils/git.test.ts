import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gitEnv, runGit } from './git';

describe('runGit', () => {
    let root: string;
    let mine: string;
    let other: string;

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'hapi-run-git-'));
        mine = join(root, 'mine');
        other = join(root, 'other');
        for (const [name, dir] of [['mine', mine], ['other', other]] as const) {
            const env = gitEnv();
            execFileSync('git', ['init', '-q', dir], { env });
            execFileSync('git', ['symbolic-ref', 'HEAD', `refs/heads/${name}`], { cwd: dir, env });
            execFileSync('git', ['remote', 'add', 'origin', `https://example.com/${name}.git`], { cwd: dir, env });
        }
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        rmSync(root, { recursive: true, force: true });
    });

    it('answers for cwd when GIT_DIR and GIT_WORK_TREE point at another repository', () => {
        vi.stubEnv('GIT_DIR', join(other, '.git'));
        vi.stubEnv('GIT_WORK_TREE', other);

        expect(runGit(['remote', 'get-url', 'origin'], mine)).toBe('https://example.com/mine.git');
        expect(runGit(['symbolic-ref', '--short', 'HEAD'], mine)).toBe('mine');
    });

    it('drops repository variables in any letter case', () => {
        // Windows looks variables up case-insensitively, so Git would still see this one
        vi.stubEnv('Git_Dir', join(other, '.git'));

        expect(Object.keys(gitEnv()).map((key) => key.toUpperCase())).not.toContain('GIT_DIR');
    });

    it('keeps configuration passed through the environment', () => {
        vi.stubEnv('GIT_CONFIG_COUNT', '1');
        vi.stubEnv('GIT_CONFIG_KEY_0', 'safe.directory');
        vi.stubEnv('GIT_CONFIG_VALUE_0', mine);

        expect(runGit(['config', '--get', 'safe.directory'], mine)).toBe(mine);
    });
});
