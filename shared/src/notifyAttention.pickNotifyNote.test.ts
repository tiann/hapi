import { describe, expect, it } from 'bun:test'
import { pickNotifyNote } from './notifyAttention'

describe('pickNotifyNote', () => {
    it('prefers a lone action or summary', () => {
        expect(pickNotifyNote({ action: 'Waiting on acme/app#42' })).toBe(
            'Waiting on acme/app#42'
        )
        expect(pickNotifyNote({ summary: 'Needs production approval' })).toBe(
            'Needs production approval'
        )
    })

    it('keeps both action and summary when they differ', () => {
        expect(pickNotifyNote({
            action: 'Waiting on acme/app#42',
            summary: 'Rollout also requires production approval'
        })).toBe(
            'Waiting on acme/app#42\nRollout also requires production approval'
        )
    })

    it('does not duplicate identical action and summary', () => {
        expect(pickNotifyNote({
            action: 'Waiting on review',
            summary: 'Waiting on review'
        })).toBe('Waiting on review')
    })
})
