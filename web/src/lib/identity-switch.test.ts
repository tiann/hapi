// @vitest-environment-options { "url": "http://hub.test/" }
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { queryClient } from '@/lib/query-client'
import { getAskUserQuestionDraft, saveAskUserQuestionDraft } from '@/lib/ask-user-question-drafts'
import { getQueuedEditRecovery, saveQueuedEditRecovery } from '@/lib/queued-edit-recovery'
import {
    identityChangeNeedsReload,
    readCredentialIdentity,
    readCredentialRecord,
    reconcileIdentityOnBoot,
    sharedCredentialOf,
    writeCredentialIdentity,
    readLastIdentityKey,
    readTabIdentityKey,
    writeLastIdentityKey,
    writeTabIdentityKey,
} from '@/lib/identity-switch'

const swCachePolicyMocks = vi.hoisted(() => ({ clearAuthenticatedApiCaches: vi.fn() }))
vi.mock('@/lib/swCachePolicy', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/lib/swCachePolicy')>()
    return { ...actual, clearAuthenticatedApiCaches: swCachePolicyMocks.clearAuthenticatedApiCaches }
})

const HUB = 'http://hub.test'
const ALICE = JSON.stringify(['cloudflareAccess', 'default', 'alice-sub', 'alice@example.com', '1'])
const BOB = JSON.stringify(['cloudflareAccess', 'work', 'bob-sub', 'bob@example.com', '1'])

function seedOutgoingStores() {
    saveAskUserQuestionDraft('shared:tool-1', {
        step: 1,
        selectedByQuestion: [[0]],
        otherSelectedByQuestion: [false],
        otherTextByQuestion: [''],
        fallbackText: 'alice answer',
    })
    saveQueuedEditRecovery('shared', {
        text: 'alice queued edit',
        pendingSchedule: null,
        composerTextAtEdit: '',
        pendingScheduleAtEdit: null,
    })
    sessionStorage.setItem('hapi:message-window:v2:alice-window', JSON.stringify({ messages: [] }))
    queryClient.setQueryData(['alice-only'], { owner: 'alice' })
}

describe('identity switch boot reconciliation', () => {
    beforeEach(() => {
        localStorage.clear()
        sessionStorage.clear()
        queryClient.clear()
        swCachePolicyMocks.clearAuthenticatedApiCaches.mockClear()
    })

    it('clears stores written by the previous identity before the next boot mounts', () => {
        writeLastIdentityKey(HUB, ALICE)
        writeTabIdentityKey(HUB, ALICE)
        seedOutgoingStores()

        // A late writer from the outgoing identity lands after the detection.
        saveAskUserQuestionDraft('shared:late-tool', {
            step: 1,
            selectedByQuestion: [[0]],
            otherSelectedByQuestion: [false],
            otherTextByQuestion: [''],
            fallbackText: 'alice late answer',
        })
        saveQueuedEditRecovery('late', {
            text: 'alice late edit',
            pendingSchedule: null,
            composerTextAtEdit: '',
            pendingScheduleAtEdit: null,
        })

        const onSharedClear = vi.fn()
        const cleared = reconcileIdentityOnBoot(HUB, BOB, queryClient, onSharedClear)

        expect(cleared).toBe(true)
        expect(getAskUserQuestionDraft('shared:tool-1')).toBeNull()
        expect(getAskUserQuestionDraft('shared:late-tool')).toBeNull()
        expect(getQueuedEditRecovery('shared')).toBeNull()
        expect(getQueuedEditRecovery('late')).toBeNull()
        expect(sessionStorage.getItem('hapi:message-window:v2:alice-window')).toBeNull()
        expect(queryClient.getQueryData(['alice-only'])).toBeUndefined()
        expect(readLastIdentityKey(HUB)).toBe(BOB)
        expect(readTabIdentityKey(HUB)).toBe(BOB)
        expect(swCachePolicyMocks.clearAuthenticatedApiCaches).toHaveBeenCalledTimes(1)
        expect(onSharedClear).toHaveBeenCalledTimes(1)
    })

    it('clears this tab\'s stores without the shared cache when a sibling tab already switched', () => {
        writeLastIdentityKey(HUB, BOB)
        writeTabIdentityKey(HUB, ALICE)
        seedOutgoingStores()

        const onSharedClear = vi.fn()
        const cleared = reconcileIdentityOnBoot(HUB, BOB, queryClient, onSharedClear)

        expect(cleared).toBe(true)
        expect(getAskUserQuestionDraft('shared:tool-1')).toBeNull()
        expect(getQueuedEditRecovery('shared')).toBeNull()
        expect(queryClient.getQueryData(['alice-only'])).toBeUndefined()
        expect(readLastIdentityKey(HUB)).toBe(BOB)
        expect(readTabIdentityKey(HUB)).toBe(BOB)
        expect(swCachePolicyMocks.clearAuthenticatedApiCaches).not.toHaveBeenCalled()
        expect(onSharedClear).not.toHaveBeenCalled()
    })

    it('does not clear again when both markers already name the boot identity', () => {
        writeLastIdentityKey(HUB, BOB)
        writeTabIdentityKey(HUB, BOB)
        seedOutgoingStores()

        const cleared = reconcileIdentityOnBoot(HUB, BOB, queryClient)

        expect(cleared).toBe(false)
        expect(getAskUserQuestionDraft('shared:tool-1')).not.toBeNull()
        expect(queryClient.getQueryData(['alice-only'])).toEqual({ owner: 'alice' })
        expect(swCachePolicyMocks.clearAuthenticatedApiCaches).not.toHaveBeenCalled()
    })

    it('defers clearing until an identity is actually known', () => {
        writeLastIdentityKey(HUB, ALICE)
        seedOutgoingStores()

        expect(reconcileIdentityOnBoot(HUB, undefined, queryClient)).toBe(false)
        expect(getAskUserQuestionDraft('shared:tool-1')).not.toBeNull()
        expect(readLastIdentityKey(HUB)).toBe(ALICE)
    })

    it('guards the reload so one detected switch navigates at most once', () => {
        writeTabIdentityKey(HUB, ALICE)
        expect(identityChangeNeedsReload(HUB, BOB)).toBe(true)

        reconcileIdentityOnBoot(HUB, BOB, queryClient)

        expect(identityChangeNeedsReload(HUB, BOB)).toBe(false)
    })
})

describe('credential record', () => {
    beforeEach(() => {
        localStorage.clear()
    })

    it('groups sign-ins by the place their tabs read them from', () => {
        expect(sharedCredentialOf('cloudflareAccess')).toBe('access')
        expect(sharedCredentialOf('accessToken')).toBe('stored')
        expect(sharedCredentialOf('passkey')).toBe('stored')
        expect(sharedCredentialOf('telegram')).toBeNull()
        expect(sharedCredentialOf(undefined)).toBeNull()
    })

    it('keeps one answer per hub and credential', () => {
        expect(readCredentialIdentity(HUB, 'access')).toBeUndefined()

        writeCredentialIdentity(HUB, 'access', ALICE)
        writeCredentialIdentity(HUB, 'stored', null)

        expect(readCredentialIdentity(HUB, 'access')).toBe(ALICE)
        expect(readCredentialIdentity(HUB, 'stored')).toBeNull()
        expect(readCredentialIdentity('http://other.test', 'access')).toBeUndefined()
    })

    it('changes the stored record on every answer, including a repeated one', () => {
        writeCredentialIdentity(HUB, 'access', ALICE)
        const first = readCredentialRecord(HUB, 'access')
        writeCredentialIdentity(HUB, 'access', ALICE)

        expect(readCredentialRecord(HUB, 'access')).not.toBe(first)
        expect(readCredentialIdentity(HUB, 'access')).toBe(ALICE)
    })

    it('treats a malformed record as no answer', () => {
        localStorage.setItem(`hapi:credential-identity:access:${HUB}`, 'not json')
        expect(readCredentialIdentity(HUB, 'access')).toBeUndefined()
    })
})
