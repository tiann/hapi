// @vitest-environment-options { "url": "http://hub.test/" }
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { queryClient } from '@/lib/query-client'
import { getAskUserQuestionDraft, saveAskUserQuestionDraft } from '@/lib/ask-user-question-drafts'
import { getQueuedEditRecovery, saveQueuedEditRecovery } from '@/lib/queued-edit-recovery'
import {
    identityChangeNeedsReload,
    reconcileIdentityOnBoot,
    readLastIdentityKey,
    writeLastIdentityKey,
} from '@/lib/identity-switch'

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
    })

    it('clears stores written by the previous identity before the next boot mounts', () => {
        writeLastIdentityKey(HUB, ALICE)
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

        const onCleared = vi.fn()
        const cleared = reconcileIdentityOnBoot(HUB, BOB, queryClient, onCleared)

        expect(cleared).toBe(true)
        expect(getAskUserQuestionDraft('shared:tool-1')).toBeNull()
        expect(getAskUserQuestionDraft('shared:late-tool')).toBeNull()
        expect(getQueuedEditRecovery('shared')).toBeNull()
        expect(getQueuedEditRecovery('late')).toBeNull()
        expect(sessionStorage.getItem('hapi:message-window:v2:alice-window')).toBeNull()
        expect(queryClient.getQueryData(['alice-only'])).toBeUndefined()
        expect(readLastIdentityKey(HUB)).toBe(BOB)
        expect(onCleared).toHaveBeenCalledTimes(1)
    })

    it('does not clear again when the boot identity matches the marker', () => {
        writeLastIdentityKey(HUB, BOB)
        seedOutgoingStores()

        const onCleared = vi.fn()
        const cleared = reconcileIdentityOnBoot(HUB, BOB, queryClient, onCleared)

        expect(cleared).toBe(false)
        expect(getAskUserQuestionDraft('shared:tool-1')).not.toBeNull()
        expect(queryClient.getQueryData(['alice-only'])).toEqual({ owner: 'alice' })
        expect(onCleared).not.toHaveBeenCalled()
    })

    it('defers clearing until an identity is actually known', () => {
        writeLastIdentityKey(HUB, ALICE)
        seedOutgoingStores()

        expect(reconcileIdentityOnBoot(HUB, undefined, queryClient)).toBe(false)
        expect(getAskUserQuestionDraft('shared:tool-1')).not.toBeNull()
        expect(readLastIdentityKey(HUB)).toBe(ALICE)
    })

    it('guards the reload so one detected switch navigates at most once', () => {
        writeLastIdentityKey(HUB, ALICE)
        expect(identityChangeNeedsReload(HUB, BOB)).toBe(true)

        reconcileIdentityOnBoot(HUB, BOB, queryClient)

        expect(identityChangeNeedsReload(HUB, BOB)).toBe(false)
    })
})
