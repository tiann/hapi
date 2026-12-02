import { describe, expect, it } from 'vitest';
import { isAgySignInError } from './agySignIn';

describe('isAgySignInError', () => {
    it.each([
        'Authentication required',
        'Authentication failed. Please check your credentials or run "gemini auth login".',
        'not signed in',
        'You are not logged in',
        'Please sign in to continue'
    ])('reads %j as a sign-in failure', (message) => {
        expect(isAgySignInError(new Error(message))).toBe(true);
    });

    it.each([
        'unknown command "acp"',
        'agy exited with code 1',
        'Invalid session/new response from ACP agent',
        'spawn agy ENOENT'
    ])('does not read %j as a sign-in failure', (message) => {
        expect(isAgySignInError(new Error(message))).toBe(false);
    });

    it('reads a non-Error value as its text', () => {
        expect(isAgySignInError('Authentication required')).toBe(true);
        expect(isAgySignInError('boom')).toBe(false);
    });
});
