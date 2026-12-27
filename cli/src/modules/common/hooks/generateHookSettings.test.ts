import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildHookSettings, buildReadRule, buildReadRules } from './generateHookSettings'

describe('buildHookSettings', () => {
    it('observes automatic compaction in both remote and local settings', () => {
        const settings = buildHookSettings('forward-cmd')
        expect(Object.keys(settings.hooks)).toEqual(['SessionStart', 'PreCompact'])
        expect(settings.hooks.SessionStart[0].hooks[0].command).toBe('forward-cmd')
        for (const settings of [buildHookSettings('forward-cmd'), buildHookSettings('forward-cmd', undefined, true, true)]) {
            expect(settings.hooks).toHaveProperty('PreCompact', [{
                matcher: 'auto',
                hooks: [{ type: 'command', command: 'forward-cmd' }]
            }])
        }
    })

    it('adds permission-mode-carrying hooks when trackPermissionMode is set', () => {
        const settings = buildHookSettings('forward-cmd', undefined, true)
        expect(settings.hooks.UserPromptSubmit?.[0].hooks[0].command).toBe('forward-cmd')
        expect(settings.hooks.PreToolUse?.[0].matcher).toBe('*')
        expect(settings.hooks.PreToolUse?.[0].hooks[0].command).toBe('forward-cmd')
        expect(settings.hooks.PostModelSwitch?.[0].hooks[0].command).toBe('forward-cmd')
    })
})

describe('buildHookSettings local approvals', () => {
    it('adds a long-lived PermissionRequest hook and observation-only lifecycle hooks', () => {
        const settings = buildHookSettings('forward-cmd', undefined, false, true)
        expect(settings.hooks.PermissionRequest?.[0].matcher).toBe('*')
        expect(settings.hooks.PreToolUse?.[0].hooks[0].timeout).toBeUndefined()
        expect(settings.hooks.PostToolUse).toBeDefined()
        expect(settings.hooks.PostToolUseFailure).toBeDefined()
        expect(settings.hooks.SessionEnd).toBeDefined()
        expect(settings.hooks.Stop).toBeDefined()
        expect(settings.hooks.StopFailure).toBeDefined()
        expect(buildHookSettings('forward-cmd', undefined, true, false).hooks.Stop).toBeUndefined()
        expect(settings.hooks.PermissionRequest?.[0].hooks[0]).toEqual({
            type: 'command',
            command: 'forward-cmd',
            timeout: 3600
        })
    })
})

describe('buildHookSettings readable directories', () => {
    let root: string

    beforeEach(() => {
        root = realpathSync(mkdtempSync(join(tmpdir(), 'hapi-read-rules-')))
    })

    afterEach(() => {
        rmSync(root, { recursive: true, force: true })
    })

    it('grants read-only access and nothing else', () => {
        const directory = join(root, 'hapi-blobs')
        const settings = buildHookSettings('forward-cmd', undefined, true, true, [directory])
        expect(settings.permissions).toEqual({ allow: [buildReadRule(directory)] })
    })

    it('also covers the real location when the parent is a symlink', () => {
        mkdirSync(join(root, 'real'))
        symlinkSync(join(root, 'real'), join(root, 'link'), 'junction')
        expect(buildReadRules(join(root, 'link', 'hapi-blobs'))).toEqual([
            buildReadRule(join(root, 'link', 'hapi-blobs')),
            buildReadRule(join(root, 'real', 'hapi-blobs'))
        ])
    })

    it('does not follow a symlink in place of the directory itself', () => {
        mkdirSync(join(root, 'elsewhere'))
        const directory = join(root, 'hapi-blobs')
        symlinkSync(join(root, 'elsewhere'), directory, 'junction')
        expect(buildReadRules(directory)).toEqual([buildReadRule(directory)])
    })

    it('keeps the literal rule when the parent cannot be resolved', () => {
        const directory = join(root, 'missing', 'hapi-blobs')
        expect(buildReadRules(directory)).toEqual([buildReadRule(directory)])
    })

    it('omits permissions when no directory is given', () => {
        expect(buildHookSettings('forward-cmd')).not.toHaveProperty('permissions')
    })

    it.each([
        ['/var/folders/l2/abc/T/hapi-blobs', 'Read(//var/folders/l2/abc/T/hapi-blobs/**)'],
        ['/tmp/hapi-blobs/', 'Read(//tmp/hapi-blobs/**)'],
        ['C:\\Users\\me\\AppData\\Local\\Temp\\hapi-blobs', 'Read(//c/Users/me/AppData/Local/Temp/hapi-blobs/**)']
    ])('anchors %s as an absolute rule', (directory, rule) => {
        expect(buildReadRule(directory)).toBe(rule)
    })
})
