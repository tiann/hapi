import { describe, expect, it } from 'vitest'
import { isLongMessage } from './longMessage'

describe('isLongMessage', () => {
    it('triggers above 4,000 characters or 40 lines', () => {
        expect(isLongMessage('a'.repeat(4000))).toBe(false)
        expect(isLongMessage('a'.repeat(4001))).toBe(true)
        expect(isLongMessage(Array(40).fill('x').join('\n'))).toBe(false)
        expect(isLongMessage(Array(41).fill('x').join('\n'))).toBe(true)
    })
})
