import { describe, expect, it } from 'bun:test'
import { formatToolArgumentsDetailed } from './toolArgs'

describe('formatToolArgumentsDetailed', () => {
    it('does not cut an emoji in half when truncating an argument', () => {
        const command = `echo ${'a'.repeat(141)}😀 done`
        expect(formatToolArgumentsDetailed('Bash', { command })).toBe(`Command: echo ${'a'.repeat(141)}...`)
    })
})
