import { describe, expect, it } from 'bun:test'
import { BackgroundTaskSchema } from './schemas'
import {
    BackgroundWorkRefSchema,
    findClaudeBackgroundLaunchId,
    findClaudeMovedToBackgroundId,
    mergeBackgroundWorkRef
} from './backgroundWork'

const validRef = {
    moment: 'complete',
    terminal: { status: 'exited', exitCode: 0 },
    nativeId: 'bash_1'
}

describe('background work wire contract', () => {
    it('accepts a valid background descriptor', () => {
        expect(BackgroundWorkRefSchema.parse(validRef)).toEqual(validRef)
    })

    it('rejects an unknown moment', () => {
        expect(() => BackgroundWorkRefSchema.parse({ ...validRef, moment: 'Started' })).toThrow()
    })

    it('keeps a call id on a background task snapshot', () => {
        const legacy = { id: 'bash_1', type: 'local_bash', description: 'run dev' }

        expect(BackgroundTaskSchema.parse(legacy)).toEqual(legacy)
        expect(BackgroundTaskSchema.parse({ ...legacy, callId: 'call-1' })).toEqual({ ...legacy, callId: 'call-1' })
        expect(() => BackgroundTaskSchema.parse({ ...legacy, callId: 42 })).toThrow()
    })
})

describe('Claude background launch grammar', () => {
    it('recognizes both launch notices and only their native id shapes', () => {
        expect(findClaudeBackgroundLaunchId('Command running in background with ID: bash_1')).toBe('bash_1')
        expect(findClaudeBackgroundLaunchId('Command running in background with ID: 7f3a2c1')).toBe('7f3a2c1')
        expect(findClaudeBackgroundLaunchId('Command was moved to the background (ID: bg-2).')).toBe('bg-2')
        expect(findClaudeBackgroundLaunchId('Command was moved to the background (ID: 0a4b8e2).')).toBe('0a4b8e2')
        expect(findClaudeBackgroundLaunchId(
            'Command did not complete within its 120s timeout and was moved to the background (ID: bwya3n71u).'
        )).toBe('bwya3n71u')
        expect(findClaudeMovedToBackgroundId(
            'Command did not complete within its 120s timeout and was moved to the background (ID: bwya3n71u).'
        )).toBe('bwya3n71u')
        expect(findClaudeMovedToBackgroundId('Command running in background with ID: bash_1')).toBeNull()
        expect(findClaudeBackgroundLaunchId('background service customer ID: 42')).toBeNull()
        expect(findClaudeBackgroundLaunchId([
            { type: 'text', text: 'Command running in background with ID: bash_3' }
        ])).toBe('bash_3')
        expect(findClaudeBackgroundLaunchId({
            stdout: 'Command running in background with ID: 0a4b8e2'
        })).toBe('0a4b8e2')
    })
})

describe('background descriptor merge', () => {
    const start = { moment: 'start', terminal: { status: 'running' } } as const
    const complete = validRef

    it('lets a complete outrank a start and keeps a descriptor when the tick omits it', () => {
        expect(mergeBackgroundWorkRef(start, complete)).toEqual(complete)
        expect(mergeBackgroundWorkRef(complete, start)).toEqual(complete)
        expect(mergeBackgroundWorkRef(complete, undefined)).toEqual(complete)
    })

    it('takes the incoming descriptor within the same tier', () => {
        const laterStart = { ...start, nativeId: 'bash_2' }
        expect(mergeBackgroundWorkRef(start, laterStart)).toEqual(laterStart)
    })
})
