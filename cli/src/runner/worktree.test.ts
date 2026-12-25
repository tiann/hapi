import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, normalize } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gitEnv } from '@/utils/git';
import { createWorktree, removeWorktree } from './worktree';

describe('worktrees with inherited Git variables', () => {
  let root: string;
  let mine: string;
  let other: string;

  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, env: gitEnv(), encoding: 'utf8' }).trim();
  const branches = (cwd: string) => git(cwd, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n');

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'hapi-worktree-')));
    mine = join(root, 'mine');
    other = join(root, 'other');
    for (const dir of [mine, other]) {
      execFileSync('git', ['init', '-q', dir], { env: gitEnv() });
      git(dir, 'symbolic-ref', 'HEAD', 'refs/heads/main');
      git(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false',
        'commit', '-q', '--allow-empty', '-m', 'init');
    }
    vi.stubEnv('GIT_DIR', join(other, '.git'));
    vi.stubEnv('GIT_WORK_TREE', other);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it('creates and removes the worktree in the requested repository', async () => {
    const created = await createWorktree({ basePath: mine, nameHint: 'task' });

    expect(created).toMatchObject({
      ok: true,
      info: { worktreePath: join(root, 'mine-worktrees', 'task'), branch: 'hapi-task' }
    });
    // Git prints forward slashes on Windows.
    expect(created.ok && normalize(created.info.basePath)).toBe(mine);
    expect(branches(mine)).toEqual(['hapi-task', 'main']);
    expect(branches(other)).toEqual(['main']);

    const worktreePath = join(root, 'mine-worktrees', 'task');
    expect(await removeWorktree({ repoRoot: mine, worktreePath })).toEqual({ ok: true });
    expect(existsSync(worktreePath)).toBe(false);
  });
});
