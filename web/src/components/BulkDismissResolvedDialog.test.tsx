import { describe, expect, it, vi } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { I18nProvider } from '@/lib/i18n-context'
import {
    BulkDismissResolvedDialog,
    filterStillHintedTargets,
    toResolvedHintTargets,
    type ResolvedHintTarget
} from '@/components/BulkDismissResolvedDialog'
import type { SessionSummary } from '@/types/api'

function makeSession(overrides: Partial<SessionSummary> & { id: string }): SessionSummary {
    return {
        active: true,
        thinking: false,
        activeAt: 1,
        updatedAt: 1,
        metadata: { name: overrides.id, path: '/tmp' },
        metadataVersion: 0,
        agentStateVersion: 0,
        todosUpdatedAt: 0,
        todoProgress: null,
        pendingRequestsCount: 0,
        pendingRequestKinds: [],
        pendingRequests: [],
        backgroundTaskCount: 0,
        futureScheduledMessageCount: 0,
        nextScheduledAt: null,
        attachedJob: null,
        attachedJobUpdatedAt: 0,
        model: null,
        effort: null,
        lastNotify: {
            status: 'blocked',
            at: 1000,
            note: `waiting on #${overrides.id}`
        },
        blockerResolutionHint: {
            at: 2000,
            reason: 'auto-resolved:tiann/hapi#1: appears resolved',
            observedAt: 1000,
            observedKey: 'notify:1000',
            observedStatus: 'blocked',
            observedNote: `waiting on #${overrides.id}`,
            id: '11111111-1111-4111-8111-111111111111',
            reopenable: false
        },
        ...overrides
    }
}

describe('toResolvedHintTargets', () => {
    it('keeps only blocked sessions that carry an advisory hint', () => {
        const hinted = makeSession({ id: 'a' })
        const plain = makeSession({ id: 'b', blockerResolutionHint: null })
        expect(toResolvedHintTargets([hinted, plain])).toEqual([
            expect.objectContaining({
                session: hinted,
                observedKey: 'notify:1000',
                observedAt: 1000
            })
        ])
    })
})

describe('filterStillHintedTargets', () => {
    it('drops a frozen target whose live hint id no longer matches', () => {
        const original = makeSession({
            id: 'a',
            blockerResolutionHint: {
                at: 2000,
                reason: 'auto-resolved:acme/app#42: appears resolved',
                observedAt: 1000,
                observedKey: 'notify:1000',
                observedStatus: 'blocked',
                observedNote: 'waiting on #a',
                id: '11111111-1111-4111-8111-111111111111',
                reopenable: false
            }
        })
        const snapshot = toResolvedHintTargets([original])
        const replaced = makeSession({
            id: 'a',
            blockerResolutionHint: {
                at: 3000,
                reason: 'auto-resolved:other/repo#42: appears resolved',
                observedAt: 1000,
                observedKey: 'notify:1000',
                observedStatus: 'blocked',
                observedNote: 'waiting on #a',
                id: '22222222-2222-4222-8222-222222222222',
                reopenable: false
            }
        })
        expect(filterStillHintedTargets(snapshot, [replaced])).toEqual([])
    })
})

describe('BulkDismissResolvedDialog', () => {
    it('lists every target before confirm and dismisses only after confirm', async () => {
        const targets: ResolvedHintTarget[] = toResolvedHintTargets([
            makeSession({ id: 'one', metadata: { name: 'Session One', path: '/tmp' } }),
            makeSession({ id: 'two', metadata: { name: 'Session Two', path: '/tmp' } })
        ])
        const onConfirm = vi.fn(async () => undefined)
        const onClose = vi.fn()

        render(
            <I18nProvider>
                <BulkDismissResolvedDialog
                    isOpen
                    targets={targets}
                    onClose={onClose}
                    onConfirm={onConfirm}
                />
            </I18nProvider>
        )

        expect(screen.getByTestId('bulk-dismiss-resolved-list').children).toHaveLength(2)
        expect(screen.getByText('Session One')).toBeTruthy()
        expect(screen.getByText('Session Two')).toBeTruthy()
        expect(onConfirm).not.toHaveBeenCalled()

        fireEvent.click(screen.getByTestId('bulk-dismiss-resolved-confirm'))
        await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1))
        expect(onConfirm).toHaveBeenCalledWith(targets)
        await waitFor(() => expect(onClose).toHaveBeenCalled())
    })

    it('shows the footer note and the verified dependency the hub checked', () => {
        const targets: ResolvedHintTarget[] = toResolvedHintTargets([
            makeSession({
                id: 'one',
                metadata: { name: 'Session One', path: '/tmp' },
                lastNotify: {
                    status: 'blocked',
                    at: 1000,
                    note: 'Waiting on #42'
                },
                blockerResolutionHint: {
                    at: 2000,
                    reason: 'auto-resolved:acme/app#42: appears resolved',
                    observedAt: 1000,
                    observedKey: 'notify:1000',
                    observedStatus: 'blocked',
                    observedNote: 'Waiting on #42',
                    id: '11111111-1111-4111-8111-111111111111',
                    reopenable: false
                }
            })
        ])

        render(
            <I18nProvider>
                <BulkDismissResolvedDialog
                    isOpen
                    targets={targets}
                    onClose={() => undefined}
                    onConfirm={async () => undefined}
                />
            </I18nProvider>
        )

        expect(screen.getByText('Waiting on #42')).toBeTruthy()
        expect(screen.getByText('auto-resolved:acme/app#42: appears resolved')).toBeTruthy()
    })

    it('freezes the target list at open so live hint arrivals stay out of the batch', async () => {
        const initial = toResolvedHintTargets([
            makeSession({ id: 'one', metadata: { name: 'Session One', path: '/tmp' } })
        ])
        const lateArrival = toResolvedHintTargets([
            makeSession({ id: 'one', metadata: { name: 'Session One', path: '/tmp' } }),
            makeSession({ id: 'two', metadata: { name: 'Session Two', path: '/tmp' } })
        ])
        const onConfirm = vi.fn(async () => undefined)

        const { rerender } = render(
            <I18nProvider>
                <BulkDismissResolvedDialog
                    isOpen
                    targets={initial}
                    onClose={() => undefined}
                    onConfirm={onConfirm}
                />
            </I18nProvider>
        )

        expect(screen.getByTestId('bulk-dismiss-resolved-list').children).toHaveLength(1)

        rerender(
            <I18nProvider>
                <BulkDismissResolvedDialog
                    isOpen
                    targets={lateArrival}
                    onClose={() => undefined}
                    onConfirm={onConfirm}
                />
            </I18nProvider>
        )

        expect(screen.getByTestId('bulk-dismiss-resolved-list').children).toHaveLength(1)
        expect(screen.queryByText('Session Two')).toBeNull()

        fireEvent.click(screen.getByTestId('bulk-dismiss-resolved-confirm'))
        await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1))
        expect(onConfirm).toHaveBeenCalledWith(initial)
    })
})
