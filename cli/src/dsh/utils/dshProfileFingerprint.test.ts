import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readDshProfileFingerprint, resolveDshHomePatchPath, resolveDshProfileDir } from './dshProfileFingerprint'

describe('resolveDshProfileDir', () => {
    it('defaults to the acp profile under the dsh home', () => {
        expect(resolveDshProfileDir({}, '/home/tester')).toBe('/home/tester/.dsh/profiles/acp')
    })

    it('prefers an explicit HAPI_DSH_PROFILE_DIR', () => {
        expect(resolveDshProfileDir({ HAPI_DSH_PROFILE_DIR: ' /custom/profile ' }, '/home/tester')).toBe('/custom/profile')
    })

    it('finds the home-level overlay under the default dsh home, or under $DSH_HOME', () => {
        expect(resolveDshHomePatchPath({}, '/home/tester')).toBe('/home/tester/.dsh/cordis.patch.yml')
        expect(resolveDshHomePatchPath({ DSH_HOME: ' /opt/dsh-home ' }, '/home/tester')).toBe('/opt/dsh-home/cordis.patch.yml')
    })
})

describe('DshProfileFingerprint', () => {
    let dir = ''
    // The home-level overlay lives outside the profile directory.
    const homePatch = join(mkdtempSync(join(tmpdir(), 'hapi-dsh-home-')), 'cordis.patch.yml')
    beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'hapi-dsh-profile-')) })
    afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

    it('changes when a tracked file changes, and only then', async () => {
        const before = await readDshProfileFingerprint(dir, homePatch)
        expect(before).toMatch(/^[0-9a-f]{64}$/)

        writeFileSync(join(dir, 'package.json'), '{"name":"a"}')
        expect(await readDshProfileFingerprint(dir, homePatch)).not.toBe(before)
        const withManifest = await readDshProfileFingerprint(dir, homePatch)

        // A rewrite that changed nothing (a sync tool, a checkout, a touch)
        // compares equal: it must not cost a session its child process.
        writeFileSync(join(dir, 'package.json'), '{"name":"a"}')
        utimesSync(join(dir, 'package.json'), new Date(), new Date(Date.now() + 5000))
        expect(await readDshProfileFingerprint(dir, homePatch)).toBe(withManifest)

        writeFileSync(join(dir, 'cordis.patch.yml'), 'id: llm-pi-ai\n')
        const withOverlay = await readDshProfileFingerprint(dir, homePatch)
        expect(withOverlay).not.toBe(withManifest)

        writeFileSync(join(dir, 'cordis.patch.yml'), 'id: llm-pi-ai\nid: acp\n')
        expect(await readDshProfileFingerprint(dir, homePatch)).not.toBe(withOverlay)

        rmSync(join(dir, 'package.json'))
        expect(await readDshProfileFingerprint(dir, homePatch)).not.toBe(withOverlay)
    })

    it('ignores files it does not track', async () => {
        const before = await readDshProfileFingerprint(dir, homePatch)
        writeFileSync(join(dir, 'cordis.yml'), 'patches: []')
        writeFileSync(join(dir, 'pnpm-workspace.yaml'), 'packages: []')
        expect(await readDshProfileFingerprint(dir, homePatch)).toBe(before)
    })

    it('counts the home-level overlay, which dsh composes after the profile', async () => {
        const before = await readDshProfileFingerprint(dir, homePatch)
        writeFileSync(homePatch, 'id: session-log-deepseek\ndisabled: true\n')
        expect(await readDshProfileFingerprint(dir, homePatch)).not.toBe(before)
    })

    it('reads a missing file as a value of its own, not as a failure', async () => {
        // present → absent must count as a change; the reader only returns
        // null when it itself fails, and null must never read as "changed".
        writeFileSync(join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9')
        const present = await readDshProfileFingerprint(dir, homePatch)
        rmSync(join(dir, 'pnpm-lock.yaml'))
        const absent = await readDshProfileFingerprint(dir, homePatch)
        expect(absent).not.toBe(present)
        expect(absent).not.toBeNull()

        const failing = vi.fn(async () => { throw new Error('EIO') })
        await expect(readDshProfileFingerprint(dir, homePatch, failing)).rejects.toThrow('EIO')
    })
})
