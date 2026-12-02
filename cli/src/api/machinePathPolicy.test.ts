import { mkdtemp, mkdir, realpath, symlink } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { MachinePathPolicy } from './machinePathPolicy'

describe('MachinePathPolicy', () => {
    it('accepts paths inside any configured root and rejects prefix collisions', async () => {
        const base = await mkdtemp(join(tmpdir(), 'hapi-path-policy-'))
        const first = join(base, 'one')
        const second = join(base, 'two')
        const collision = join(base, 'one-other')
        await Promise.all([mkdir(first), mkdir(second), mkdir(collision)])
        const policy = new MachinePathPolicy({ workspaceRoots: [first, second] })

        expect(await policy.allowsSpawn(join(first, 'missing', 'child'))).toBe(true)
        expect(await policy.allowsSpawn(second)).toBe(true)
        expect(await policy.allowsSpawn(collision)).toBe(false)
        expect(await policy.allowsBrowse(first)).toBe(true)
        expect(await policy.allowsBrowse(collision)).toBe(false)
        expect(await policy.allowsBrowse(join(first, '..project'))).toBe(true)
    })

    it('resolves an existing symlink before checking a missing child', async () => {
        const base = await mkdtemp(join(tmpdir(), 'hapi-path-policy-'))
        const root = join(base, 'root')
        const outside = join(base, 'outside')
        await Promise.all([mkdir(root), mkdir(outside)])
        const escape = join(root, 'escape')
        await symlink(outside, escape, 'dir')
        const policy = new MachinePathPolicy({ workspaceRoots: [root] })

        expect(await policy.allowsSpawn(join(escape, 'missing'))).toBe(false)
        expect(await policy.allowsBrowse(escape)).toBe(false)
        expect(await policy.resolveForCheck(join(escape, 'missing'))).toBe(
            join(await realpath(outside), 'missing')
        )
    })

    it('allows both browsing and spawning outside home without explicit roots', async () => {
        const base = await mkdtemp(join(tmpdir(), 'hapi-path-policy-'))
        const home = join(base, 'home')
        const outside = join(base, 'outside')
        await Promise.all([mkdir(home), mkdir(outside)])
        const policy = new MachinePathPolicy()

        expect(await policy.allowsSpawn(outside)).toBe(true)
        expect(await policy.allowsBrowse(join(home, 'missing'))).toBe(true)
        expect(await policy.allowsBrowse(outside)).toBe(true)
    })

    describe('the default homes of bots', () => {
        it('are inside the boundaries where roots limit the workspace, for spawning and browsing alike; the roots as reported do not change', async () => {
            const base = await mkdtemp(join(tmpdir(), 'hapi-path-policy-'))
            const root = join(base, 'root')
            const home = join(base, 'home')
            await Promise.all([mkdir(root), mkdir(home)])
            const botHomes = join(await realpath(home), '.hapi', 'bots')
            const policy = new MachinePathPolicy({ workspaceRoots: [root], botHomeRoots: [botHomes] })

            expect(await policy.allowsSpawn(join(botHomes, 'ops'))).toBe(true)
            expect(await policy.allowsBrowse(join(botHomes, 'ops', 'SOUL.md'))).toBe(true)
            expect(await policy.allowsSpawn(join(root, 'project'))).toBe(true)
            expect(await policy.allowsSpawn(join(home, 'elsewhere'))).toBe(false)
            expect(await policy.allowsSpawn(join(botHomes + '-evil', 'ops'))).toBe(false)
            expect(await policy.allowsSpawn(join(home, '.hapi'))).toBe(false)
            expect(policy.workspaceRoots).toEqual([await realpath(root)])
        })

        it('are the real ones when a test does not name others', async () => {
            const base = await mkdtemp(join(tmpdir(), 'hapi-path-policy-'))
            const root = join(base, 'root')
            await mkdir(root)
            const policy = new MachinePathPolicy({ workspaceRoots: [root] })
            expect(await policy.allowsSpawn(join(homedir(), '.hapi', 'bots', 'ops'))).toBe(true)
            expect(await policy.allowsSpawn(join(homedir(), '.hapi', 'settings.json'))).toBe(false)
            expect(await policy.allowsSpawn(join(homedir()))).toBe(false)
        })

        it('do not make a link from inside them to a folder outside everything allowed', async () => {
            const base = await mkdtemp(join(tmpdir(), 'hapi-path-policy-'))
            const root = join(base, 'root')
            const home = join(base, 'home')
            const elsewhere = join(base, 'elsewhere')
            await Promise.all([mkdir(root), mkdir(home), mkdir(elsewhere), mkdir(join(home, '.hapi'), { recursive: true })])
            const botHomes = join(home, '.hapi', 'bots')
            await mkdir(botHomes, { recursive: true })
            await symlink(elsewhere, join(botHomes, 'link'))
            const policy = new MachinePathPolicy({ workspaceRoots: [root], botHomeRoots: [botHomes] })

            expect(await policy.allowsSpawn(join(botHomes, 'link', 'ops'))).toBe(false)
            expect(await policy.allowsBrowse(join(botHomes, 'link'))).toBe(false)
        })
    })
})
