import { describe, expect, it } from 'vitest'
import { parseHermesCommandOptions } from './hermes'

describe('parseHermesCommandOptions', () => {
    it('defaults to remote mode and accepts Hermes permission modes and model', () => {
        expect(parseHermesCommandOptions([
            '--permission-mode', 'acceptEdits',
            '--model', 'openrouter:anthropic/claude-sonnet-4'
        ])).toMatchObject({
            startingMode: 'remote',
            permissionMode: 'acceptEdits',
            model: 'openrouter:anthropic/claude-sonnet-4'
        })
    })

    it('maps --yolo to yolo permission mode', () => {
        expect(parseHermesCommandOptions(['--yolo'])).toMatchObject({
            startingMode: 'remote',
            permissionMode: 'yolo'
        })
    })

    it('rejects local starting mode and reasoning effort flags', () => {
        expect(() => parseHermesCommandOptions(['--hapi-starting-mode', 'local'])).toThrow(/remote/i)
        expect(() => parseHermesCommandOptions(['--effort', 'high'])).toThrow(/effort/i)
        expect(() => parseHermesCommandOptions(['--model-reasoning-effort', 'high'])).toThrow(/effort/i)
    })
})
