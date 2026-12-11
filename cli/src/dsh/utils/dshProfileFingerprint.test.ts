import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readDshLaunchFingerprint, readDshProfileFingerprint, resolveDshHomePatchPath, resolveDshProfileDir } from './dshProfileFingerprint'

describe('resolveDshProfileDir', () => {
    it('defaults to the acp profile under the dsh home', () => {
        expect(resolveDshProfileDir({}, '/home/tester')).toBe('/home/tester/.dsh/profiles/acp')
    })

    it('prefers an explicit HAPI_DSH_PROFILE_DIR', () => {
        expect(resolveDshProfileDir({ HAPI_DSH_PROFILE_DIR: ' /custom/profile ' }, '/home/tester')).toBe('/custom/profile')
    })

    it('uses DSH_HOME and the actual CLI profile rather than the inherited DSH_PROFILE', () => {
        expect(resolveDshProfileDir({ DSH_HOME: '~/isolated', DSH_PROFILE: 'wrong', HAPI_DSH_ACP_ARGS_JSON: '["--profile=canary"]' }, '/home/tester'))
            .toBe('/home/tester/isolated/profiles/canary')
    })

    it('finds the home-level overlay under the default dsh home, or under $DSH_HOME', () => {
        expect(resolveDshHomePatchPath({}, '/home/tester')).toBe('/home/tester/.dsh/cordis.patch.yml')
        expect(resolveDshHomePatchPath({ DSH_HOME: '/opt/dsh-home' }, '/home/tester')).toBe('/opt/dsh-home/cordis.patch.yml')
    })
})

describe('DshProfileFingerprint', () => {
    let dir = ''
    let fixture = ''
    let homePatch = ''
    beforeEach(() => {
        fixture = mkdtempSync(join(tmpdir(), 'hapi-dsh-fingerprint-'))
        dir = join(fixture, 'profile')
        mkdirSync(dir)
        const home = join(fixture, 'home')
        mkdirSync(home)
        homePatch = join(home, 'cordis.patch.yml')
    })
    afterEach(() => { rmSync(fixture, { recursive: true, force: true }) })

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
        writeFileSync(join(dir, 'README.md'), 'notes')
        writeFileSync(join(dir, 'cordis.yml'), 'regenerated empty root')
        expect(await readDshProfileFingerprint(dir, homePatch)).toBe(before)
    })

    it('counts the home-level overlay, which dsh composes after the profile', async () => {
        const before = await readDshProfileFingerprint(dir, homePatch)
        writeFileSync(homePatch, 'id: session-log-deepseek\ndisabled: true\n')
        expect(await readDshProfileFingerprint(dir, homePatch)).not.toBe(before)
    })

    it.skipIf(process.platform === 'win32')('detects an npm upgrade even when the executable and its symlink are unchanged', async () => {
        const root = join(dir, 'lib', 'node_modules', '@deepseek-ai', 'dsh')
        mkdirSync(join(root, 'lib'), { recursive: true })
        mkdirSync(join(dir, 'bin'))
        const executable = join(root, 'lib', 'bin.js')
        writeFileSync(executable, '#!/usr/bin/env node\n')
        chmodSync(executable, 0o755)
        symlinkSync(executable, join(dir, 'bin', 'dsh'))
        const read = () => readDshLaunchFingerprint({ PATH: join(dir, 'bin'), DSH_HOME: dir }, { cwd: fixture })
        const manifest = join(root, 'package.json')
        writeFileSync(manifest, '{"name":"@deepseek-ai/dsh","version":"0.2.2-rc.5"}')
        const before = await read()
        expect(await read()).toBe(before)
        writeFileSync(manifest, '{"name":"@deepseek-ai/dsh","version":"0.2.2-rc.6"}')
        const after = await read()
        expect(after).not.toBe(before)
        const replacement = join(root, 'lib', 'bin-next.js')
        writeFileSync(replacement, '#!/usr/bin/env node\n', { mode: 0o755 })
        renameSync(replacement, executable)
        expect(await read()).not.toBe(after)
    })

    it('detects actual CLI overlays and locks out a half-installed graph', async () => {
        const extra = join(dir, 'my.patch.yml')
        const profile = join(dir, 'profiles', 'canary')
        const read = () => readDshLaunchFingerprint({
            DSH_HOME: dir, PATH: '', HAPI_DSH_ACP_ARGS_JSON: JSON.stringify(['--profile=canary', '--patch', extra]),
        }, { cwd: fixture })
        mkdirSync(profile, { recursive: true })
        const before = await read()
        writeFileSync(extra, 'v2')
        expect(await read()).not.toBe(before)
        writeFileSync(join(profile, 'package.json.lock'), '1\n')
        expect(await read()).toBeNull()
        rmSync(join(profile, 'package.json.lock'))
        const expected = await read()
        mkdirSync(join(profile, 'node_modules', '.pnpm'), { recursive: true })
        writeFileSync(join(profile, 'node_modules', '.pnpm', 'lock.yaml'), 'new graph')
        const installed = await read()
        expect(installed).not.toBe(expected)
        writeFileSync(join(profile, '.hapi-reload'), 'local build 2\n')
        expect(await read()).not.toBe(installed)
    })

    it('checks the compatibility lock only in the active profile', async () => {
        const home = join(fixture, 'home')
        const inactiveProfile = join(home, 'profiles', 'acp')
        mkdirSync(inactiveProfile, { recursive: true })
        const env = { PATH: '', DSH_HOME: home, HAPI_DSH_PROFILE_DIR: dir }
        const read = () => readDshLaunchFingerprint(env, { cwd: fixture })
        const before = await read()
        expect(before).not.toBeNull()
        writeFileSync(join(home, 'compatibility.json.lock'), '1\n')
        writeFileSync(join(inactiveProfile, 'compatibility.json.lock'), '1\n')
        expect(await read()).toBe(before)

        const activeLock = join(dir, 'compatibility.json.lock')
        writeFileSync(activeLock, '1\n')
        writeFileSync(join(dir, 'compatibility.json'), '{}\n')
        expect(await read()).toBeNull()
        rmSync(activeLock)
        expect(await read()).toEqual(expect.any(String))
        expect(await read()).not.toBe(before)
    })

    it('uses the actual spawn cwd for the project .env, relative home and CLI overlays', async () => {
        const cwd = join(fixture, 'workspace')
        mkdirSync(cwd)
        const env = {
            PATH: '', DSH_HOME: '../home',
            HAPI_DSH_ACP_ARGS_JSON: JSON.stringify(['--profile', 'acp', '--patch=extra.yml', '--config', 'config.yml']),
        }
        const read = () => readDshLaunchFingerprint(env, { cwd })
        const initial = await read()
        expect(initial).not.toBeNull()
        // The child's workspace and home can both differ from HAPI's cwd.
        writeFileSync(join(fixture, '.env'), 'TEST_CONFIG=not-a-launch-input\n')
        expect(await read()).toBe(initial)
        let before = initial
        for (const path of [join(cwd, '.env'), join(fixture, 'home', '.env'), join(cwd, 'extra.yml'), join(cwd, 'config.yml')]) {
            writeFileSync(path, 'TEST_CONFIG=synthetic\n')
            const after = await read()
            expect(after).not.toBeNull()
            expect(after).not.toBe(before)
            expect(await read()).toBe(after)
            before = after
        }
    })

    it('uses process.cwd() when no spawn cwd is specified', async () => {
        const env = { PATH: '', DSH_HOME: join(fixture, 'home') }
        const explicit = await readDshLaunchFingerprint(env, { cwd: fixture })
        const cwd = vi.spyOn(process, 'cwd').mockReturnValue(fixture)
        try {
            expect(await readDshLaunchFingerprint(env)).toBe(explicit)
            writeFileSync(join(fixture, '.env'), 'TEST_CONFIG=synthetic\n')
            expect(await readDshLaunchFingerprint(env)).not.toBe(explicit)
        } finally {
            cwd.mockRestore()
        }
    })

    it.skipIf(process.platform === 'win32')('resolves spawn commands and relative PATH entries against the spawn cwd', async () => {
        const home = join(fixture, 'home')
        const wrapper = join(fixture, 'tool', 'hapi-dsh-fixture')
        mkdirSync(join(fixture, 'tool'))
        const inputs = [
            { DSH_HOME: home, PATH: '', HAPI_DSH_ACP_COMMAND: './tool/hapi-dsh-fixture' },
            { DSH_HOME: home, PATH: 'tool', HAPI_DSH_ACP_COMMAND: 'hapi-dsh-fixture' },
        ]
        const readBoth = () => Promise.all(inputs.map(env => readDshLaunchFingerprint(env, { cwd: fixture })))
        const before = await readBoth()
        writeFileSync(wrapper, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
        const after = await readBoth()
        expect(after[0]).not.toBe(before[0])
        expect(after[1]).not.toBe(before[1])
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
