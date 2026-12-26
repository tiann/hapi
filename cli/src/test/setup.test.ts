import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Commands on the outer repository must not depend on the cleanup under test.
const cleanEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))
)
const identity = ['-c', 'user.name=HAPI test', '-c', 'user.email=hapi-test@example.invalid']

describe('test worker setup', () => {
    let root: string
    let outer: string

    const outerGit = (...args: string[]) =>
        execFileSync('git', args, { cwd: outer, env: cleanEnv, encoding: 'utf8' }).trim()
    const outerState = () => ({
        config: outerGit('config', '--local', '--list'),
        refs: outerGit('for-each-ref'),
    })

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'hapi-git-env-'))
        outer = join(root, 'outer')
        mkdirSync(outer)
        outerGit('init', '-q')
        outerGit(...identity, 'commit', '-q', '--allow-empty', '-m', 'outer')
        outerGit('worktree', 'add', '-q', '-b', 'linked', join(root, 'linked'))
    })

    afterEach(() => {
        vi.unstubAllEnvs()
        rmSync(root, { recursive: true, force: true })
    })

    it.each([
        // What `git rebase --exec` and hooks export from a linked worktree.
        { name: 'GIT_DIR of a linked worktree', gitDir: '.git/worktrees/linked', workTree: undefined },
        { name: 'GIT_DIR and GIT_WORK_TREE', gitDir: '.git', workTree: '.' },
    ])('keeps git fixtures out of the repository named by an inherited $name', async ({ gitDir, workTree }) => {
        const before = outerState()
        vi.stubEnv('GIT_DIR', join(outer, gitDir))
        if (workTree) vi.stubEnv('GIT_WORK_TREE', join(outer, workTree))

        vi.resetModules()
        await import('./setup')

        const fixture = join(root, 'fixture')
        mkdirSync(fixture)
        writeFileSync(join(fixture, 'file.txt'), 'fixture\n')
        const git = (...args: string[]) => execFileSync('git', args, { cwd: fixture, stdio: 'pipe', encoding: 'utf8' })
        git('init', '-q')
        // A leaked GIT_DIR makes `git init` mark the outer repository bare, and
        // later commands would then fail before the state comparison.
        expect(outerState()).toEqual(before)
        git('add', '-A')
        git(...identity, 'commit', '-q', '--allow-empty', '-m', 'fixture')

        expect(outerState()).toEqual(before)
        expect(git('log', '--format=%s').trim()).toBe('fixture')
    })
})
