import { mkdtemp, mkdir, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { MachinePathPolicy, resolveThroughDanglingLinks } from './machinePathPolicy'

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

    it('keeps a dangling directory link out of existing-path checks but resolves it for read failures', async () => {
        const base = await mkdtemp(join(tmpdir(), 'hapi-path-policy-'))
        const root = join(base, 'root')
        const outside = join(base, 'outside')
        const missingOutside = join(outside, 'never-created')
        // Create the missing target with its parent first: the link has to exist while its target is
        // still there, so it can be turned into a dangling link afterwards.
        await Promise.all([mkdir(root), mkdir(missingOutside, { recursive: true })])
        const escape = join(root, 'escape')
        await symlink(missingOutside, escape, process.platform === 'win32' ? 'junction' : 'dir')
        // Removing the target leaves the directory link dangling while its destination stays outside.
        await rm(missingOutside, { recursive: true, force: true })
        const policy = new MachinePathPolicy({ workspaceRoots: [root] })
        const child = join(escape, 'child.png')

        // Browsing keeps the link's own view: opening it must not show a directory it never reaches.
        expect(await policy.allowsBrowse(child)).toBe(true)
        expect(await policy.resolveForCheck(child)).toBe(join(await realpath(root), 'escape', 'child.png'))
        // Classifying the failed read still reports where the file would have to be created.
        expect(await resolveThroughDanglingLinks(child)).toBe(
            join(await realpath(outside), 'never-created', 'child.png')
        )

        await rm(base, { recursive: true, force: true })
    })

    it('classifies a dangling image link by its outside destination', async () => {
        const base = await mkdtemp(join(tmpdir(), 'hapi-path-policy-'))
        const root = join(base, 'root')
        const outside = join(base, 'outside')
        await Promise.all([mkdir(root), mkdir(outside)])
        const link = join(root, 'chart.png')
        await symlink(join(outside, 'never-created.png'), link, 'file')
        const policy = new MachinePathPolicy({ workspaceRoots: [root] })

        expect(await policy.allowsBrowse(link)).toBe(true)
        expect(await resolveThroughDanglingLinks(link)).toBe(join(await realpath(outside), 'never-created.png'))

        await rm(base, { recursive: true, force: true })
    })

    // POSIX follows the directory link before applying `..`; Windows normalizes the target lexically
    // first, so the two platforms disagree about where such a link would land.
    it.skipIf(process.platform === 'win32')('follows a directory link before applying a parent segment', async () => {
        const base = await mkdtemp(join(tmpdir(), 'hapi-path-policy-'))
        const root = join(base, 'root')
        const outside = join(base, 'outside')
        await Promise.all([mkdir(root), mkdir(join(outside, 'dir'), { recursive: true })])
        await symlink(join(outside, 'dir'), join(root, 'dirlink'), 'dir')
        const link = join(root, 'chart.png')
        await symlink('dirlink/../escaped/chart.png', link, 'file')

        // The classifier has to land on the filesystem's destination, not the lexically normalized
        // one: dropping `dirlink/..` would keep a path that escapes the workspace inside it.
        expect(await resolveThroughDanglingLinks(link)).toBe(join(await realpath(outside), 'escaped', 'chart.png'))

        await rm(base, { recursive: true, force: true })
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
})
