import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Set when agy is signed out of its default storage; the latest check wins. */
let useTokenFile = false;
/** Whether a check has settled useTokenFile, so the first agy start need not. */
let chosen = false;

function hasTokenFile(env: NodeJS.ProcessEnv): boolean {
    return env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE === undefined
        && existsSync(join(homedir(), '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified'));
}

/**
 * agy 1.6 ignores GEMINI_FORCE_FILE_STORAGE and saves file logins in a new
 * unified file, which it reads only in SSH sessions or with
 * AGY_CLI_FORCE_FILE_TOKEN_STORAGE. That flag also stops it from trying the
 * keyring, and the file can be stale or hold another account, so the file is
 * used only when agy is signed out of its default storage.
 */
export function applyAgyFileTokenStorage(env: NodeJS.ProcessEnv, tokenFile = useTokenFile): void {
    env.GEMINI_FORCE_FILE_STORAGE = 'true';
    if (tokenFile && hasTokenFile(env)) {
        env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = 'true';
    }
}

/** Run a sign-in check on agy's default storage, then on its token file when signed out. */
export async function checkAgyTokenStorages<T>(
    env: NodeJS.ProcessEnv,
    check: (tokenFile: boolean) => Promise<T>,
    status: (result: T) => 'signed-in' | 'signed-out' | 'inconclusive'
): Promise<T> {
    const result = await check(false);
    if (status(result) === 'signed-in') {
        useTokenFile = false;
        chosen = true;
    }
    if (status(result) !== 'signed-out' || !hasTokenFile(env)) return result;

    // An inconclusive or failed file check must not read as signed out.
    useTokenFile = true;
    chosen = true;
    const fromFile = await check(true);
    useTokenFile = status(fromFile) !== 'signed-out';
    return fromFile;
}

/** Only the default storage is asked: a rejected file surfaces as a failed start. */
export async function chooseAgyTokenStorageOnce(
    env: NodeJS.ProcessEnv,
    isDefaultSignedOut: () => Promise<boolean>
): Promise<void> {
    if (chosen || !hasTokenFile(env)) return;
    useTokenFile = await isDefaultSignedOut();
    chosen = true;
}
