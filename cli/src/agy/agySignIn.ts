/**
 * agy reports a signed-out CLI through the ACP transport: `session/new` comes
 * back as "Authentication required", and the stream-json transport needs the
 * same sign-in. A sign-in failure is therefore not a transport problem, and
 * switching transports would only hide the reason.
 */
const AGY_SIGN_IN_ERROR_PATTERN =
    /authentication|not signed in|not logged in|sign[- ]in required|please (sign|log) in|login required|unauthenticated/i;

export function isAgySignInError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return AGY_SIGN_IN_ERROR_PATTERN.test(message);
}

export const AGY_SIGN_IN_REQUIRED_MESSAGE =
    'Antigravity is not signed in. Sign in with the agy CLI, then send a message.';

export const AGY_KEYRING_FAILURE_MESSAGE =
    'agy failed to authenticate. Ensure the login keyring is unlocked.';

export function agySignInGuidance(evidence: readonly unknown[]): string | null {
    if (evidence.some((item) => /keyring/i.test(item instanceof Error ? item.message : String(item)))) {
        return AGY_KEYRING_FAILURE_MESSAGE;
    }
    return evidence.some(isAgySignInError) ? AGY_SIGN_IN_REQUIRED_MESSAGE : null;
}
