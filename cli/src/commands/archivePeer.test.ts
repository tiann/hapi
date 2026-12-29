import { describe, expect, it } from 'vitest'
import { parseArchivePeerArgs } from './archivePeer'

describe('parseArchivePeerArgs', () => {
    it('parses a session id prefix', () => {
        expect(parseArchivePeerArgs(['abc12345'])).toEqual({
            help: false,
            sessionIdPrefix: 'abc12345'
        })
    })

    it('parses --help / -h', () => {
        expect(parseArchivePeerArgs(['--help'])).toEqual({ help: true })
        expect(parseArchivePeerArgs(['-h'])).toEqual({ help: true })
    })

    it('rejects unknown flags and extra positional args', () => {
        expect(() => parseArchivePeerArgs(['--unknown'])).toThrow(/unexpected flag/)
        expect(() => parseArchivePeerArgs(['abc', 'def'])).toThrow(/unexpected arg/)
    })
})
