import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Whether agy should read its token file; false once only its default storage was signed in. */
let preferTokenFile = true;

function canUseTokenFile(env: NodeJS.ProcessEnv): boolean {
    return env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE === undefined
        && existsSync(join(homedir(), '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified'));
}

/**
 * Make agy read its saved OAuth token file instead of a flaky keyring.
 *
 * agy 1.6 ignores GEMINI_FORCE_FILE_STORAGE and saves file logins in a new
 * unified file, which it reads only in SSH sessions or with
 * AGY_CLI_FORCE_FILE_TOKEN_STORAGE. That flag also stops it from trying the
 * keyring, so it is set only when the file exists: a login kept only in the
 * keyring must stay usable.
 */
export function applyAgyFileTokenStorage(env: NodeJS.ProcessEnv, useTokenFile = preferTokenFile): void {
    env.GEMINI_FORCE_FILE_STORAGE = 'true';
    if (useTokenFile && canUseTokenFile(env)) {
        env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = 'true';
    }
}

/**
 * Run a sign-in check, and when agy is signed out, run it once more with the
 * other token storage: agy keeps a rejected token file, which would hide a
 * working keyring login. Later agy starts use the storage that was signed in.
 */
export async function checkAgyTokenStorages<T>(
    env: NodeJS.ProcessEnv,
    check: (useTokenFile: boolean) => Promise<T>,
    status: (result: T) => 'signed-in' | 'signed-out' | 'inconclusive'
): Promise<T> {
    const useTokenFile = preferTokenFile;
    const result = await check(useTokenFile);
    if (status(result) !== 'signed-out' || !canUseTokenFile(env)) return result;

    const other = await check(!useTokenFile).catch(() => result);
    if (status(other) !== 'signed-in') return result;
    preferTokenFile = !useTokenFile;
    return other;
}
