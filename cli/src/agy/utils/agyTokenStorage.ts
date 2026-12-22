import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Make agy read its saved OAuth token file instead of a flaky keyring.
 *
 * agy 1.6 ignores GEMINI_FORCE_FILE_STORAGE and saves file logins in a new
 * unified file, which it reads only in SSH sessions or with
 * AGY_CLI_FORCE_FILE_TOKEN_STORAGE. That flag also stops it from trying the
 * keyring, so it is set only when the file exists: a login kept only in the
 * keyring must stay usable.
 */
export function applyAgyFileTokenStorage(env: NodeJS.ProcessEnv): void {
    env.GEMINI_FORCE_FILE_STORAGE = 'true';
    if (existsSync(join(homedir(), '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified'))) {
        env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE ??= 'true';
    }
}
