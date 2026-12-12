import { beforeEach, describe, expect, it } from 'vitest'
import {
    loadPreferredAgent,
    loadPreferredLaunchSettings,
    loadPreferredYoloMode,
    resolvePreferredLaunchSettings,
    savePreferredAgent,
    savePreferredLaunchSettings,
    savePreferredYoloMode,
    seedNewSessionFromPeerSpawnDefaults,
} from './preferences'

describe('NewSession preferences', () => {
    beforeEach(() => {
        localStorage.clear()
    })

    it('loads defaults when storage is empty', () => {
        expect(loadPreferredAgent()).toBe('claude')
        expect(loadPreferredYoloMode()).toBe(true)
    })

    it('loads saved values from storage', () => {
        localStorage.setItem('hapi:newSession:agent', 'codex')
        localStorage.setItem('hapi:newSession:yolo', 'true')

        expect(loadPreferredAgent()).toBe('codex')
        expect(loadPreferredYoloMode()).toBe(true)
    })

    it('falls back to default agent on invalid stored value', () => {
        localStorage.setItem('hapi:newSession:agent', 'unknown-agent')

        expect(loadPreferredAgent()).toBe('claude')
    })

    it('persists new values to storage', () => {
        savePreferredAgent('gemini')
        savePreferredYoloMode(true)

        expect(localStorage.getItem('hapi:newSession:agent')).toBe('gemini')
        expect(localStorage.getItem('hapi:newSession:yolo')).toBe('true')
    })

    it('round-trips launch settings per machine and agent', () => {
        savePreferredLaunchSettings('machine-1', 'codex', {
            effort: 'auto',
            modelReasoningEffort: 'xhigh',
            serviceTier: 'fast'
        })
        savePreferredLaunchSettings('machine-1', 'claude', {
            effort: 'high',
            modelReasoningEffort: 'default'
        })

        expect(loadPreferredLaunchSettings('machine-1', 'codex')).toEqual({
            effort: 'auto',
            modelReasoningEffort: 'xhigh',
            serviceTier: 'fast'
        })
        expect(loadPreferredLaunchSettings('machine-1', 'claude')).toEqual({
            effort: 'high',
            modelReasoningEffort: 'default'
        })
        expect(loadPreferredLaunchSettings('machine-2', 'codex')).toBeNull()
    })

    it('ignores model and permission mode remembered by older builds (#2063)', () => {
        localStorage.setItem(
            'hapi:newSession:launchSettings:v1:machine-1:claude',
            JSON.stringify({ model: 'auto', cursorSelectedBase: 'auto', effort: 'high', permissionMode: 'default' })
        )
        const loaded = loadPreferredLaunchSettings('machine-1', 'claude')
        expect(loaded).toEqual({ effort: 'high', modelReasoningEffort: 'default' })
        expect(resolvePreferredLaunchSettings('claude', loaded, 'yolo').permissionMode).toBe('bypassPermissions')
    })

    it('ignores malformed launch settings', () => {
        localStorage.setItem('hapi:newSession:launchSettings:v1:machine-1:codex', '{not-json')
        expect(loadPreferredLaunchSettings('machine-1', 'codex')).toBeNull()
    })

    it('drops an unknown Claude effort', () => {
        expect(resolvePreferredLaunchSettings('claude', { effort: 'ultra', modelReasoningEffort: 'default' }))
            .toEqual({ effort: 'auto', modelReasoningEffort: 'default', permissionMode: 'default' })
    })

    it('drops an OpenCode reasoning value that is not offered at launch', () => {
        expect(resolvePreferredLaunchSettings('opencode', { effort: 'auto', modelReasoningEffort: 'xhigh' }))
            .toEqual({ effort: 'auto', modelReasoningEffort: 'default', permissionMode: 'default' })
    })

    it('takes the permission mode from the hub, mapped to a launchable mode', () => {
        expect(resolvePreferredLaunchSettings('codex', null, 'yolo').permissionMode).toBe('yolo')
        expect(resolvePreferredLaunchSettings('claude', null, 'yolo').permissionMode).toBe('bypassPermissions')
        expect(resolvePreferredLaunchSettings('cursor', null, 'yolo').permissionMode).toBe('yolo')
        expect(resolvePreferredLaunchSettings('codex', null, 'read-only').permissionMode).toBe('read-only')
        expect(resolvePreferredLaunchSettings('codex', null, 'acceptEdits').permissionMode).toBe('default')
        expect(resolvePreferredLaunchSettings('codex', null).permissionMode).toBe('default')
        expect(resolvePreferredLaunchSettings('pi', null, 'yolo').permissionMode).toBe('default')
        expect(resolvePreferredLaunchSettings('pi', null, 'bypassPermissions').permissionMode).toBe('default')
        expect(resolvePreferredLaunchSettings('pi', null, 'yolo', 'codex').permissionMode).toBe('default')
        expect(resolvePreferredLaunchSettings('pi', null, 'yolo', 'pi').permissionMode).toBe('default')
        expect(resolvePreferredLaunchSettings('codex', null, 'yolo', 'pi').permissionMode).toBe('default')
        expect(resolvePreferredLaunchSettings('dsh', null, 'yolo').permissionMode).toBeUndefined()
    })

    it('seeds New Session agent and permission from hub peerSpawnDefaults', () => {
        expect(seedNewSessionFromPeerSpawnDefaults({
            agent: 'cursor',
            permissionMode: 'yolo',
            models: { claude: 'sonnet', cursor: 'auto' }
        })).toEqual({
            agent: 'cursor',
            yoloMode: true,
            permissionMode: 'yolo',
            model: 'auto'
        })

        expect(seedNewSessionFromPeerSpawnDefaults({
            agent: 'claude',
            permissionMode: 'bypassPermissions',
            models: { claude: 'opus' }
        })).toEqual({
            agent: 'claude',
            yoloMode: true,
            permissionMode: 'bypassPermissions',
            model: 'opus'
        })

        expect(seedNewSessionFromPeerSpawnDefaults({
            agent: 'codex',
            permissionMode: 'read-only',
            models: {}
        })).toEqual({
            agent: 'codex',
            yoloMode: false,
            permissionMode: 'read-only',
            model: undefined
        })
    })
})
