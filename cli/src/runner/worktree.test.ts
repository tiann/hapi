import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, normalize } from 'node:path'
import { gitEnv } from '@/utils/git'
import { createWorktree, removeWorktree } from './worktree'

describe('createWorktree', () => {
    it('refuses a worktree directory outside the workspace roots before creating it', async () => {
        const parent = realpathSync(mkdtempSync(join(tmpdir(), 'hapi-worktree-roots-')))
        const repo = join(parent, 'repo')
        const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@e', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@e' }
        try {
            execFileSync('git', ['init', repo], { stdio: 'ignore', env })
            writeFileSync(join(repo, 'README'), 'x\n')
            execFileSync('git', ['add', 'README'], { cwd: repo, stdio: 'ignore', env })
            execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore', env })
            const checked: string[] = []
            const result = await createWorktree({
                basePath: repo,
                allowsPath: async (path) => { checked.push(path); return path.startsWith(repo + '/') || path === repo }
            })
            expect(result.ok).toBe(false)
            expect(checked).toEqual([join(parent, 'repo-worktrees')])
            expect(existsSync(join(parent, 'repo-worktrees'))).toBe(false)
        } finally {
            rmSync(parent, { recursive: true, force: true })
        }
    })
    it('returns a structured failure when the worktree directory cannot be created', async () => {
        const parent = realpathSync(mkdtempSync(join(tmpdir(), 'hapi-worktree-mkdir-')))
        const repo = join(parent, 'repo')
        const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@e', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@e' }
        try {
            execFileSync('git', ['init', repo], { stdio: 'ignore', env })
            writeFileSync(join(repo, 'README'), 'x\n')
            execFileSync('git', ['add', 'README'], { cwd: repo, stdio: 'ignore', env })
            execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore', env })
            writeFileSync(join(parent, 'repo-worktrees'), 'a file squats here')
            const result = await createWorktree({ basePath: repo })
            expect(result.ok).toBe(false)
        } finally {
            rmSync(parent, { recursive: true, force: true })
        }
    })
})

describe('worktrees with inherited Git variables', () => {
    let root: string
    let mine: string
    let other: string

    const git = (cwd: string, ...args: string[]) =>
        execFileSync('git', args, { cwd, env: gitEnv(), encoding: 'utf8' }).trim()
    const branches = (cwd: string) => git(cwd, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n')

    beforeEach(() => {
        root = realpathSync(mkdtempSync(join(tmpdir(), 'hapi-worktree-')))
        mine = join(root, 'mine')
        other = join(root, 'other')
        for (const dir of [mine, other]) {
            execFileSync('git', ['init', '-q', dir], { env: gitEnv() })
            git(dir, 'symbolic-ref', 'HEAD', 'refs/heads/main')
            git(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false',
                'commit', '-q', '--allow-empty', '-m', 'init')
        }
        vi.stubEnv('GIT_DIR', join(other, '.git'))
        vi.stubEnv('GIT_WORK_TREE', other)
    })

    afterEach(() => {
        vi.unstubAllEnvs()
        rmSync(root, { recursive: true, force: true })
    })

    it('creates and removes the worktree in the requested repository', async () => {
        const created = await createWorktree({ basePath: mine, nameHint: 'task' })

        expect(created).toMatchObject({
            ok: true,
            info: { worktreePath: join(root, 'mine-worktrees', 'task'), branch: 'hapi-task' }
        })
        // Git prints forward slashes on Windows.
        expect(created.ok && normalize(created.info.basePath)).toBe(mine)
        expect(branches(mine)).toEqual(['hapi-task', 'main'])
        expect(branches(other)).toEqual(['main'])

        const worktreePath = join(root, 'mine-worktrees', 'task')
        expect(await removeWorktree({ repoRoot: mine, worktreePath })).toEqual({ ok: true })
        expect(existsSync(worktreePath)).toBe(false)
    })
})
