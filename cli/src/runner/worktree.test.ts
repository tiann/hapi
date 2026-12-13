import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWorktree } from './worktree'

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
