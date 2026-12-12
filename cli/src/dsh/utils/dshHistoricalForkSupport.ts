import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { resolveDshAcpCommand } from './dshBackend'

/** Shared by machine capability advertisement and each actual invocation. */
export function resolveDshHistoricalToolchain(): { node: string; bin: string } | null {
    if (typeof Bun === 'undefined' || process.platform === 'win32') return null
    try {
        // Extra argument layers are a runtime whose fork contract was not
        // tested; only the stock ACP profile layout is accepted.
        const { command, args } = resolveDshAcpCommand()
        if (args.length !== 2 || args[0] !== '--profile' || args[1] !== 'acp') return null
        const sidecar = process.env.HAPI_DSH_FORK_CLI?.trim()
        if (sidecar && !isAbsolute(sidecar)) return null
        const node = Bun.which('node')
        const dsh = sidecar || Bun.which(command)
        if (!node || !dsh) return null
        const bin = realpathSync(dsh)
        // A Desktop launcher shim is not the official Node CLI package.
        if (basename(bin) !== 'bin.js' || !existsSync(join(dirname(bin), 'profile-boot.js'))) return null
        const manifest = JSON.parse(readFileSync(join(dirname(bin), '..', 'package.json'), 'utf8')) as { name?: string; version?: string }
        // The controller and strict durable-event proof use the tested RC5
        // contract. Do not assume untested ACP adapters expose those APIs.
        return manifest?.name === '@deepseek-ai/dsh' && manifest.version === '0.2.2-rc.5' ? { node, bin } : null
    } catch {
        return null
    }
}
