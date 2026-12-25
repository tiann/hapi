import { describe, expect, it } from 'vitest'
import { parseMuseaiCommandOptions } from './museai'

describe('parseMuseaiCommandOptions', () => {
    it('forces remote mode and accepts an existing HAPI row', () => {
        expect(parseMuseaiCommandOptions([
            '--hapi-starting-mode', 'remote',
            '--existing-session-id', 'hapi-session'
        ])).toEqual({
            startingMode: 'remote',
            existingSessionId: 'hapi-session',
            museaiMode: undefined
        })
    })

    it('accepts a valid --museai-mode value', () => {
        expect(parseMuseaiCommandOptions(['--museai-mode', 'local_coding']))
            .toMatchObject({ museaiMode: 'local_coding', startingMode: 'remote' })
        expect(parseMuseaiCommandOptions(['--museai-mode', 'cloud_muse']))
            .toMatchObject({ museaiMode: 'cloud_muse', startingMode: 'remote' })
    })

    it('rejects an invalid --museai-mode value', () => {
        expect(() => parseMuseaiCommandOptions(['--museai-mode', 'not-a-real-mode']))
            .toThrow('Invalid --museai-mode value (expected cloud_muse or local_coding)')
    })

    it('rejects --museai-mode with no value, rather than silently treating it as unset', () => {
        // Regression: commandArgs[modeIndex + 1] is undefined when the flag
        // is the last argument, and `museaiMode &&` short-circuited on that
        // falsy value instead of surfacing a missing-value error — the same
        // convention every other flag in agentCommandOptions.ts already has.
        expect(() => parseMuseaiCommandOptions(['--museai-mode']))
            .toThrow('Missing --museai-mode value')
    })

    it('rejects an effort flag; Muse.ai effort is configured by the ACP server', () => {
        expect(() => parseMuseaiCommandOptions(['--effort', 'high']))
            .toThrow('Muse.ai effort is configured by the ACP server')
    })
})
