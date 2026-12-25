import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { resolveHapiHomeDir } from '@/configuration'

/** Hands the credential to agents whose MCP client connects over HTTP directly. */
export const HAPI_MCP_TOKEN_ENV = 'HAPI_MCP_TOKEN'

/**
 * Where a session's live MCP server publishes its URL and credential for other
 * processes of the same user. The credential is minted per server start, and the
 * URL sits next to it so that clients never have to pair the secret with a URL
 * from hub metadata, which can name a port that another user has taken over.
 */
export function mcpServerFilePath(sessionId: string): string {
    if (!sessionId) throw new Error('MCP server file requires a session id')
    return join(resolveHapiHomeDir(), 'sessions', sessionId, 'mcp-server.json')
}

/**
 * Returns the path it wrote. An unwritable HAPI_HOME must not take the agent's
 * tools away, so fall back to a private temp directory.
 */
export function publishMcpServer(sessionId: string, server: { url: string; token: string }): string {
    try {
        return writeServerFile(mcpServerFilePath(sessionId), server)
    } catch {
        return writeServerFile(join(mkdtempSync(join(tmpdir(), 'hapi-mcp-')), 'mcp-server.json'), server)
    }
}

function writeServerFile(path: string, server: { url: string; token: string }): string {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const tmp = `${path}.${process.pid}-${randomBytes(6).toString('hex')}.tmp`
    writeFileSync(tmp, JSON.stringify(server), { mode: 0o600 })
    renameSync(tmp, path)
    return path
}

/** Removes the file on shutdown, unless a newer server of the session replaced it. */
export function unpublishMcpServer(path: string, url: string): void {
    try {
        readMcpServerToken(path, url)
        unlinkSync(path)
    } catch {
        // Already gone or replaced.
    }
}

/** Reads the credential for `url`. Refuses when the file describes another server. */
export function readMcpServerToken(path: string, url: string): string {
    const server = JSON.parse(readFileSync(path, 'utf8')) as { url: string; token: string }
    if (new URL(server.url).href !== new URL(url).href) {
        throw new Error('the HAPI MCP server at this URL is no longer running (restart the session)')
    }
    return server.token
}
