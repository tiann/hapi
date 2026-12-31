import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { closeSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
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

// Windows ignores POSIX mode bits. Supply a protected DACL at creation, before
// writing any bytes, even when the session or temporary directory is shared.
const createPrivateFile = `
$ErrorActionPreference = 'Stop'
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = [Security.AccessControl.FileSecurity]::new()
$acl.SetAccessRuleProtection($true, $false)
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'Allow'))
$file = [IO.FileStream]::new($env:HAPI_PRIVATE_FILE, [IO.FileMode]::CreateNew,
    [Security.AccessControl.FileSystemRights]::FullControl, [IO.FileShare]::None,
    4096, [IO.FileOptions]::None, $acl)
try {
    if (!$file.GetAccessControl().AreAccessRulesProtected) { throw 'Unsupported file permissions' }
    [Console]::OpenStandardInput().CopyTo($file)
} finally {
    $file.Dispose()
}
`

function writeServerFile(path: string, server: { url: string; token: string }): string {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const tmp = `${path}.${process.pid}-${randomBytes(6).toString('hex')}.tmp`
    const data = JSON.stringify(server)
    const fd = process.platform === 'win32' ? null : openSync(tmp, 'wx', 0o600)
    try {
        if (fd === null) {
            const powershell = join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
            execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', createPrivateFile], {
                env: { ...process.env, HAPI_PRIVATE_FILE: tmp },
                input: data,
                windowsHide: true,
                stdio: ['pipe', 'ignore', 'ignore'],
            })
        } else {
            try {
                // Some mounts ignore the requested mode. Check the same open
                // file we will write before exposing any credential bytes.
                const stat = fstatSync(fd)
                if (stat.uid !== process.geteuid!() || (stat.mode & 0o777) !== 0o600) {
                    throw new Error('Cannot enforce private MCP credential file permissions')
                }
                writeFileSync(fd, data)
            } finally {
                closeSync(fd)
            }
        }
        renameSync(tmp, path)
    } catch (error) {
        try { unlinkSync(tmp) } catch { /* Not created. */ }
        throw error
    }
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
