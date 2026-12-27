import { homedir } from 'node:os'
import { resolve as resolvePath } from 'node:path'
import spawn from 'cross-spawn'
import type { CodexModelSummary } from '@hapi/protocol/apiTypes'
import { resolveExecutable } from '@/agent/agentLaunchCommand'
import { resolveCodexCommand, resolveSelectedCodexCommand } from '@/codex/utils/codexExecutable'
import { killProcessByChildProcess } from '@/utils/process'

const CATALOG_TIMEOUT_MS = 15_000

/** The Codex that AI search runs: the same override sessions honor, else PATH. */
export function resolveAiSearchCodex(env: NodeJS.ProcessEnv = process.env): { command: string; args: string[] } {
    const selected = env.HAPI_CODEX_APP_SERVER_BIN?.trim()
    const codex = selected ? resolveSelectedCodexCommand(selected) : resolveCodexCommand(env)
    const command = resolveExecutable(codex.command, { pathValue: env.PATH, pathExt: env.PATHEXT })
    if (!command) {
        throw new Error('Codex CLI executable not found')
    }
    return { command: resolvePath(command), args: [...codex.args] }
}

/**
 * Models AI search can offer for Codex. The ranker ignores `config.toml`, but
 * app-server always loads it and would list custom-provider models that then
 * fail. The bundled catalog leaves the config out. It cannot tell which models
 * the account may use, so a search with one it may not use reports Codex's
 * error. A separate CODEX_HOME could tell, but it would need a copy of the
 * login, and a token refreshed in that copy could sign the user out.
 */
export async function listAiSearchCodexModels(): Promise<CodexModelSummary[]> {
    const codex = resolveAiSearchCodex()
    const stdout = await new Promise<string>((resolve, reject) => {
        const child = spawn(codex.command, [...codex.args, 'debug', 'models', '--bundled'], {
            cwd: homedir(),
            env: process.env,
            stdio: ['ignore', 'pipe', 'ignore'],
            windowsHide: true
        })
        const chunks: Buffer[] = []
        const timer = setTimeout(() => {
            void killProcessByChildProcess(child, true)
            reject(new Error('Timed out listing Codex models'))
        }, CATALOG_TIMEOUT_MS)
        child.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk))
        child.once('error', (error) => {
            clearTimeout(timer)
            reject(error)
        })
        child.once('close', (code) => {
            clearTimeout(timer)
            if (code === 0) resolve(Buffer.concat(chunks).toString('utf8'))
            else reject(new Error(`Codex could not list its bundled models (exit code ${code ?? 'unknown'})`))
        })
    })
    const catalog = JSON.parse(stdout) as { models?: Array<{ slug?: unknown; display_name?: unknown; visibility?: unknown }> }
    return (catalog.models ?? []).flatMap(({ slug, display_name: name, visibility }) => (
        typeof slug === 'string' && slug && visibility === 'list'
            ? [{ id: slug, displayName: typeof name === 'string' && name ? name : slug, isDefault: false }]
            : []
    ))
}
