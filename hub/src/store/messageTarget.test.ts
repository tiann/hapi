import { describe, expect, it } from 'bun:test'
import { resolveMessageTargetSessionId } from './index'

describe('resolveMessageTargetSessionId', () => {
    it('keeps a message on its session unless an OpenCode /clear moved it to a replacement', () => {
        expect(resolveMessageTargetSessionId(null, 's')).toBe('s')
        expect(resolveMessageTargetSessionId('not an object', 's')).toBe('s')
        expect(resolveMessageTargetSessionId({}, 's')).toBe('s')
        // Reserved or under way: what is sent to the old row from now on lands on the replacement.
        expect(resolveMessageTargetSessionId({ opencodeClearOperation: { replacementSessionId: 'r', state: 'reserved' } }, 's')).toBe('r')
        // Aborted: nothing moved.
        expect(resolveMessageTargetSessionId({ opencodeClearOperation: { replacementSessionId: 'r', state: 'aborted' } }, 's')).toBe('s')
        // Completed: the replacement is named on its own, whatever became of the operation record.
        expect(resolveMessageTargetSessionId({ supersededBySessionId: 'r', opencodeClearOperation: { replacementSessionId: 'r', state: 'completed' } }, 's')).toBe('r')
        expect(resolveMessageTargetSessionId({ supersededBySessionId: 'r', opencodeClearOperation: { replacementSessionId: 'r', state: 'aborted' } }, 's')).toBe('r')
    })
})
