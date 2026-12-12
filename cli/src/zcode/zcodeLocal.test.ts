import { describe, it, expect } from 'vitest';
import { buildZcodeLocalArgs, type ZcodeLocalOptions } from './zcodeLocal';

function makeOpts(overrides: Partial<ZcodeLocalOptions> = {}): ZcodeLocalOptions {
    return {
        path: '/work',
        sessionId: null,
        abort: new AbortController().signal,
        resume: false,
        ...overrides,
    };
}

describe('buildZcodeLocalArgs', () => {
    it('resumes a persisted session by id', () => {
        const args = buildZcodeLocalArgs(makeOpts({ resume: true, sessionId: 'sess_abc123' }));
        expect(args).toEqual(['tui', '--resume', 'sess_abc123']);
    });

    it('falls back to --continue when no session id is known', () => {
        const args = buildZcodeLocalArgs(makeOpts({ resume: false, sessionId: null }));
        expect(args).toEqual(['tui', '--continue']);
    });

    it('falls back to --continue when resume is set but sessionId is null', () => {
        const args = buildZcodeLocalArgs(makeOpts({ resume: true, sessionId: null }));
        expect(args).toEqual(['tui', '--continue']);
    });

    it('omits --mode for the default permission mode', () => {
        const args = buildZcodeLocalArgs(makeOpts({ resume: true, sessionId: 'sess_abc', permissionMode: 'default' }));
        expect(args).toEqual(['tui', '--resume', 'sess_abc']);
    });

    it.each([
        ['acceptEdits', 'edit'],
        ['plan', 'plan'],
        ['yolo', 'yolo'],
        ['autoReview', 'guarded'],
    ] as const)('maps permission mode %s -> --mode %s', (mode, expected) => {
        const args = buildZcodeLocalArgs(makeOpts({ resume: true, sessionId: 'sess_abc', permissionMode: mode }));
        expect(args).toEqual(['tui', '--resume', 'sess_abc', '--mode', expected]);
    });

    it('never forwards a model flag (zcode tui has none)', () => {
        const args = buildZcodeLocalArgs(makeOpts({ resume: true, sessionId: 'sess_abc', permissionMode: 'yolo' }));
        expect(args).not.toContain('--model');
        expect(args.join(' ')).not.toContain('model');
    });

    it('always leads with the tui subcommand', () => {
        const args = buildZcodeLocalArgs(makeOpts());
        expect(args[0]).toBe('tui');
    });
});