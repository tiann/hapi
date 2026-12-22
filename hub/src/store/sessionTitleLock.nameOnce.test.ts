import { afterEach, describe, expect, it } from 'bun:test'
import {
    metadataHasDurableTitle,
    preserveSessionTitle,
    setNameOnceTitlePolicyEnabled
} from './sessionTitleLock'

afterEach(() => {
    setNameOnceTitlePolicyEnabled(false)
})

describe('name_once agent title policy', () => {
    it('treats name and summary as durable, not promptTitle', () => {
        expect(metadataHasDurableTitle({ promptTitle: 'First prompt' })).toBe(false)
        expect(metadataHasDurableTitle({ name: 'Spawned' })).toBe(true)
        expect(metadataHasDurableTitle({ summary: { text: 'Native' } })).toBe(true)
    })

    it('auto-locks the first agent title on an untitled session', () => {
        setNameOnceTitlePolicyEnabled(true)
        const next = preserveSessionTitle(
            { path: '/p', host: 'h' },
            { path: '/p', host: 'h', name: 'First title' }
        )
        expect(next).toMatchObject({
            name: 'First title',
            titleLocked: true,
            titleLockSource: 'name_once'
        })
    })

    it('keeps legacy padlocks stamped as user when name_once turns on', () => {
        setNameOnceTitlePolicyEnabled(true)
        const next = preserveSessionTitle(
            { path: '/p', host: 'h', name: 'Pinned', titleLocked: true },
            { path: '/p', host: 'h', name: 'Pinned', thinking: true }
        )
        expect(next).toMatchObject({
            name: 'Pinned',
            titleLocked: true,
            titleLockSource: 'user'
        })
    })

    it('does not consume the agent naming shot on spawn --name create', () => {
        setNameOnceTitlePolicyEnabled(true)
        const next = preserveSessionTitle(null, {
            path: '/p', host: 'h', name: 'Peer #271: name once'
        })
        expect(next).toMatchObject({ name: 'Peer #271: name once' })
        expect(next).not.toHaveProperty('titleLocked', true)
    })

    it('does not re-lock an unlocked durable title on ordinary agent metadata updates', () => {
        setNameOnceTitlePolicyEnabled(true)
        const unlocked = {
            path: '/p', host: 'h', name: 'Original', active: true
        }
        const heartbeat = preserveSessionTitle(
            unlocked,
            { path: '/p', host: 'h', name: 'Original', active: true, thinking: true }
        )
        expect(heartbeat).toMatchObject({ name: 'Original', thinking: true })
        expect(heartbeat).not.toHaveProperty('titleLocked', true)
    })

    it('does not treat summary.text alone as consuming the agent naming shot', () => {
        setNameOnceTitlePolicyEnabled(true)
        const withSummary = preserveSessionTitle(
            { path: '/p', host: 'h' },
            { path: '/p', host: 'h', summary: { text: 'Hub auto title' } }
        )
        expect(withSummary).toMatchObject({ summary: { text: 'Hub auto title' } })
        expect(withSummary).not.toHaveProperty('titleLocked', true)
    })

    it('blocks further agent renames once locked, but unlock allows one more then re-locks', () => {
        setNameOnceTitlePolicyEnabled(true)
        const locked = preserveSessionTitle(
            { path: '/p', host: 'h', name: 'Original', titleLocked: true },
            { path: '/p', host: 'h', name: 'Agent rewrite' }
        )
        expect(locked).toMatchObject({ name: 'Original', titleLocked: true })

        const unlocked = preserveSessionTitle(
            { path: '/p', host: 'h', name: 'Original', titleLocked: true },
            { path: '/p', host: 'h', name: 'Original' },
            { allowTitleUpdate: true, titleLocked: false }
        )
        expect(unlocked).toMatchObject({ name: 'Original' })
        expect(unlocked).not.toHaveProperty('titleLocked', true)

        const renamed = preserveSessionTitle(
            unlocked,
            { path: '/p', host: 'h', name: 'Better title' }
        )
        expect(renamed).toMatchObject({ name: 'Better title', titleLocked: true })
    })

    it('does not consume the agent shot on spawn-style rename (titleLocked omitted)', () => {
        // spawnPeer PATCHes { name } via renameSession with no titleLocked field.
        // That must stay unlocked so the agent still gets one content-based naming (#372).
        setNameOnceTitlePolicyEnabled(true)
        const spawned = preserveSessionTitle(
            { path: '/p', host: 'h' },
            { path: '/p', host: 'h', name: '372 live-verify spawn label' },
            { allowTitleUpdate: true }
        )
        expect(spawned).toMatchObject({ name: '372 live-verify spawn label' })
        expect(spawned).not.toHaveProperty('titleLocked', true)

        const named = preserveSessionTitle(
            spawned,
            { path: '/p', host: 'h', name: '372 content-based name once' }
        )
        expect(named).toMatchObject({
            name: '372 content-based name once',
            titleLocked: true,
            titleLockSource: 'name_once'
        })
    })

    it('locks when the rename dialog explicitly sets the padlock under name_once', () => {
        setNameOnceTitlePolicyEnabled(true)
        const next = preserveSessionTitle(
            { path: '/p', host: 'h' },
            { path: '/p', host: 'h', name: 'Manual' },
            { allowTitleUpdate: true, titleLocked: true }
        )
        expect(next).toMatchObject({
            name: 'Manual',
            titleLocked: true,
            titleLockSource: 'user'
        })
    })

    it('preserves the current lock when titleLocked is omitted on allowTitleUpdate', () => {
        // Omit = preserve (not lock). Covers spawnPeer, board briefing rename
        // (web/src/router.tsx), and any future client that PATCHes {name} alone.
        setNameOnceTitlePolicyEnabled(true)
        const stayUnlocked = preserveSessionTitle(
            { path: '/p', host: 'h', name: 'spawn' },
            { path: '/p', host: 'h', name: 'Briefing title' },
            { allowTitleUpdate: true }
        )
        expect(stayUnlocked).not.toHaveProperty('titleLocked', true)

        const stayLocked = preserveSessionTitle(
            { path: '/p', host: 'h', name: 'Pinned', titleLocked: true, titleLockSource: 'user' },
            { path: '/p', host: 'h', name: 'Still pinned' },
            { allowTitleUpdate: true }
        )
        expect(stayLocked).toMatchObject({
            name: 'Still pinned',
            titleLocked: true,
            titleLockSource: 'user'
        })
    })

    it('does not auto-lock when policy is allow_rename', () => {
        setNameOnceTitlePolicyEnabled(false)
        const next = preserveSessionTitle(
            { path: '/p', host: 'h' },
            { path: '/p', host: 'h', name: 'Agent' }
        )
        expect(next).toMatchObject({ name: 'Agent' })
        expect(next).not.toHaveProperty('titleLocked', true)
    })

    it('ignores name_once locks after switching back to allow_rename', () => {
        setNameOnceTitlePolicyEnabled(false)
        const next = preserveSessionTitle(
            {
                path: '/p',
                host: 'h',
                name: 'Named once',
                titleLocked: true,
                titleLockSource: 'name_once'
            },
            { path: '/p', host: 'h', name: 'Agent rename after policy off' }
        )
        expect(next).toMatchObject({ name: 'Agent rename after policy off' })
        expect(next).not.toHaveProperty('titleLocked', true)
    })

    it('still enforces explicit user locks under allow_rename', () => {
        setNameOnceTitlePolicyEnabled(false)
        const next = preserveSessionTitle(
            {
                path: '/p',
                host: 'h',
                name: 'Pinned',
                titleLocked: true,
                titleLockSource: 'user'
            },
            { path: '/p', host: 'h', name: 'Should not stick' }
        )
        expect(next).toMatchObject({
            name: 'Pinned',
            titleLocked: true,
            titleLockSource: 'user'
        })
    })

    it('records an explicit padlock click as a user lock even over a raced name_once stamp', () => {
        setNameOnceTitlePolicyEnabled(true)
        const next = preserveSessionTitle(
            {
                path: '/p',
                host: 'h',
                name: 'Original',
                titleLocked: true,
                titleLockSource: 'name_once'
            },
            { path: '/p', host: 'h', name: 'Edited by user' },
            { allowTitleUpdate: true, titleLocked: true }
        )
        expect(next).toMatchObject({
            name: 'Edited by user',
            titleLocked: true,
            titleLockSource: 'user'
        })
    })

    it('does not consume the naming shot on hub title carry-forward', () => {
        setNameOnceTitlePolicyEnabled(true)
        const next = preserveSessionTitle(
            { path: '/p', host: 'h' },
            { path: '/p', host: 'h', name: 'Carried from prior row' },
            { hubTitleTransfer: true }
        )
        expect(next).toMatchObject({ name: 'Carried from prior row' })
        expect(next).not.toHaveProperty('titleLocked', true)
    })

    it('hub title carry-forward still protects a locked source title', () => {
        setNameOnceTitlePolicyEnabled(true)
        const next = preserveSessionTitle(
            {
                path: '/p',
                host: 'h',
                name: 'Source pinned',
                titleLocked: true,
                titleLockSource: 'user'
            },
            { path: '/p', host: 'h', name: 'Replacement already named' },
            { hubTitleTransfer: true }
        )
        expect(next).toMatchObject({
            name: 'Source pinned',
            titleLocked: true,
            titleLockSource: 'user'
        })
    })
})
