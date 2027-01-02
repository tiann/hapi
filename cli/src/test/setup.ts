import { readFileSync, existsSync } from 'node:fs'
import { inject } from 'vitest'
import { HAPI_TEST_CONFIG_PROVIDE_KEY, requireInjectedTestConfigFile } from './testConfigPath'
import { installOrchestratorWatchdog } from './orchestratorWatchdog'

// Git exports these to hooks and `git rebase --exec` children. Left in place,
// `git` in a temporary fixture directory would act on the caller's repository.
// The list is the output of `git rev-parse --local-env-vars`.
for (const name of [
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_COMMON_DIR',
    'GIT_CONFIG',
    'GIT_CONFIG_COUNT',
    'GIT_CONFIG_PARAMETERS',
    'GIT_DIR',
    'GIT_GRAFT_FILE',
    'GIT_IMPLICIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'GIT_NO_REPLACE_OBJECTS',
    'GIT_OBJECT_DIRECTORY',
    'GIT_PREFIX',
    'GIT_REPLACE_REF_BASE',
    'GIT_SHALLOW_FILE',
    'GIT_WORK_TREE',
]) {
    delete process.env[name]
}

// This file runs at the top level of each vitest worker, before any test file
// is imported. It reads the hub config written by globalSetup.ts and injects
// the env vars so the CLI configuration singleton sees the temp hub.
//
// Path comes from globalSetup via vitest provide/inject (unique per run), not
// a machine-global fixed file under tmpdir(). Missing inject must throw - never
// fall back to a shared default path.
const CONFIG_FILE = requireInjectedTestConfigFile(inject(HAPI_TEST_CONFIG_PROVIDE_KEY))

if (!existsSync(CONFIG_FILE)) {
    throw new Error(
        `[test setup] Missing isolated hub config: ${CONFIG_FILE}\n` +
        'Run the full test suite via "pnpm test" so globalSetup can spin up a temp hub first.'
    )
}

let config: { port: number; token: string; tmpHome: string; bunExec: string; stubClaudePath?: string }
try {
    config = JSON.parse(readFileSync(CONFIG_FILE, 'utf8'))
} catch (err) {
    throw new Error(`[test setup] Failed to parse hub config at ${CONFIG_FILE}: ${err}`)
}

process.env.HAPI_API_URL = `http://127.0.0.1:${config.port}`
process.env.CLI_API_TOKEN = config.token
process.env.HAPI_HOME = config.tmpHome
process.env.HAPI_BUN_EXEC = config.bunExec
// The runner agent-availability preflight must see an installable Claude CLI
// even on machines (CI) without one; globalSetup provides a stub binary.
if (config.stubClaudePath) process.env.HAPI_CLAUDE_PATH = config.stubClaudePath
// The stress test starts 20 real CLI children. On slower/loaded machines their
// session webhooks can take longer than the production control-client default.
process.env.HAPI_RUNNER_HTTP_TIMEOUT ??= '60000'
// Keep heartbeat short so the version-mismatch test doesn't need to wait 60s
process.env.HAPI_RUNNER_HEARTBEAT_INTERVAL ??= '30000'

// Tests that count agy launches must not depend on this machine's agy login.
process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = 'true'

// Postmortem 2026-12-01 (oos-linux root disk fill): a vitest worker outlived
// its orchestrator and kept running — including, in that incident, a runner
// lifecycle stuck in a log-spamming retry loop — with nothing left to reap
// it. globalSetup's own teardown only runs if the orchestrator gets to run
// it; this is the independent backstop for when it doesn't. Watch the fork
// IPC channel rather than ppid === 1: a container orchestrator can itself be
// PID 1, and a child subreaper can adopt an orphan so ppid stays above 1.
installOrchestratorWatchdog()
