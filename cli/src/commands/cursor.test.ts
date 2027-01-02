import { describe, expect, it } from 'vitest'
import { parseCursorCommandArgs } from './cursor'

describe('parseCursorCommandArgs', () => {
    it('accepts --mode autoReview', () => {
        expect(parseCursorCommandArgs(['--mode', 'autoReview']).permissionMode).toBe('autoReview')
    })

    it('accepts all Cursor permission modes via --mode', () => {
        for (const mode of ['default', 'plan', 'ask', 'debug', 'autoReview', 'yolo'] as const) {
            expect(parseCursorCommandArgs(['--mode', mode]).permissionMode).toBe(mode)
        }
    })

    it('rejects invalid --mode values', () => {
        expect(() => parseCursorCommandArgs(['--mode', 'not-a-mode'])).toThrow('Invalid --mode value')
        expect(() => parseCursorCommandArgs(['--mode'])).toThrow('Invalid --mode value')
    })

    it('accepts --auto-review shorthand', () => {
        expect(parseCursorCommandArgs(['--auto-review']).permissionMode).toBe('autoReview')
    })

    it('does not let --auto-review override an earlier --mode', () => {
        expect(
            parseCursorCommandArgs(['--mode', 'plan', '--auto-review']).permissionMode
        ).toBe('plan')
    })

    it('parses --cursor-worktree and --cursor-add-dir', () => {
        const opts = parseCursorCommandArgs([
            '--cursor-worktree',
            'feature-x',
            '--cursor-add-dir',
            '../shared'
        ])
        expect(opts.cursorWorktree).toBe('feature-x')
        expect(opts.cursorAddDirs).toEqual(['../shared'])
    })

    it('rejects an unsafe --cursor-worktree name that HAPI could not record', () => {
        expect(() => parseCursorCommandArgs(['--cursor-worktree', 'bad/name'])).toThrow('Invalid --cursor-worktree name')
    })

    it("treats Cursor's native --worktree as --cursor-worktree", () => {
        const named = parseCursorCommandArgs(['--worktree', 'feature-x'])
        expect(named.cursorWorktree).toBe('feature-x')
        expect(named.cursorArgs).toBeUndefined()
        expect(parseCursorCommandArgs(['--worktree']).cursorWorktree).toMatch(/^hapi-[0-9a-f]{6}$/)
        expect(() => parseCursorCommandArgs(['--worktree', 'bad/name'])).toThrow('Invalid --worktree name')
    })

    it('names an unnamed --cursor-worktree so its path can be recorded', () => {
        expect(parseCursorCommandArgs(['--cursor-worktree', '--plan']).cursorWorktree).toMatch(/^hapi-[0-9a-f]{6}$/)
    })
})
